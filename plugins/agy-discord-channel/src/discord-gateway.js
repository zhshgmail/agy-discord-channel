'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  decideInboundAccess,
  isOutboundTargetAllowed,
  loadAccessState,
  lookupGuildPolicy,
} = require('./access');
const { loadConfig } = require('./config');
const { createWindowsNetworkEventWatcher, resolveEffectiveProxy } = require('./network-env');
const {
  checkReplyReceipt,
  enqueueInbound,
  formatDiscordEnvelope,
  markDelivered,
  markDeliveryAttemptError,
  peekPendingQueue,
  readLastInbound,
  readQueueStatus,
  recordReplyReceipt,
  sanitizeControlChars,
  writeFileAtomicDurable,
} = require('./queue');
const {
  acquireReceiverLock,
  confirmLsCredentialsLive,
  deliverToAgySession,
  findAncestorAgyProcess,
  isCurrentReceiverLock,
  isStaleLsDeliveryError,
  markLsCredentialsStale,
  pinSessionBinding,
  reconcileLsParentProcess,
  releaseReceiverLock,
  resolveSessionRoute,
  unpinSessionBinding,
} = require('./session-route');

const MAX_CHUNK_LIMIT = 2000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_HISTORY_OUTPUT_BYTES = 60 * 1024;
const MAX_SINGLE_MESSAGE_CHARS = 8192;
const RECENT_SENT_CAP = 300;
const SHUTDOWN_STEP_TIMEOUT_MS = 4000;
const DEFAULT_REST_TIMEOUT_MS = 45000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 60000;

const MIME_BY_EXT = {
  '.c': 'text/plain; charset=utf-8',
  '.cc': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.diff': 'text/x-diff; charset=utf-8',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.patch': 'text/x-diff; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.py': 'text/x-python; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.tgz': 'application/gzip',
  '.toml': 'application/toml',
  '.ts': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.xml': 'application/xml',
  '.xz': 'application/x-xz',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
};

function settleBounded(promiseFactory, timeoutMs = SHUTDOWN_STEP_TIMEOUT_MS) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve()
      .then(promiseFactory)
      .then(
        (value) => ({ timedOut: false, value }),
        (error) => ({ timedOut: false, error }),
      ),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function gatewayResourceSnapshot(client) {
  const mem = process.memoryUsage();
  return {
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    heapTotalBytes: mem.heapTotal,
    caches: {
      guilds: client?.guilds?.cache?.size ?? 0,
      channels: client?.channels?.cache?.size ?? 0,
      users: client?.users?.cache?.size ?? 0,
    },
  };
}

function configureNetwork(config, logger, options = {}) {
  if (config.insecureTls) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }
  const effectiveProxyUrl =
    options.effectiveProxyUrl !== undefined
      ? String(options.effectiveProxyUrl || '').trim()
      : String(config.proxyUrl || '').trim();
  const useDynamicWsShim = Boolean(options.useDynamicWsShim || effectiveProxyUrl);

  const transferTimeoutMs = Math.max(5000, Number(config.transferTimeoutMs) || DEFAULT_TRANSFER_TIMEOUT_MS);
  const poolTimeouts = {
    connectTimeout: 20000,
    headersTimeout: Math.max(45000, transferTimeoutMs),
    bodyTimeout: Math.max(60000, transferTimeoutMs),
    keepAliveTimeout: 10000,
    keepAliveMaxTimeout: 30000,
  };
  let dispatcher = null;
  try {
    const { Agent, ProxyAgent, setGlobalDispatcher } = require('undici');
    if (effectiveProxyUrl) {
      dispatcher = new ProxyAgent({
        uri: effectiveProxyUrl,
        ...poolTimeouts,
        requestTls: { rejectUnauthorized: !config.insecureTls },
        proxyTls: { rejectUnauthorized: !config.insecureTls },
      });
      setGlobalDispatcher(dispatcher);
      logger('INFO', 'Configured Discord HTTP proxy', { proxyUrl: effectiveProxyUrl });
    } else {
      dispatcher = new Agent({
        ...poolTimeouts,
        ...(config.insecureTls ? { connect: { rejectUnauthorized: false } } : {}),
      });
      // Always install the direct Agent globally so switching from ProxyAgent -> direct clears the stale proxy
      setGlobalDispatcher(dispatcher);
      logger('INFO', 'Configured Discord direct HTTP transport');
    }
  } catch (err) {
    logger('WARN', 'Failed to configure Discord HTTP dispatcher', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (useDynamicWsShim && !('bun' in process.versions)) {
    try {
      process.versions.bun = 'agy-discord-channel';
    } catch {}
  }
  return dispatcher;
}

function isLoopbackUrl(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function getHttpFetch(deps = {}, dispatcher = null) {
  if (typeof deps.fetch === 'function') return deps.fetch;
  try {
    const undici = require('undici');
    if (typeof undici.fetch === 'function') {
      if (!dispatcher) return undici.fetch;
      let directAgent = null;
      return (url, init = {}) => {
        if (isLoopbackUrl(url)) {
          if (!directAgent) directAgent = new undici.Agent();
          return undici.fetch(url, { ...init, dispatcher: directAgent });
        }
        return undici.fetch(url, { ...init, dispatcher });
      };
    }
  } catch {}
  return globalThis.fetch;
}

function isRetryableTransferError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || err.cause?.code || '');
  const msg = String(err.message || '');
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|fetch failed/i.test(`${code} ${msg}`)) {
    return true;
  }
  return false;
}

async function fetchWithRetry(fetchFn, url, init = {}, timeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS, maxAttempts = 2) {
  let lastError = null;
  const boundedTimeout = Math.max(1000, Number(timeoutMs) || DEFAULT_TRANSFER_TIMEOUT_MS);
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`HTTP transfer timed out after ${boundedTimeout}ms`)),
      boundedTimeout,
    );
    if (typeof timer?.unref === 'function') timer.unref();
    try {
      const res = await fetchFn(url, { ...init, signal: controller.signal });
      if (res.status >= 500 && res.status < 600 && attempt < maxAttempts) {
        try {
          await res.arrayBuffer();
        } catch {}
        lastError = new Error(`HTTP ${res.status}`);
        continue;
      }
      return res;
    } catch (err) {
      const normalizedErr =
        controller.signal.aborted && controller.signal.reason instanceof Error
          ? controller.signal.reason
          : err instanceof Error
            ? err
            : new Error(String(err));
      lastError = normalizedErr;
      if (attempt < maxAttempts && isRetryableTransferError(err)) {
        continue;
      }
      throw normalizedErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('HTTP transfer failed');
}

function inferMimeType(filePath) {
  const lower = path.basename(String(filePath || '')).toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'application/gzip';
  if (lower.endsWith('.tar.xz')) return 'application/x-xz';
  const ext = path.extname(lower);
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function sanitizeAttachmentFilename(rawName, fallback = 'attachment.bin') {
  const base = path.basename(String(rawName || '').trim());
  const cleaned = base
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|;\[\]]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= 120) return cleaned;
  const ext = path.extname(cleaned).slice(0, 20);
  const stem = cleaned.slice(0, Math.max(1, 120 - ext.length));
  return `${stem}${ext}`;
}

function chunkText(text, limit = MAX_CHUNK_LIMIT, mode = 'newline') {
  const str = String(text ?? '');
  if (str.length <= limit) return [str];
  const out = [];
  let rest = str;
  const preferNewline = mode === 'newline' || mode === 'split';
  while (rest.length > limit) {
    let cut = limit;
    if (preferNewline) {
      const para = rest.lastIndexOf('\n\n', limit);
      const line = rest.lastIndexOf('\n', limit);
      const space = rest.lastIndexOf(' ', limit);
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit;
    }
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

function assertSendableFile(filePath, stateDir) {
  let realFile;
  let realState;
  try {
    realFile = fs.realpathSync(filePath);
    realState = fs.realpathSync(stateDir);
  } catch {
    return;
  }
  const inboxDir = path.join(realState, 'inbox');
  if (
    (realFile === realState || realFile.startsWith(realState + path.sep)) &&
    !realFile.startsWith(inboxDir + path.sep)
  ) {
    throw new Error(`Refusing to upload internal channel state file: ${filePath}`);
  }
}

function resolveRealOrNearestParent(targetPath) {
  const abs = path.resolve(String(targetPath));
  let cur = abs;
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function assertWritableDownloadDir(dirPath, stateDir) {
  if (!stateDir) return;
  let realDir;
  let realState;
  try {
    realDir = resolveRealOrNearestParent(dirPath);
    realState = resolveRealOrNearestParent(stateDir);
  } catch {
    return;
  }
  const inboxDir = path.join(realState, 'inbox');
  if (
    (realDir === realState || realDir.startsWith(realState + path.sep)) &&
    realDir !== inboxDir &&
    !realDir.startsWith(inboxDir + path.sep)
  ) {
    throw new Error(`Refusing to write downloaded attachments into internal state directory: ${dirPath}`);
  }
}

function prepareUploadFiles(files, stateDir) {
  const rawList = Array.isArray(files) ? files.filter((f) => f !== undefined && f !== null && String(f).trim() !== '') : [];
  if (rawList.length > 10) {
    throw new Error('Discord allows at most 10 attachments per message');
  }
  return rawList.map((rawPath, index) => {
    const filePath = path.resolve(String(rawPath));
    if (!fs.existsSync(filePath)) {
      throw new Error(`Attachment file not found: ${rawPath}`);
    }
    assertSendableFile(filePath, stateDir);
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      throw new Error(`Attachment path is not a regular file: ${rawPath}`);
    }
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds 25MB limit: ${rawPath}`);
    }
    const buffer = fs.readFileSync(filePath);
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds 25MB limit: ${rawPath}`);
    }
    const name = sanitizeAttachmentFilename(path.basename(filePath), `attachment-${index + 1}.bin`);
    return {
      index,
      filePath,
      name,
      size: buffer.length,
      contentType: inferMimeType(name),
      buffer,
    };
  });
}

function discordCacheOptions(discord) {
  const Options = discord?.Options;
  if (!Options || typeof Options.cacheWithLimits !== 'function') return {};
  return {
    makeCache: Options.cacheWithLimits({
      ...(Options.DefaultMakeCacheSettings || {}),
      MessageManager: 10,
      ReactionManager: 0,
      ReactionUserManager: 0,
      GuildMemberManager: 8,
      PresenceManager: 0,
      VoiceStateManager: 0,
      ThreadMemberManager: 0,
      UserManager: 48,
    }),
    sweepers: {
      ...(Options.DefaultSweeperSettings || {}),
      messages: { interval: 60, lifetime: 180 },
      threads: { interval: 300, lifetime: 900 },
    },
  };
}

function normalizeDiscordJsMessage(msg, referencedMsg, botUserId, recentSentIds) {
  const isDM = msg.channel?.type === 1 || !msg.guildId;
  const isThread = typeof msg.channel?.isThread === 'function' && msg.channel.isThread();
  const threadParentId = isThread && msg.channel.parentId ? String(msg.channel.parentId) : null;
  const refId = msg.reference?.messageId ? String(msg.reference.messageId) : '';
  const repliedToAuthorId = referencedMsg?.author?.id
    ? String(referencedMsg.author.id)
    : refId && recentSentIds.has(refId)
      ? String(botUserId || '')
      : '';
  const mentionedRoleIds = msg.mentions?.roles
    ? Array.from(msg.mentions.roles.keys()).map(String)
    : [];
  const contentStr = String(msg.content || '');
  const contentMentionsBot = Boolean(
    botUserId && (contentStr.includes(`<@${botUserId}>`) || contentStr.includes(`<@!${botUserId}>`)),
  );
  // Ignore Discord's implicit repliedUser mention on quote-replies unless <@botUserId> is in content
  const mentionsBotUser = Boolean(
    contentMentionsBot ||
      (!refId &&
        botUserId &&
        msg.mentions?.users &&
        typeof msg.mentions.users.has === 'function' &&
        msg.mentions.users.has(botUserId)),
  );
  const attachments = msg.attachments
    ? Array.from(msg.attachments.values()).map((att) => ({
        id: String(att.id),
        name: att.name || String(att.id),
        url: att.url,
        contentType: att.contentType || null,
        size: att.size || 0,
      }))
    : [];

  return {
    source: isDM ? 'dm' : 'guild',
    channelId: String(msg.channelId),
    channelName: msg.channel?.name ? String(msg.channel.name) : isDM ? 'DM' : '',
    threadParentId,
    guildId: msg.guildId ? String(msg.guildId) : null,
    messageId: String(msg.id),
    authorId: String(msg.author?.id || ''),
    authorName: String(msg.author?.username || msg.author?.tag || ''),
    authorIsBot: Boolean(msg.author?.bot),
    mentionsBotUser,
    mentionsEveryone: Boolean(msg.mentions?.everyone),
    mentionedRoleIds,
    isReply: Boolean(refId),
    repliedToMessageId: refId || null,
    repliedToAuthorId,
    createdAt: msg.createdAt ? msg.createdAt.toISOString() : new Date().toISOString(),
    content: String(msg.content || ''),
    attachments,
    botUserId: String(botUserId || ''),
  };
}

function createDiscordService({ initialConfig, logger, deps = {} }) {
  let config = initialConfig || loadConfig();
  const ownerAgy = deps.ownerAgy !== undefined ? deps.ownerAgy : findAncestorAgyProcess();
  const currentLsPid =
    deps.currentLsPid !== undefined
      ? deps.currentLsPid
      : !ownerAgy?.pid && process.ppid > 1
        ? process.ppid
        : null;
  const dmChannelUsers = new Map();
  const recentSentIds = new Set();
  const lastStaleNoticeAt = new Map();

  let client = null;
  let httpDispatcher = null;
  let myLockRecord = null;
  let winEventWatcher = null;
  let gatewayState = {
    started: false,
    connected: false,
    reason: 'initializing',
    botTag: null,
    botId: config.botUserId || null,
    receiverOwned: false,
    receiverHolder: null,
    lastDrainError: null,
    lastDeliveredAt: null,
  };
  let draining = false;
  let shuttingDown = false;
  let reconnectInFlight = false;
  let drainTimer = null;
  let envWatchTimer = null;
  let networkWatchTimer = null;
  let approvalTimer = null;
  const nowFn = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  let lastWatchdogTickAt = nowFn();
  let disconnectedSince = null;
  let consecutiveLoginFailures = 0;
  let nextRetryAfter = 0;
  let networkState = {
    proxyMode: config.proxyMode || 'static',
    activeProxyUrl: config.proxyUrl || '',
    activeProxySource: config.proxyUrl ? 'static_env' : 'uninitialized',
    dynamicProxy: config.proxyMode === 'system',
    watchMode: config.proxyMode === 'system' ? 'poll_fallback' : 'static',
    eventBridgeActive: false,
    eventBridgeRegWatch: false,
    lastOsEvent: null,
    reconnectCount: 0,
    lastReconnectReason: null,
    lastReconnectAt: null,
  };

  function verifyStillReceiver() {
    if (!gatewayState.receiverOwned || !myLockRecord) return false;
    const checkFn = deps.isCurrentReceiverLock || isCurrentReceiverLock;
    return checkFn(config.paths, myLockRecord);
  }

  function noteSent(id) {
    if (!id) return;
    recentSentIds.add(String(id));
    if (recentSentIds.size > RECENT_SENT_CAP) {
      const oldest = recentSentIds.values().next().value;
      if (oldest) recentSentIds.delete(oldest);
    }
  }

  function writeHealthSnapshot() {
    try {
      const route = (deps.resolveSessionRoute || resolveSessionRoute)(config, ownerAgy);
      const queue = readQueueStatus(config.paths);
      const payload = {
        updatedAt: new Date().toISOString(),
        instance: config.paths.instance,
        stateDir: config.paths.stateDir,
        pid: process.pid,
        ownerAgyPid: ownerAgy?.pid || null,
        tokenConfigured: config.tokenConfigured,
        gateway: gatewayState,
        resources: gatewayResourceSnapshot(client),
        sessionRoute: {
          ready: route.ready,
          reason: route.reason || null,
          staleReason: route.staleReason || null,
          staleAddress: route.staleAddress || null,
          staleAt: route.staleAt || null,
          conversationId: route.conversationId || null,
          conversationSource: route.conversationSource || null,
        },
        network: networkState,
        queue,
      };
      writeFileAtomicDurable(
        config.paths.gatewayHealthPath,
        `${JSON.stringify(payload, null, 2)}\n`,
        0o600,
      );
    } catch {}
  }

  async function maybeSendStaleLsNotice(item, staleReason) {
    if (!item || item.authorIsBot || !client || !gatewayState.connected) return false;
    const cooldownMs =
      Number.isFinite(config.staleNoticeCooldownMs) ? config.staleNoticeCooldownMs : 10 * 60 * 1000;
    if (cooldownMs <= 0) return false;
    const channelId = String(item.channelId || '').trim();
    if (!channelId) return false;
    const now = nowFn();
    const prev = lastStaleNoticeAt.get(channelId) || 0;
    if (prev > 0 && now - prev < cooldownMs) return false;
    lastStaleNoticeAt.set(channelId, now);

    try {
      const ch = await client.channels.fetch(channelId);
      if (!ch || typeof ch.send !== 'function') return false;
      const reasonTag = staleReason ? ` (${staleReason})` : '';
      const sent = await ch.send(
        `⏳ Your message is safely queued, but the local Antigravity Language Server restarted and its callback port/token expired${reasonTag}. ` +
          `Send any message or trigger one turn in your Antigravity window to auto-refresh credentials and flush queued Discord messages immediately.`,
      );
      noteSent(sent?.id);
      logger('INFO', 'Sent debounced stale-LS notice to Discord channel', {
        channelId,
        staleReason: staleReason || null,
      });
      return true;
    } catch (err) {
      logger('WARN', 'Failed to send stale-LS notice to Discord channel', {
        channelId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async function drainPendingQueue() {
    if (draining || shuttingDown || !verifyStillReceiver()) return;
    draining = true;
    try {
      const items = peekPendingQueue(config.paths);
      if (items.length === 0) return;

      const route = (deps.resolveSessionRoute || resolveSessionRoute)(config, ownerAgy);
      if (!route.ready) {
        const nextErr = route.reason || 'route_not_ready';
        const changed = gatewayState.lastDrainError !== nextErr;
        gatewayState.lastDrainError = nextErr;
        if (route.reason === 'ls_credentials_stale') {
          await maybeSendStaleLsNotice(items[0], route.staleReason);
        }
        if (changed) writeHealthSnapshot();
        return;
      }

      const deliverFn = deps.deliverToAgySession || deliverToAgySession;
      const isStaleErrFn = deps.isStaleLsDeliveryError || isStaleLsDeliveryError;
      const markStaleFn = deps.markLsCredentialsStale || markLsCredentialsStale;
      const confirmLiveFn = deps.confirmLsCredentialsLive || confirmLsCredentialsLive;

      for (const item of items) {
        if (shuttingDown || !verifyStillReceiver()) break;
        const where = item.channelName ? `#${item.channelName}` : item.channelId;
        const title = `Discord: ${item.authorName || item.authorId} (${where})`;
        const envelope = formatDiscordEnvelope(item);
        try {
          await deliverFn(route, title, envelope);
          markDelivered(config.paths, item.channelId, item.messageId, route.conversationId);
          confirmLiveFn(config.paths, route.lsAddress, currentLsPid);
          lastStaleNoticeAt.clear();
          gatewayState.lastDrainError = null;
          gatewayState.lastDeliveredAt = new Date().toISOString();
          logger('INFO', 'Delivered Discord message to AGY session', {
            channelId: item.channelId,
            messageId: item.messageId,
            conversationId: route.conversationId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          gatewayState.lastDrainError = msg;
          markDeliveryAttemptError(config.paths, item.channelId, item.messageId, msg);
          if (isStaleErrFn(msg)) {
            const staleRes = markStaleFn(config.paths, 'delivery_connection_refused', {
              lsAddress: route.lsAddress,
              lsPid: currentLsPid,
            });
            logger('WARN', 'Marked cached LS credentials stale after delivery failure', {
              channelId: item.channelId,
              messageId: item.messageId,
              lsAddress: route.lsAddress || null,
              marked: staleRes?.marked,
              error: msg,
            });
            await maybeSendStaleLsNotice(item, 'delivery_connection_refused');
          } else {
            logger('WARN', 'Deferred Discord message delivery; will retry', {
              channelId: item.channelId,
              messageId: item.messageId,
              error: msg,
            });
          }
          break;
        }
      }
      writeHealthSnapshot();
    } finally {
      draining = false;
    }
  }

  async function checkPairingApprovals() {
    if (!client || !gatewayState.connected || config.staticAccess || !verifyStillReceiver()) return;
    let files;
    try {
      files = fs.readdirSync(config.paths.approvedDir);
    } catch {
      return;
    }
    for (const senderId of files) {
      const file = path.join(config.paths.approvedDir, senderId);
      let dmChannelId = '';
      try {
        dmChannelId = fs.readFileSync(file, 'utf8').trim();
      } catch {
        fs.rmSync(file, { force: true });
        continue;
      }
      if (!dmChannelId) {
        fs.rmSync(file, { force: true });
        continue;
      }
      try {
        const ch = await client.channels.fetch(dmChannelId);
        if (ch && typeof ch.send === 'function') {
          await ch.send('Paired! Your messages now reach this Antigravity session.');
        }
      } catch (err) {
        logger('WARN', 'Failed to send pairing confirmation DM', {
          senderId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        fs.rmSync(file, { force: true });
      }
    }
  }

  async function handleInboundMessage(msg) {
    try {
      if (shuttingDown || !verifyStillReceiver()) return;
      const botUserId = client?.user?.id || config.botUserId || '';
      if (botUserId && msg.author?.id === botUserId) return;

      let referencedMsg = null;
      if (msg.reference?.messageId && typeof msg.fetchReference === 'function') {
        const refId = String(msg.reference.messageId);
        if (!recentSentIds.has(refId)) {
          try {
            referencedMsg = await msg.fetchReference();
          } catch {}
        }
      }
      if (!verifyStillReceiver()) return;

      const normalized = normalizeDiscordJsMessage(msg, referencedMsg, botUserId, recentSentIds);
      const decision = decideInboundAccess(config.paths.accessPath, normalized, {
        staticAccess: config.staticAccess,
      });

      if (decision.action === 'drop') return;

      if (decision.action === 'pair') {
        const prefix = decision.isResend ? 'Pairing still pending' : 'Pairing required';
        try {
          await msg.reply(
            `${prefix} — run in your Antigravity console:\n\n\`/discord-access pair ${decision.code}\``,
          );
        } catch (err) {
          logger('WARN', 'Failed to send pairing code reply', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (normalized.source === 'dm') {
        dmChannelUsers.set(normalized.channelId, normalized.authorId);
      }

      if (msg.channel && typeof msg.channel.sendTyping === 'function') {
        void msg.channel.sendTyping().catch(() => {});
      }
      if (decision.state.ackReaction && typeof msg.react === 'function') {
        void msg.react(decision.state.ackReaction).catch(() => {});
      }

      enqueueInbound(config.paths, normalized);
      await drainPendingQueue();
    } catch (err) {
      logger('ERROR', 'Inbound Discord message handler error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function teardownClientOnly() {
    gatewayState.started = false;
    gatewayState.connected = false;
    if (client) {
      const toClose = client;
      client = null;
      await settleBounded(() => toClose.destroy(), SHUTDOWN_STEP_TIMEOUT_MS);
    }
    if (httpDispatcher && typeof httpDispatcher.close === 'function') {
      const dispatcherToClose = httpDispatcher;
      httpDispatcher = null;
      await settleBounded(() => dispatcherToClose.close(), 1000);
    }
  }

  async function tryConnectGateway(connectOpts = {}) {
    const forceReconnect = Boolean(connectOpts.forceReconnect);
    const reason = String(connectOpts.reason || 'initial');
    if (shuttingDown || reconnectInFlight) return gatewayState;
    if (!forceReconnect && gatewayState.started) return gatewayState;

    reconnectInFlight = true;
    try {
      config = typeof config.reload === 'function' ? config.reload() : loadConfig();
      if (config.loginDisabled) {
        gatewayState.reason = 'login_disabled';
        writeHealthSnapshot();
        return gatewayState;
      }
      if (!config.tokenConfigured) {
        gatewayState.reason = 'token_missing';
        writeHealthSnapshot();
        return gatewayState;
      }

      if (forceReconnect) {
        logger('INFO', 'Reconnecting Discord gateway', { reason });
        await teardownClientOnly();
        networkState.reconnectCount += 1;
        networkState.lastReconnectReason = reason;
        networkState.lastReconnectAt = new Date(nowFn()).toISOString();
      }

      if (!verifyStillReceiver()) {
        const lock = acquireReceiverLock(config.paths, ownerAgy);
        if (!lock.acquired) {
          gatewayState = {
            ...gatewayState,
            started: false,
            connected: false,
            receiverOwned: false,
            receiverHolder: lock.holder,
            reason: 'another_session_owns_instance',
          };
          logger('WARN', 'Another live AGY session already owns this Discord bot instance', {
            instance: config.paths.instance,
            holderMcpPid: lock.holder?.mcpPid,
            holderAgyPid: lock.holder?.ownerAgyPid,
          });
          writeHealthSnapshot();
          return gatewayState;
        }
        if (lock.reclaimedStalePid) {
          logger('WARN', 'Reclaimed stale Discord receiver lock from dead process', {
            stalePid: lock.reclaimedStalePid,
            instance: config.paths.instance,
          });
        }
        myLockRecord = lock.holder;
        gatewayState.receiverOwned = true;
        gatewayState.receiverHolder = lock.holder;
      }

      const resolveProxyFn = deps.resolveEffectiveProxy || resolveEffectiveProxy;
      const resolvedProxy = connectOpts.resolvedProxyOverride || (await resolveProxyFn(config, deps));
      const effectiveProxyUrl =
        resolvedProxy.proxyUrl !== null && resolvedProxy.proxyUrl !== undefined
          ? resolvedProxy.proxyUrl
          : networkState.activeProxyUrl || config.proxyUrl || '';

      networkState = {
        ...networkState,
        proxyMode: resolvedProxy.mode || config.proxyMode || 'static',
        activeProxyUrl: effectiveProxyUrl,
        activeProxySource: resolvedProxy.source || (effectiveProxyUrl ? 'static_env' : 'direct'),
        dynamicProxy: Boolean(resolvedProxy.dynamic),
      };

      const configureNetFn = deps.configureNetwork || configureNetwork;
      httpDispatcher = configureNetFn(config, logger, {
        effectiveProxyUrl,
        useDynamicWsShim: Boolean(resolvedProxy.dynamic || effectiveProxyUrl),
      });

      const discord = deps.discord || require('discord.js');
      const { Client, Events, GatewayIntentBits, Partials } = discord;

      const intents = [
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
      ];
      if (config.messageContentIntent !== false) {
        intents.push(GatewayIntentBits.MessageContent);
      }

      const nextClient = new Client({
        intents,
        partials: [Partials.Channel],
        rest: {
          timeout: Math.max(5000, Number(config.restTimeoutMs) || DEFAULT_REST_TIMEOUT_MS),
          retries: Math.max(0, Math.min(Number(config.restRetries ?? 2), 5)),
        },
        ...discordCacheOptions(discord),
      });

      nextClient.on('error', (err) => {
        logger('WARN', 'Discord client error', {
          error: err instanceof Error ? err.message : String(err),
        });
      });

      nextClient.on('shardDisconnect', () => {
        if (client !== nextClient) return;
        gatewayState.connected = false;
        gatewayState.reason = 'disconnected';
        if (!disconnectedSince) disconnectedSince = nowFn();
        writeHealthSnapshot();
      });

      nextClient.on('invalidated', () => {
        if (client !== nextClient) return;
        gatewayState.connected = false;
        gatewayState.reason = 'session_invalidated';
        if (!disconnectedSince) disconnectedSince = nowFn();
        writeHealthSnapshot();
      });

      nextClient.on('shardResume', () => {
        if (client !== nextClient) return;
        gatewayState.connected = true;
        gatewayState.reason = 'connected';
        disconnectedSince = null;
        writeHealthSnapshot();
        void drainPendingQueue();
      });

      nextClient.on('shardReady', () => {
        if (client !== nextClient) return;
        gatewayState.connected = true;
        gatewayState.reason = 'connected';
        disconnectedSince = null;
        writeHealthSnapshot();
        void drainPendingQueue();
      });

      nextClient.on(Events.ClientReady, (readyClient) => {
        if (client && client !== nextClient) return;
        gatewayState.connected = true;
        gatewayState.reason = 'connected';
        gatewayState.botTag = readyClient.user?.tag || null;
        gatewayState.botId = readyClient.user?.id || config.botUserId || null;
        disconnectedSince = null;
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        logger('INFO', 'Discord gateway connected', {
          botTag: gatewayState.botTag,
          botId: gatewayState.botId,
          instance: config.paths.instance,
          proxySource: networkState.activeProxySource,
        });
        writeHealthSnapshot();
        void drainPendingQueue();
      });

      nextClient.on(Events.MessageCreate, (msg) => {
        if (client !== nextClient) return;
        void handleInboundMessage(msg);
      });

      try {
        gatewayState.started = true;
        gatewayState.reason = forceReconnect ? `reconnecting:${reason}` : 'connecting';
        client = nextClient;
        await nextClient.login(config.token);
        if (nextClient.user) {
          gatewayState.connected = true;
          gatewayState.reason = 'connected';
          gatewayState.botTag = nextClient.user.tag || null;
          gatewayState.botId = nextClient.user.id || config.botUserId || null;
          disconnectedSince = null;
        }
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        writeHealthSnapshot();
        void drainPendingQueue();
        return gatewayState;
      } catch (err) {
        if (client === nextClient) client = null;
        gatewayState.started = false;
        gatewayState.connected = false;
        gatewayState.reason = `login_failed: ${err instanceof Error ? err.message : String(err)}`;
        consecutiveLoginFailures += 1;
        const backoffMs = Math.min(30000, 5000 * 2 ** Math.min(consecutiveLoginFailures - 1, 3));
        nextRetryAfter = nowFn() + backoffMs;
        releaseReceiverLock(config.paths, myLockRecord);
        myLockRecord = null;
        gatewayState.receiverOwned = false;
        await settleBounded(() => nextClient.destroy(), 2000);
        if (httpDispatcher && typeof httpDispatcher.close === 'function') {
          const d = httpDispatcher;
          httpDispatcher = null;
          await settleBounded(() => d.close(), 1000);
        }
        logger('ERROR', 'Discord gateway login failed', {
          error: gatewayState.reason,
          retryInMs: backoffMs,
        });
        writeHealthSnapshot();
        return gatewayState;
      }
    } finally {
      reconnectInFlight = false;
    }
  }

  async function handleWindowsOsEvent(ev) {
    if (!ev || shuttingDown) return { action: 'skipped' };
    networkState.lastOsEvent = {
      type: ev.type,
      at: new Date(nowFn()).toISOString(),
    };

    const fresh = typeof config.reload === 'function' ? config.reload() : loadConfig();
    config = fresh;
    if (!fresh.tokenConfigured || fresh.loginDisabled) {
      return { action: 'idle' };
    }

    const proxyOverride =
      fresh.proxyMode === 'system' && ev.proxy
        ? {
            mode: 'system',
            proxyUrl: ev.proxy.proxyUrl || '',
            source: ev.proxy.source || (ev.proxy.proxyUrl ? 'windows_system_proxy' : 'windows_system_direct'),
            dynamic: true,
            rawProxyServer: ev.proxy.rawProxyServer || '',
            autoConfigUrl: ev.proxy.autoConfigUrl || '',
            error: null,
          }
        : null;

    if (ev.type === 'power_resume') {
      consecutiveLoginFailures = 0;
      nextRetryAfter = 0;
      logger('INFO', 'Received Windows OS power resume event; hot-reconnecting Discord gateway', {
        nextProxy: proxyOverride ? proxyOverride.proxyUrl || '(direct)' : networkState.activeProxyUrl || '(direct)',
      });
      await tryConnectGateway({
        forceReconnect: true,
        reason: 'win_event_power_resume',
        ...(proxyOverride ? { resolvedProxyOverride: proxyOverride } : {}),
      });
      return { action: 'reconnected', reason: 'win_event_power_resume' };
    }

    const proxyChanged =
      Boolean(proxyOverride) && proxyOverride.proxyUrl !== networkState.activeProxyUrl;

    if (ev.type === 'ready') {
      if (proxyChanged && (gatewayState.started || gatewayState.connected || consecutiveLoginFailures > 0)) {
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        logger('INFO', 'Windows OS event bridge reported updated system proxy on ready; hot-reconnecting', {
          from: networkState.activeProxyUrl || '(direct)',
          to: proxyOverride.proxyUrl || '(direct)',
        });
        await tryConnectGateway({
          forceReconnect: true,
          reason: 'win_event_ready_proxy_sync',
          resolvedProxyOverride: proxyOverride,
        });
        return { action: 'reconnected', reason: 'win_event_ready_proxy_sync', proxyUrl: proxyOverride.proxyUrl };
      }
      writeHealthSnapshot();
      return { action: 'ready' };
    }

    if (ev.type === 'proxy_changed') {
      if (proxyChanged && (gatewayState.started || gatewayState.connected || consecutiveLoginFailures > 0)) {
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        logger('INFO', 'Received Windows OS proxy change event; hot-reconnecting Discord gateway', {
          from: networkState.activeProxyUrl || '(direct)',
          to: proxyOverride.proxyUrl || '(direct)',
          source: proxyOverride.source,
        });
        await tryConnectGateway({
          forceReconnect: true,
          reason: 'win_event_proxy_changed',
          resolvedProxyOverride: proxyOverride,
        });
        return { action: 'reconnected', reason: 'win_event_proxy_changed', proxyUrl: proxyOverride.proxyUrl };
      }
      return { action: 'noop' };
    }

    if (ev.type === 'network_changed') {
      if (proxyChanged && (gatewayState.started || gatewayState.connected || consecutiveLoginFailures > 0)) {
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        logger('INFO', 'Received Windows OS network change event with proxy update; hot-reconnecting', {
          from: networkState.activeProxyUrl || '(direct)',
          to: proxyOverride.proxyUrl || '(direct)',
        });
        await tryConnectGateway({
          forceReconnect: true,
          reason: 'win_event_network_proxy_changed',
          resolvedProxyOverride: proxyOverride,
        });
        return { action: 'reconnected', reason: 'win_event_network_proxy_changed', proxyUrl: proxyOverride.proxyUrl };
      }
      if (!gatewayState.connected) {
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        logger('INFO', 'Received Windows OS network change event while disconnected; reconnecting', {
          started: gatewayState.started,
        });
        await tryConnectGateway({
          forceReconnect: gatewayState.started,
          reason: 'win_event_network_changed',
          ...(proxyOverride ? { resolvedProxyOverride: proxyOverride } : {}),
        });
        return { action: 'reconnected', reason: 'win_event_network_changed' };
      }
      return { action: 'noop' };
    }

    return { action: 'noop' };
  }

  async function checkNetworkAndHealth() {
    if (shuttingDown || reconnectInFlight) return { action: 'skipped' };

    const now = nowFn();
    const elapsed = now - lastWatchdogTickAt;
    lastWatchdogTickAt = now;
    const sleepThreshold = Math.max(10000, Number(config.sleepJumpThresholdMs) || 30000);
    const sleepJumpMs = elapsed > sleepThreshold ? elapsed : 0;

    const fresh = typeof config.reload === 'function' ? config.reload() : loadConfig();
    config = fresh;
    if (!fresh.tokenConfigured || fresh.loginDisabled) {
      return { action: 'idle' };
    }

    const eventBridgeLive = Boolean(winEventWatcher && winEventWatcher.isActive());

    // 1. Sleep / hibernate wake-up (clock-jump safety net even when OS event bridge is active)
    if (sleepJumpMs > 0) {
      consecutiveLoginFailures = 0;
      nextRetryAfter = 0;
      logger('INFO', 'Detected system sleep/hibernate resume; reconnecting Discord gateway', {
        gapMs: sleepJumpMs,
        eventBridgeLive,
      });
      await tryConnectGateway({ forceReconnect: true, reason: 'system_sleep_resume' });
      return { action: 'reconnected', reason: 'system_sleep_resume', gapMs: sleepJumpMs };
    }

    // 2. Proxy change poll fallback (SKIPPED completely when Windows kernel event bridge is active!)
    if (!eventBridgeLive) {
      const resolveProxyFn = deps.resolveEffectiveProxy || resolveEffectiveProxy;
      const resolvedProxy = await resolveProxyFn(fresh, deps);
      const proxyChanged =
        !resolvedProxy.error &&
        resolvedProxy.proxyUrl !== null &&
        resolvedProxy.proxyUrl !== undefined &&
        resolvedProxy.proxyUrl !== networkState.activeProxyUrl;

      if (proxyChanged && (gatewayState.started || gatewayState.connected || consecutiveLoginFailures > 0)) {
        consecutiveLoginFailures = 0;
        nextRetryAfter = 0;
        logger('INFO', 'Detected proxy change; hot-reconnecting Discord gateway', {
          from: networkState.activeProxyUrl || '(direct)',
          to: resolvedProxy.proxyUrl || '(direct)',
          source: resolvedProxy.source,
        });
        await tryConnectGateway({
          forceReconnect: true,
          reason: 'proxy_changed',
          resolvedProxyOverride: resolvedProxy,
        });
        return { action: 'reconnected', reason: 'proxy_changed', proxyUrl: resolvedProxy.proxyUrl };
      }
    }

    // 3. Disconnected shard watchdog (stuck > 45s after NIC/VPN change)
    if (gatewayState.started && !gatewayState.connected && disconnectedSince && now - disconnectedSince >= 45000) {
      logger('WARN', 'Discord gateway disconnected too long; forcing clean reconnect', {
        disconnectedMs: now - disconnectedSince,
      });
      await tryConnectGateway({ forceReconnect: true, reason: 'disconnect_watchdog' });
      return { action: 'reconnected', reason: 'disconnect_watchdog' };
    }

    // 4. Retry after offline / transient login failure once backoff elapses
    if (!gatewayState.started && now >= nextRetryAfter) {
      await tryConnectGateway({ forceReconnect: false, reason: 'retry' });
      return { action: 'retried' };
    }

    return { action: 'noop' };
  }

  async function start() {
    lastWatchdogTickAt = nowFn();
    if (!ownerAgy?.pid && currentLsPid) {
      const recon = (deps.reconcileLsParentProcess || reconcileLsParentProcess)(
        config.paths,
        currentLsPid,
      );
      if (recon?.changed) {
        logger(
          'WARN',
          'Detected Antigravity Language Server restart via parent PID change; marked cached LS credentials stale',
          recon,
        );
      }
    }

    await tryConnectGateway({ forceReconnect: false, reason: 'startup' });

    const watcherFactory = deps.createWindowsNetworkEventWatcher || createWindowsNetworkEventWatcher;
    if (config.winEventBridge !== false && !config.loginDisabled && typeof watcherFactory === 'function') {
      winEventWatcher = watcherFactory({
        logger,
        deps,
        onStatusChange: (st) => {
          networkState.eventBridgeActive = Boolean(st?.active);
          networkState.eventBridgeRegWatch = Boolean(st?.regWatch);
          networkState.watchMode = st?.active
            ? 'win32_kernel_events'
            : config.proxyMode === 'system'
              ? 'poll_fallback'
              : 'static';
          writeHealthSnapshot();
        },
        onEvent: (ev) => {
          void handleWindowsOsEvent(ev);
        },
      });
      if (winEventWatcher) {
        winEventWatcher.start();
      }
    }

    drainTimer = setInterval(() => {
      void drainPendingQueue();
    }, Math.max(250, config.drainIntervalMs));
    if (typeof drainTimer.unref === 'function') drainTimer.unref();

    envWatchTimer = setInterval(() => {
      if (!gatewayState.started && !shuttingDown && nowFn() >= nextRetryAfter) {
        const fresh = typeof config.reload === 'function' ? config.reload() : loadConfig();
        if (fresh.tokenConfigured && !fresh.loginDisabled) {
          void tryConnectGateway({ forceReconnect: false, reason: 'env_watch' });
        }
      }
      writeHealthSnapshot();
    }, Math.max(1000, config.envPollIntervalMs));
    if (typeof envWatchTimer.unref === 'function') envWatchTimer.unref();

    networkWatchTimer = setInterval(() => {
      void checkNetworkAndHealth();
    }, Math.max(1000, config.networkWatchIntervalMs || 5000));
    if (typeof networkWatchTimer.unref === 'function') networkWatchTimer.unref();

    approvalTimer = setInterval(() => {
      void checkPairingApprovals();
    }, 4000);
    if (typeof approvalTimer.unref === 'function') approvalTimer.unref();
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (drainTimer) clearInterval(drainTimer);
    if (envWatchTimer) clearInterval(envWatchTimer);
    if (networkWatchTimer) clearInterval(networkWatchTimer);
    if (approvalTimer) clearInterval(approvalTimer);
    if (winEventWatcher) {
      const w = winEventWatcher;
      winEventWatcher = null;
      try {
        w.stop();
      } catch {}
    }
    releaseReceiverLock(config.paths, myLockRecord);
    myLockRecord = null;
    gatewayState.receiverOwned = false;
    await teardownClientOnly();
  }

  function requireConnectedClient() {
    if (!client || !gatewayState.connected) {
      throw new Error(
        `Discord gateway is not connected (status: ${gatewayState.reason}). ` +
          `Check \`discord_status\` or configure token in ${config.paths.envFile}.`,
      );
    }
    return client;
  }

  async function fetchAllowedChannel(channelId) {
    const activeClient = requireConnectedClient();
    const fallbackId = !channelId ? readLastInbound(config.paths)?.channelId : '';
    const id = String(channelId || fallbackId || '').trim();
    if (!id) throw new Error('chat_id / channel_id is required');
    const ch = await activeClient.channels.fetch(id);
    if (!ch || typeof ch.isTextBased !== 'function' || !ch.isTextBased()) {
      throw new Error(`Discord channel ${id} not found or not text-based`);
    }
    const access = loadAccessState(config.paths.accessPath);
    const botId = activeClient.user?.id || config.botUserId || '';
    const check = isOutboundTargetAllowed(access, ch, botId, dmChannelUsers);
    if (!check.allowed) {
      throw new Error(
        `Discord channel ${id} is not allowlisted (${check.reason}). Use /discord-access to enable it.`,
      );
    }
    return { ch, access, botId, source: check.source };
  }

  async function uploadAndSendCloudChunk({
    activeClient,
    channelId,
    content,
    preparedFiles,
    replyTo,
    useReplyRef,
  }) {
    const httpFetch = getHttpFetch(deps, httpDispatcher);
    const transferTimeoutMs = Math.max(5000, Number(config.transferTimeoutMs) || DEFAULT_TRANSFER_TIMEOUT_MS);

    const reserve = await activeClient.rest.post(`/channels/${channelId}/attachments`, {
      body: {
        files: preparedFiles.map((f, idx) => ({
          id: idx,
          filename: f.name,
          file_size: f.size,
        })),
      },
    });

    const slots = Array.isArray(reserve?.attachments) ? reserve.attachments : [];
    if (slots.length !== preparedFiles.length) {
      throw new Error(
        `Discord Cloud Attachments returned ${slots.length} upload slot(s) for ${preparedFiles.length} file(s)`,
      );
    }

    const uploadedRefs = [];
    for (let idx = 0; idx < preparedFiles.length; idx++) {
      const file = preparedFiles[idx];
      const slot = slots.find((s) => Number(s.id) === idx) || slots[idx];
      if (!slot?.upload_url || !slot?.upload_filename) {
        throw new Error(`Missing upload_url or upload_filename for attachment ${file.name}`);
      }
      const putRes = await fetchWithRetry(
        httpFetch,
        slot.upload_url,
        {
          method: 'PUT',
          headers: {
            'Content-Type': file.contentType,
            'Content-Length': String(file.size),
          },
          body: file.buffer,
        },
        transferTimeoutMs,
        2,
      );
      if (!putRes.ok) {
        throw new Error(`HTTP ${putRes.status} uploading attachment ${file.name} to Discord storage`);
      }
      uploadedRefs.push({
        id: String(idx),
        filename: file.name,
        uploaded_filename: slot.upload_filename,
      });
    }

    const messageBody = {
      ...(content ? { content } : {}),
      tts: false,
      attachments: uploadedRefs,
      ...(useReplyRef
        ? {
            message_reference: {
              message_id: String(replyTo),
              fail_if_not_exists: false,
            },
            allowed_mentions: {
              parse: ['users', 'roles', 'everyone'],
              replied_user: false,
            },
          }
        : {}),
    };

    const created = await activeClient.rest.post(`/channels/${channelId}/messages`, {
      body: messageBody,
    });
    if (!created?.id) {
      throw new Error('Discord message creation after attachment upload returned no message ID');
    }
    return { id: String(created.id) };
  }

  async function sendReply({
    chatId,
    text,
    replyTo,
    files = [],
    followup = false,
    enforceReceipt = true,
  }) {
    const activeClient = requireConnectedClient();
    const { ch, access } = await fetchAllowedChannel(chatId);
    if (typeof ch.send !== 'function') {
      throw new Error(`Discord channel ${chatId} is not sendable`);
    }

    if (enforceReceipt && replyTo && !followup) {
      const existing = checkReplyReceipt(config.paths, String(ch.id), String(replyTo));
      if (existing) {
        return {
          duplicateSuppressed: true,
          sentIds: existing.outboundMessageIds,
          message: `Duplicate reply suppressed for source message ${replyTo} (already sent: ${existing.outboundMessageIds.join(', ')}). Pass followup=true if an additional message is intentional.`,
        };
      }
    }

    const preparedFiles = prepareUploadFiles(files, config.paths.stateDir);
    const bodyText = String(text ?? '');
    if (bodyText.trim().length === 0 && preparedFiles.length === 0) {
      throw new Error('reply requires non-empty text or at least one file in files');
    }

    const limit = Math.max(100, Math.min(access.textChunkLimit || MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT));
    const chunks = bodyText.length > 0 ? chunkText(bodyText, limit, access.chunkMode || 'newline') : [''];
    const replyMode = access.replyToMode || 'first';
    const uploadMode = config.uploadMode || 'auto';
    const sentIds = [];

    for (let i = 0; i < chunks.length; i++) {
      const useReplyRef =
        Boolean(replyTo) &&
        replyMode !== 'off' &&
        (replyMode === 'all' || i === 0);
      const chunkContent = chunks[i];
      const attachNow = i === 0 && preparedFiles.length > 0;

      let sent = null;
      if (
        attachNow &&
        uploadMode !== 'multipart' &&
        typeof activeClient?.rest?.post === 'function'
      ) {
        try {
          sent = await uploadAndSendCloudChunk({
            activeClient,
            channelId: String(ch.id),
            content: chunkContent,
            preparedFiles,
            replyTo,
            useReplyRef,
          });
        } catch (cloudErr) {
          if (uploadMode === 'cloud') {
            throw cloudErr;
          }
          logger('WARN', 'Discord Cloud Attachments upload failed; falling back to buffered multipart send', {
            channelId: String(ch.id),
            error: cloudErr instanceof Error ? cloudErr.message : String(cloudErr),
          });
        }
      }

      if (!sent) {
        const multipartFiles = attachNow
          ? preparedFiles.map((f) => ({
              attachment: f.buffer,
              name: f.name,
              contentType: f.contentType,
            }))
          : undefined;
        sent = await ch.send({
          ...(chunkContent ? { content: chunkContent } : {}),
          ...(multipartFiles ? { files: multipartFiles } : {}),
          ...(useReplyRef
            ? {
                reply: { messageReference: String(replyTo), failIfNotExists: false },
                allowedMentions: { parse: ['users', 'roles', 'everyone'], repliedUser: false },
              }
            : {}),
        });
      }

      noteSent(sent.id);
      sentIds.push(String(sent.id));
    }

    if (replyTo) {
      recordReplyReceipt(config.paths, String(ch.id), String(replyTo), sentIds, bodyText);
    }

    const attSuffix = preparedFiles.length > 0 ? `, attachments: ${preparedFiles.length}` : '';
    return {
      duplicateSuppressed: false,
      sentIds,
      attachmentCount: preparedFiles.length,
      message:
        sentIds.length === 1
          ? `sent (id: ${sentIds[0]}${attSuffix})`
          : `sent ${sentIds.length} chunks (ids: ${sentIds.join(', ')}${attSuffix})`,
    };
  }

  async function fetchMessages({ channelId, limit = 20, before }) {
    const { ch, access, botId, source } = await fetchAllowedChannel(channelId);
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
    const fetchOpts = { limit: boundedLimit };
    if (before) fetchOpts.before = String(before);
    const msgs = await ch.messages.fetch(fetchOpts);
    const ordered = Array.from(msgs.values()).reverse();

    const isThread = typeof ch.isThread === 'function' && ch.isThread();
    const parentId = isThread && ch.parentId ? String(ch.parentId) : '';
    const groupPolicy = source === 'guild' ? lookupGuildPolicy(access, String(ch.id), parentId) : null;

    const visible = ordered.filter((m) => {
      const authorId = String(m.author?.id || '');
      if (!authorId) return false;
      if (authorId === botId) return true;
      if (source === 'dm') return true;
      const allowBots = groupPolicy ? groupPolicy.allowBots : access.allowBots;
      if (m.author?.bot && !allowBots) return false;
      if (groupPolicy && groupPolicy.allowFrom.length > 0 && !groupPolicy.allowFrom.includes(authorId)) {
        return false;
      }
      return true;
    });

    const lines = [];
    let usedBytes = 0;
    let truncatedCursor = '';

    for (const m of visible) {
      const isMe = m.author?.id === botId;
      const botBadge = m.author?.bot && !isMe ? '[bot]' : '';
      const who = isMe ? `me(${m.author?.username || botId})` : `${m.author?.username || m.author?.id}${botBadge}`;
      const ref = m.reference?.messageId ? ` [reply_to:${m.reference.messageId}]` : '';
      let atts = '';
      if (m.attachments?.size > 0) {
        const items = Array.from(m.attachments.values()).map((a) => {
          const safe = sanitizeAttachmentFilename(a.name || a.id, String(a.id));
          const kb = Math.max(1, Math.round((Number(a.size) || 0) / 1024));
          return `${a.id}:${safe} (${kb}KB)`;
        });
        atts = ` +${m.attachments.size}att[${items.join(', ')}]`;
      }
      const rawContent = sanitizeControlChars(String(m.content || '')).slice(0, MAX_SINGLE_MESSAGE_CHARS);
      const cleanText = rawContent.replace(/[\r\n]+/g, ' ⏎ ');
      const line = `[${m.createdAt.toISOString()}] ${who} (user_id:${m.author?.id}): ${cleanText}${ref}  (id: ${m.id}${atts})`;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (lines.length > 0 && usedBytes + lineBytes > MAX_HISTORY_OUTPUT_BYTES) {
        truncatedCursor = String(m.id);
        break;
      }
      lines.push(line);
      usedBytes += lineBytes;
    }

    if (truncatedCursor) {
      lines.push(`[history output capped at 60KB; pass before="${truncatedCursor}" to paginate]`);
    }

    return {
      channelId: String(ch.id),
      channelName: ch.name || 'DM',
      count: lines.length,
      formatted: lines.length > 0 ? lines.join('\n') : '(no messages)',
    };
  }

  async function reactToMessage({ chatId, messageId, emoji }) {
    const { ch } = await fetchAllowedChannel(chatId);
    const msg = await ch.messages.fetch(String(messageId));
    await msg.react(String(emoji));
    return `reacted with ${emoji}`;
  }

  async function editBotMessage({ chatId, messageId, text }) {
    const { ch } = await fetchAllowedChannel(chatId);
    const msg = await ch.messages.fetch(String(messageId));
    const edited = await msg.edit(String(text));
    return `edited (id: ${edited.id})`;
  }

  async function downloadMessageAttachments({
    chatId,
    messageId,
    saveDir,
    attachmentId,
    filename,
  }) {
    const { ch } = await fetchAllowedChannel(chatId);
    const msg = await ch.messages.fetch(String(messageId));
    if (!msg.attachments || msg.attachments.size === 0) {
      return 'message has no attachments';
    }

    const targetDir = saveDir ? path.resolve(String(saveDir)) : config.paths.inboxDir;
    assertWritableDownloadDir(targetDir, config.paths.stateDir);
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    const allAttachments = Array.from(msg.attachments.values());
    const wantedId = attachmentId ? String(attachmentId).trim() : '';
    const wantedName = filename ? String(filename).trim() : '';
    const selected = allAttachments.filter((att) => {
      if (wantedId && String(att.id) !== wantedId) return false;
      if (wantedName && String(att.name || '') !== wantedName) return false;
      return true;
    });

    if (selected.length === 0) {
      const available = allAttachments
        .map((att) => `${att.id}:${sanitizeAttachmentFilename(att.name || att.id)}`)
        .join(', ');
      throw new Error(
        `No matching attachment on message ${messageId} (available: ${available || 'none'})`,
      );
    }

    const httpFetch = getHttpFetch(deps, httpDispatcher);
    const transferTimeoutMs = Math.max(5000, Number(config.transferTimeoutMs) || DEFAULT_TRANSFER_TIMEOUT_MS);
    const out = [];

    for (const att of selected) {
      if (Number(att.size) > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Attachment too large (${(att.size / 1024 / 1024).toFixed(1)}MB > 25MB)`);
      }
      if (!att.url) {
        throw new Error(`Attachment ${att.id} has no download URL`);
      }
      const res = await fetchWithRetry(
        httpFetch,
        att.url,
        { method: 'GET' },
        transferTimeoutMs,
        2,
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} downloading attachment ${att.id}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `Downloaded attachment exceeds 25MB limit (${(buf.length / 1024 / 1024).toFixed(1)}MB > 25MB)`,
        );
      }
      const rawName = String(att.name || att.id);
      const safeFile = sanitizeAttachmentFilename(rawName, `${att.id}.bin`);
      const dest = path.join(targetDir, `${Date.now()}-${att.id}-${safeFile}`);
      writeFileAtomicDurable(dest, buf, 0o600);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const mediaType = att.contentType || inferMimeType(safeFile);
      out.push(
        `  ${dest}  (${safeFile}, ${mediaType}, ${buf.length}B, sha256:${sha256.slice(0, 16)})`,
      );
    }
    return `downloaded ${out.length} attachment(s):\n${out.join('\n')}`;
  }

  async function createDiscordThread({ chatId, name, messageId, autoArchiveDuration = 1440 }) {
    const { ch } = await fetchAllowedChannel(chatId);
    let thread;
    if (messageId) {
      const msg = await ch.messages.fetch(String(messageId));
      thread = await msg.startThread({
        name: String(name).slice(0, 100),
        autoArchiveDuration,
      });
    } else if (ch.threads && typeof ch.threads.create === 'function') {
      thread = await ch.threads.create({
        name: String(name).slice(0, 100),
        autoArchiveDuration,
      });
    } else {
      throw new Error(`Channel ${chatId} does not support thread creation`);
    }
    return {
      threadId: String(thread.id),
      name: thread.name,
      parentId: String(ch.id),
    };
  }

  function bindSession({ conversationId, note } = {}) {
    let targetId = String(conversationId || '').trim();
    if (!targetId) {
      const envId = String(config.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
      if (envId) {
        targetId = envId;
      } else {
        try {
          const latest = JSON.parse(
            fs.readFileSync(path.join(config.paths.sessionsDir, 'latest.json'), 'utf8'),
          );
          if (latest?.conversationId) targetId = String(latest.conversationId).trim();
        } catch {}
      }
    }
    if (!targetId) {
      throw new Error(
        'No conversation_id provided and none discovered from ANTIGRAVITY_CONVERSATION_ID or recent hook. Pass conversation_id explicitly.',
      );
    }
    const pinned = pinSessionBinding(config.paths, targetId, {
      source: 'mcp_bind_session',
      note: note || '',
    });
    writeHealthSnapshot();
    void drainPendingQueue();
    const route = (deps.resolveSessionRoute || resolveSessionRoute)(config, ownerAgy);
    return {
      bound: true,
      instance: config.paths.instance,
      conversationId: pinned.conversationId,
      pinnedAt: pinned.pinnedAt,
      routeReady: route.ready,
      routeReason: route.reason || null,
      bindingMode: route.bindingMode || null,
    };
  }

  function unbindSession({ clear = false } = {}) {
    const res = unpinSessionBinding(config.paths, { source: 'mcp_unbind_session', clear });
    writeHealthSnapshot();
    return {
      bound: false,
      instance: config.paths.instance,
      unbound: Boolean(res.unbound),
      cleared: Boolean(res.cleared),
    };
  }

  function getStatus() {
    const route = (deps.resolveSessionRoute || resolveSessionRoute)(config, ownerAgy);
    const access = loadAccessState(config.paths.accessPath);
    const queue = readQueueStatus(config.paths);
    return {
      instance: config.paths.instance,
      stateDir: config.paths.stateDir,
      envFile: config.paths.envFile,
      accessFile: config.paths.accessPath,
      tokenConfigured: config.tokenConfigured,
      proxyConfigured: Boolean(networkState.activeProxyUrl || config.proxyUrl),
      network: networkState,
      gateway: gatewayState,
      resources: gatewayResourceSnapshot(client),
      sessionRoute: {
        ready: route.ready,
        reason: route.reason || null,
        staleReason: route.staleReason || null,
        staleAddress: route.staleAddress || null,
        staleAt: route.staleAt || null,
        bindingMode: route.bindingMode || null,
        pinnedConversationId: route.pinnedConversationId || null,
        conversationId: route.conversationId || null,
        conversationSource: route.conversationSource || null,
        ownerAgyPid: route.ownerAgyPid || null,
        agentapiBin: route.agentapiBin || null,
      },
      accessSummary: {
        dmPolicy: access.dmPolicy,
        allowBots: access.allowBots,
        allowFromCount: access.allowFrom.length,
        enabledChannels: Object.keys(access.groups),
        pendingPairingsCount: Object.keys(access.pending).length,
      },
      queue,
    };
  }

  return {
    bindSession,
    checkNetworkAndHealth,
    createDiscordThread,
    downloadMessageAttachments,
    drainPendingQueue,
    editBotMessage,
    fetchMessages,
    getStatus,
    handleInboundMessage,
    handleWindowsOsEvent,
    reactToMessage,
    sendReply,
    shutdown,
    start,
    tryConnectGateway,
    unbindSession,
  };
}

module.exports = {
  assertSendableFile,
  assertWritableDownloadDir,
  chunkText,
  createDiscordService,
  gatewayResourceSnapshot,
  inferMimeType,
  normalizeDiscordJsMessage,
  prepareUploadFiles,
  sanitizeAttachmentFilename,
  settleBounded,
};
