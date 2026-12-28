'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readProcStat(pid, procRoot = '/proc') {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const closeIdx = raw.lastIndexOf(')');
    if (closeIdx < 0) return null;
    const comm = raw.slice(raw.indexOf('(') + 1, closeIdx);
    const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
    const ppid = Number.parseInt(fields[1], 10);
    const startTicks = fields[19] || '';
    let cmdline = '';
    try {
      cmdline = fs
        .readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8')
        .replace(/\0+/g, ' ')
        .trim();
    } catch {}
    return { pid: Number(pid), ppid, comm, startTicks, cmdline };
  } catch {
    return null;
  }
}

function isProcessAliveWithTicks(pid, expectedStartTicks = '', procRoot = '/proc') {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return false;
  const stat = readProcStat(numPid, procRoot);
  if (stat) {
    if (expectedStartTicks && stat.startTicks && stat.startTicks !== String(expectedStartTicks)) {
      return false;
    }
    return true;
  }
  if (!fs.existsSync(procRoot)) {
    try {
      process.kill(numPid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }
  return false;
}

function isAgyProcess(stat) {
  if (!stat) return false;
  if (stat.comm === 'agy') return true;
  const firstToken = (stat.cmdline.split(/\s+/)[0] || '').trim();
  const base = path.basename(firstToken);
  return base === 'agy';
}

function findAncestorAgyProcess(startPid = process.ppid, procRoot = '/proc') {
  let pid = Number(startPid);
  const visited = new Set();
  while (Number.isInteger(pid) && pid > 1 && !visited.has(pid)) {
    visited.add(pid);
    const stat = readProcStat(pid, procRoot);
    if (!stat) break;
    if (isAgyProcess(stat)) {
      return {
        pid: stat.pid,
        startTicks: stat.startTicks,
        cmdline: stat.cmdline,
      };
    }
    pid = stat.ppid;
  }
  return null;
}

function discoverConversationFromProcFd(agyPid, procRoot = '/proc') {
  if (!Number.isInteger(Number(agyPid)) || Number(agyPid) <= 0) return '';
  const fdDir = path.join(procRoot, String(agyPid), 'fd');
  let entries;
  try {
    entries = fs.readdirSync(fdDir);
  } catch {
    return '';
  }
  for (const fd of entries) {
    try {
      const target = fs.readlinkSync(path.join(fdDir, fd));
      const match = /\/presence\/([0-9a-f-]{36})\.lock$/i.exec(target);
      if (match && UUID_RE.test(match[1])) {
        return match[1];
      }
    } catch {}
  }
  return '';
}

function acquireReceiverLock(paths, ownerAgy = null, procRoot = '/proc') {
  fs.mkdirSync(path.dirname(paths.receiverLockPath), { recursive: true, mode: 0o700 });
  const myStat = readProcStat(process.pid, procRoot);
  const candidate = {
    version: 2,
    generation: crypto.randomUUID(),
    mcpPid: process.pid,
    mcpPpid: process.ppid || null,
    mcpStartTicks: myStat?.startTicks || '',
    ownerAgyPid: ownerAgy?.pid || null,
    ownerAgyStartTicks: ownerAgy?.startTicks || '',
    instance: paths.instance,
    stateDir: paths.stateDir,
    acquiredAt: new Date().toISOString(),
  };

  let reclaimedStalePid = null;
  try {
    const existing = JSON.parse(fs.readFileSync(paths.receiverLockPath, 'utf8'));
    if (existing && existing.mcpPid && existing.mcpPid !== process.pid) {
      if (isProcessAliveWithTicks(existing.mcpPid, existing.mcpStartTicks, procRoot)) {
        return { acquired: false, holder: existing, reclaimedStalePid: null };
      }
      reclaimedStalePid = existing.mcpPid;
    }
  } catch {}

  writeJsonAtomic(paths.receiverLockPath, candidate);
  return { acquired: true, holder: candidate, reclaimedStalePid };
}

function isCurrentReceiverLock(paths, expectedHolder, procRoot = '/proc') {
  if (!expectedHolder) return false;
  try {
    const current = JSON.parse(fs.readFileSync(paths.receiverLockPath, 'utf8'));
    if (!current || current.mcpPid !== process.pid) return false;
    if (expectedHolder.generation && current.generation !== expectedHolder.generation) {
      return false;
    }
    return isProcessAliveWithTicks(current.mcpPid, current.mcpStartTicks, procRoot);
  } catch {
    return false;
  }
}

function releaseReceiverLock(paths, expectedHolder = null) {
  try {
    const existing = JSON.parse(fs.readFileSync(paths.receiverLockPath, 'utf8'));
    if (
      existing?.mcpPid === process.pid &&
      (!expectedHolder?.generation || existing.generation === expectedHolder.generation)
    ) {
      fs.rmSync(paths.receiverLockPath, { force: true });
      return true;
    }
  } catch {}
  return false;
}

function getPinnedSessionPath(paths) {
  return paths.pinnedSessionPath || path.join(paths.sessionsDir, 'pinned.json');
}

function getLsCredentialsPath(paths) {
  return paths.lsCredentialsPath || path.join(paths.sessionsDir, 'ls-credentials.json');
}

function readLsCredentials(paths) {
  const data = readJsonSafe(getLsCredentialsPath(paths));
  return data && typeof data === 'object' ? data : null;
}

function isStaleLsDeliveryError(errorMessage) {
  const text = String(errorMessage || '');
  if (!text) return false;
  return (
    /\bECONNREFUSED\b/i.test(text) ||
    /connectex:.*actively refused/i.test(text) ||
    /connection refused/i.test(text) ||
    /dial tcp (?:127\.0\.0\.1|localhost|\[::1\]):\d+/i.test(text) ||
    /\b(?:401|403)\b/.test(text) ||
    /unauthenticated|invalid csrf|csrf.*(?:invalid|mismatch|expired)/i.test(text)
  );
}

function markLsCredentialsStale(paths, reason = 'delivery_failed', options = {}) {
  const filePath = getLsCredentialsPath(paths);
  const existing = readLsCredentials(paths) || {};
  const failedAddress = String(options.lsAddress || '').trim();
  const observedLsPid =
    Number.isInteger(Number(options.lsPid)) && Number(options.lsPid) > 1
      ? Number(options.lsPid)
      : existing.observedLsPid || null;

  // Avoid clobbering credentials that were concurrently refreshed to a new LS address
  if (
    failedAddress &&
    existing.lsAddress &&
    existing.lsAddress !== failedAddress &&
    existing.stale !== true
  ) {
    return { marked: false, reason: 'already_refreshed', currentAddress: existing.lsAddress };
  }

  if (
    existing.stale === true &&
    existing.staleReason === reason &&
    existing.observedLsPid === observedLsPid &&
    (!failedAddress || existing.staleAddress === failedAddress)
  ) {
    return {
      marked: false,
      reason: 'already_stale',
      staleAddress: existing.staleAddress || existing.lsAddress || failedAddress,
    };
  }

  const staleAddress = existing.lsAddress || existing.staleAddress || failedAddress || '';
  const updated = {
    ...existing,
    stale: true,
    staleReason: String(reason || 'delivery_failed'),
    staleAt: new Date().toISOString(),
    staleAddress,
    observedLsPid,
  };
  writeJsonAtomic(filePath, updated);
  return { marked: true, staleAddress, staleReason: updated.staleReason, observedLsPid };
}

function confirmLsCredentialsLive(paths, lsAddress, lsPid = null) {
  const addr = String(lsAddress || '').trim();
  if (!addr) return false;
  const filePath = getLsCredentialsPath(paths);
  const existing = readLsCredentials(paths);
  if (!existing || existing.lsAddress !== addr) return false;
  const normalizedPid = Number.isInteger(Number(lsPid)) && Number(lsPid) > 1 ? Number(lsPid) : null;
  const needsUpdate =
    existing.stale === true ||
    (normalizedPid !== null && existing.lsPid !== normalizedPid);
  if (!needsUpdate) return false;
  writeJsonAtomic(filePath, {
    ...existing,
    stale: false,
    staleReason: null,
    staleAt: null,
    staleAddress: null,
    lsPid: normalizedPid ?? existing.lsPid ?? null,
    confirmedAt: new Date().toISOString(),
  });
  return true;
}

function reconcileLsParentProcess(paths, currentLsPid) {
  const pid = Number(currentLsPid);
  if (!Number.isInteger(pid) || pid <= 1) {
    return { changed: false, reason: 'no_parent_pid' };
  }
  const existing = readLsCredentials(paths);
  if (!existing || !existing.lsAddress) {
    return { changed: false, reason: 'no_cached_credentials' };
  }
  const recordedPid = Number(existing.lsPid);
  if (Number.isInteger(recordedPid) && recordedPid > 1 && recordedPid !== pid) {
    markLsCredentialsStale(paths, 'ls_process_restarted', {
      lsAddress: existing.lsAddress,
      lsPid: pid,
    });
    return {
      changed: true,
      previousLsPid: recordedPid,
      currentLsPid: pid,
      staleAddress: existing.lsAddress,
    };
  }
  return { changed: false, previousLsPid: recordedPid || null, currentLsPid: pid };
}

function readPinnedSessionBinding(paths) {
  const data = readJsonSafe(getPinnedSessionPath(paths));
  if (!data || typeof data !== 'object') return null;
  if (data.unbound === true) {
    return {
      version: 1,
      conversationId: null,
      unbound: true,
      unboundAt: data.unboundAt || null,
    };
  }
  const convId = String(data.conversationId || '').trim();
  if (!UUID_RE.test(convId)) return null;
  return {
    version: 1,
    conversationId: convId,
    unbound: false,
    pinnedAt: data.pinnedAt || null,
    source: data.source || 'manual',
    note: data.note || '',
  };
}

function pinSessionBinding(paths, conversationId, options = {}) {
  const convId = String(conversationId || '').trim();
  if (!UUID_RE.test(convId)) {
    throw new Error(`Invalid conversation_id (expected UUID): ${conversationId || '(empty)'}`);
  }
  const record = {
    version: 1,
    conversationId: convId,
    unbound: false,
    pinnedAt: new Date().toISOString(),
    source: String(options.source || 'manual'),
    note: String(options.note || '').slice(0, 200),
  };
  writeJsonAtomic(getPinnedSessionPath(paths), record);
  return record;
}

function unpinSessionBinding(paths, options = {}) {
  const filePath = getPinnedSessionPath(paths);
  if (options.clear === true) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {}
    return { cleared: true, unbound: false };
  }
  const record = {
    version: 1,
    conversationId: null,
    unbound: true,
    unboundAt: new Date().toISOString(),
    source: String(options.source || 'manual'),
  };
  writeJsonAtomic(filePath, record);
  return record;
}

function recordHookSessionBind(paths, hookPayload = {}, env = process.env, procRoot = '/proc') {
  const conversationId = String(
    hookPayload?.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || '',
  ).trim();
  if (!UUID_RE.test(conversationId)) {
    return { recorded: false, reason: 'missing_conversation_id' };
  }

  const ownerAgy = findAncestorAgyProcess(process.ppid, procRoot);
  const envHasFreshLs = Boolean(env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN);
  const cachedLs = readLsCredentials(paths);
  const cachedLsIsStale = !envHasFreshLs && cachedLs?.stale === true;

  let prior = null;
  if (ownerAgy?.pid) {
    const existing = readJsonSafe(path.join(paths.sessionsDir, `agy-${ownerAgy.pid}.json`));
    if (
      existing &&
      (!ownerAgy.startTicks ||
        !existing.agyStartTicks ||
        existing.agyStartTicks === ownerAgy.startTicks)
    ) {
      prior = existing;
    }
  } else {
    prior = cachedLsIsStale ? null : cachedLs;
  }

  const record = {
    conversationId,
    agyPid: ownerAgy?.pid || null,
    agyStartTicks: ownerAgy?.startTicks || '',
    agentapiExe: env.ANTIGRAVITY_AGENTAPI_EXE || prior?.agentapiExe || cachedLs?.agentapiExe || '',
    lsAddress: envHasFreshLs
      ? env.ANTIGRAVITY_LS_ADDRESS
      : cachedLsIsStale
        ? ''
        : env.ANTIGRAVITY_LS_ADDRESS || prior?.lsAddress || '',
    csrfToken: envHasFreshLs
      ? env.ANTIGRAVITY_CSRF_TOKEN
      : cachedLsIsStale
        ? ''
        : env.ANTIGRAVITY_CSRF_TOKEN || prior?.csrfToken || '',
    projectId: env.ANTIGRAVITY_PROJECT_ID || prior?.projectId || cachedLs?.projectId || '',
    appDataDir: env.ANTIGRAVITY_APP_DATA_DIR || prior?.appDataDir || cachedLs?.appDataDir || '',
    cwd: hookPayload?.cwd || process.cwd(),
    hookEventName: hookPayload?.hookEventName || '',
    updatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });

  // Clean up dead CLI session records
  try {
    for (const file of fs.readdirSync(paths.sessionsDir)) {
      const m = /^agy-(\d+)\.json$/.exec(file);
      if (!m) continue;
      const p = path.join(paths.sessionsDir, file);
      try {
        const old = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!isProcessAliveWithTicks(Number(m[1]), old?.agyStartTicks || '', procRoot)) {
          fs.rmSync(p, { force: true });
        }
      } catch {}
    }
  } catch {}

  if (ownerAgy?.pid) {
    writeJsonAtomic(path.join(paths.sessionsDir, `agy-${ownerAgy.pid}.json`), record);
  }

  // Always keep shared LS credentials fresh (survives App restarts without overwriting pinned.json)
  if (envHasFreshLs) {
    let liveLsPid = null;
    if (!ownerAgy?.pid) {
      const lock = readJsonSafe(paths.receiverLockPath);
      if (
        lock?.mcpPid &&
        lock?.mcpPpid &&
        isProcessAliveWithTicks(lock.mcpPid, lock.mcpStartTicks || '', procRoot)
      ) {
        liveLsPid = Number(lock.mcpPpid) || null;
      } else if (cachedLs?.observedLsPid) {
        liveLsPid = Number(cachedLs.observedLsPid) || null;
      }
    }
    writeJsonAtomic(getLsCredentialsPath(paths), {
      lsAddress: record.lsAddress,
      csrfToken: record.csrfToken,
      projectId: record.projectId,
      appDataDir: record.appDataDir,
      agentapiExe: record.agentapiExe,
      lsPid: liveLsPid,
      stale: false,
      staleReason: null,
      staleAt: null,
      staleAddress: null,
      updatedAt: record.updatedAt,
    });
  } else if (record.lsAddress && record.csrfToken && !cachedLsIsStale && !cachedLs?.lsAddress) {
    writeJsonAtomic(getLsCredentialsPath(paths), {
      lsAddress: record.lsAddress,
      csrfToken: record.csrfToken,
      projectId: record.projectId,
      appDataDir: record.appDataDir,
      agentapiExe: record.agentapiExe,
      stale: false,
      updatedAt: record.updatedAt,
    });
  }

  writeJsonAtomic(path.join(paths.sessionsDir, 'latest.json'), record);

  return {
    recorded: true,
    record,
    lsCredentialsStale: cachedLsIsStale,
    staleReason: cachedLsIsStale ? cachedLs?.staleReason || 'ls_credentials_stale' : null,
    staleAddress: cachedLsIsStale ? cachedLs?.staleAddress || cachedLs?.lsAddress || '' : null,
  };
}

function parseWindowsBatchWrapper(batPath) {
  if (!batPath || !fs.existsSync(batPath)) return null;
  let text = '';
  try {
    text = fs.readFileSync(batPath, 'utf8');
  } catch {
    return null;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (lower.startsWith('@echo') || lower.startsWith('echo ') || lower.startsWith('rem ') || line.startsWith('::')) {
      continue;
    }
    const quoted = /^"([^"]+\.exe)"(?:\s+(.*?))?\s+%\*\s*$/i.exec(line);
    const unquoted = !quoted ? /^([^\s"]+\.exe)(?:\s+(.*?))?\s+%\*\s*$/i.exec(line) : null;
    const m = quoted || unquoted;
    if (!m) continue;
    const exePath = m[1];
    const extraRaw = (m[2] || '').trim();
    const subcommandPrefix = extraRaw ? extraRaw.split(/\s+/).filter(Boolean) : [];
    if (fs.existsSync(exePath)) {
      return { bin: exePath, subcommandPrefix, isBatch: false, unwrappedFrom: batPath };
    }
  }
  return null;
}

function resolveDefaultAgentapiBin(env = process.env, platform = process.platform) {
  const isWin = platform === 'win32';
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const geminiHome = env.GEMINI_HOME || path.join(home, '.gemini');

  if (env.ANTIGRAVITY_AGENTAPI_EXE && fs.existsSync(env.ANTIGRAVITY_AGENTAPI_EXE)) {
    const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
    if (/\.(?:bat|cmd)$/i.test(exe)) {
      const unwrapped = parseWindowsBatchWrapper(exe);
      if (unwrapped) return unwrapped;
      return { bin: exe, subcommandPrefix: [], isBatch: true };
    }
    return { bin: exe, subcommandPrefix: ['agentapi'], isBatch: false };
  }

  const candidates = isWin
    ? [
        { p: path.join(geminiHome, 'antigravity', 'bin', 'agentapi.bat'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity', 'bin', 'agentapi.exe'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity-ide', 'bin', 'agentapi.bat'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity-ide', 'bin', 'agentapi.exe'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity-cli', 'bin', 'agentapi.bat'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity-cli', 'bin', 'agentapi.exe'), prefix: [] },
      ]
    : [
        { p: path.join(geminiHome, 'antigravity-cli', 'bin', 'agentapi'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity', 'bin', 'agentapi'), prefix: [] },
        { p: path.join(geminiHome, 'antigravity-ide', 'bin', 'agentapi'), prefix: [] },
        { p: path.join(home, '.local', 'bin', 'agy'), prefix: ['agentapi'] },
      ];

  for (const cand of candidates) {
    if (!fs.existsSync(cand.p)) continue;
    if (/\.(?:bat|cmd)$/i.test(cand.p)) {
      const unwrapped = parseWindowsBatchWrapper(cand.p);
      if (unwrapped) return unwrapped;
      return { bin: cand.p, subcommandPrefix: cand.prefix, isBatch: true };
    }
    return { bin: cand.p, subcommandPrefix: cand.prefix, isBatch: false };
  }

  return { bin: 'agy', subcommandPrefix: ['agentapi'], isBatch: false };
}

function resolveSessionRoute(config, ownerAgy = null, procRoot = '/proc') {
  const { paths, env } = config;
  let hookRecord = null;
  const pinned = ownerAgy?.pid ? null : readPinnedSessionBinding(paths);
  const lsCreds = readJsonSafe(getLsCredentialsPath(paths));

  if (ownerAgy?.pid) {
    const candidate = readJsonSafe(path.join(paths.sessionsDir, `agy-${ownerAgy.pid}.json`));
    if (
      candidate &&
      (!ownerAgy.startTicks ||
        !candidate.agyStartTicks ||
        candidate.agyStartTicks === ownerAgy.startTicks)
    ) {
      hookRecord = candidate;
    }
  } else {
    const latest = readJsonSafe(path.join(paths.sessionsDir, 'latest.json'));
    if (
      latest &&
      (!latest.agyPid || isProcessAliveWithTicks(latest.agyPid, latest.agyStartTicks, procRoot))
    ) {
      hookRecord = latest;
    }
  }

  // Respect explicit unbind in Antigravity App mode (pauses inbound push safely)
  if (!ownerAgy?.pid && pinned?.unbound === true) {
    return {
      ready: false,
      reason: 'session_unbound',
      bindingMode: 'pinned_unbound',
      pinnedConversationId: null,
      ownerAgyPid: null,
      lsAddressPresent: Boolean(env.ANTIGRAVITY_LS_ADDRESS || lsCreds?.lsAddress || hookRecord?.lsAddress),
    };
  }

  const fdConvId = ownerAgy?.pid ? discoverConversationFromProcFd(ownerAgy.pid, procRoot) : '';
  const envConvId = UUID_RE.test(env.ANTIGRAVITY_CONVERSATION_ID || '')
    ? env.ANTIGRAVITY_CONVERSATION_ID
    : '';

  let conversationId = '';
  let conversationSource = '';
  let bindingMode = '';

  if (ownerAgy?.pid) {
    bindingMode = 'agy_cli_proc';
    if (fdConvId) {
      conversationId = fdConvId;
      conversationSource = 'proc_presence_fd';
    } else if (hookRecord?.conversationId) {
      conversationId = hookRecord.conversationId;
      conversationSource = 'session_hook';
    } else if (envConvId) {
      conversationId = envConvId;
      conversationSource = 'env';
    }
  } else if (pinned?.conversationId) {
    bindingMode = 'pinned_session';
    conversationId = pinned.conversationId;
    conversationSource = 'pinned_session';
  } else if (config.requirePinnedSession) {
    return {
      ready: false,
      reason: 'waiting_for_session_pin',
      bindingMode: 'require_pin',
      pinnedConversationId: null,
      ownerAgyPid: null,
      lsAddressPresent: Boolean(env.ANTIGRAVITY_LS_ADDRESS || lsCreds?.lsAddress || hookRecord?.lsAddress),
    };
  } else if (envConvId) {
    bindingMode = 'env';
    conversationId = envConvId;
    conversationSource = 'env';
  } else if (hookRecord?.conversationId) {
    bindingMode = 'session_hook_latest';
    conversationId = hookRecord.conversationId;
    conversationSource = 'session_hook';
  }

  const envHasLs = Boolean(env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN);
  const lsCredsStale = !envHasLs && lsCreds?.stale === true;
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS || (lsCredsStale ? '' : lsCreds?.lsAddress || hookRecord?.lsAddress || '');
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN || (lsCredsStale ? '' : lsCreds?.csrfToken || hookRecord?.csrfToken || '');
  const projectId = env.ANTIGRAVITY_PROJECT_ID || lsCreds?.projectId || hookRecord?.projectId || '';
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR || lsCreds?.appDataDir || hookRecord?.appDataDir || '';
  const exeOverride = env.ANTIGRAVITY_AGENTAPI_EXE || lsCreds?.agentapiExe || hookRecord?.agentapiExe || '';

  const agentapiSpec = resolveDefaultAgentapiBin({
    ...env,
    ...(exeOverride ? { ANTIGRAVITY_AGENTAPI_EXE: exeOverride } : {}),
  });

  if (!conversationId) {
    return {
      ready: false,
      reason: 'waiting_for_conversation_id',
      bindingMode: bindingMode || 'uninitialized',
      pinnedConversationId: pinned?.conversationId || null,
      ownerAgyPid: ownerAgy?.pid || null,
      lsAddressPresent: Boolean(lsAddress),
    };
  }
  if (lsCredsStale) {
    return {
      ready: false,
      reason: 'ls_credentials_stale',
      staleReason: lsCreds?.staleReason || 'ls_credentials_stale',
      staleAddress: lsCreds?.staleAddress || lsCreds?.lsAddress || null,
      staleAt: lsCreds?.staleAt || null,
      bindingMode,
      pinnedConversationId: pinned?.conversationId || null,
      conversationId,
      ownerAgyPid: ownerAgy?.pid || null,
    };
  }
  if (!lsAddress || !csrfToken) {
    return {
      ready: false,
      reason: 'waiting_for_ls_credentials',
      bindingMode,
      pinnedConversationId: pinned?.conversationId || null,
      conversationId,
      ownerAgyPid: ownerAgy?.pid || null,
    };
  }

  return {
    ready: true,
    bindingMode,
    pinnedConversationId: pinned?.conversationId || null,
    conversationId,
    conversationSource,
    ownerAgyPid: ownerAgy?.pid || hookRecord?.agyPid || null,
    lsAddress,
    csrfToken,
    projectId,
    appDataDir,
    agentapiBin: agentapiSpec.bin,
    agentapiPrefix: agentapiSpec.subcommandPrefix,
    agentapiIsBatch: Boolean(agentapiSpec.isBatch),
  };
}

function deliverToAgySession(route, title, content, deps = {}) {
  if (!route || !route.ready) {
    return Promise.reject(new Error(route?.reason || 'session_route_not_ready'));
  }
  const execFileImpl = deps.execFile || execFile;
  const baseArgs = [
    ...route.agentapiPrefix,
    'send-message',
    `--title=${title}`,
    route.conversationId,
    content,
  ];
  const childEnv = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: route.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: route.csrfToken,
    ...(route.projectId ? { ANTIGRAVITY_PROJECT_ID: route.projectId } : {}),
    ...(route.appDataDir ? { ANTIGRAVITY_APP_DATA_DIR: route.appDataDir } : {}),
  };

  const useBatchShell = Boolean(route.agentapiIsBatch) && !deps.execFile;
  const bin = useBatchShell ? process.env.ComSpec || 'cmd.exe' : route.agentapiBin;
  const args = useBatchShell ? ['/d', '/s', '/c', route.agentapiBin, ...baseArgs] : baseArgs;

  return new Promise((resolve, reject) => {
    execFileImpl(
      bin,
      args,
      { env: childEnv, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || '').trim();
          return reject(new Error(`agentapi send-message failed: ${detail}`));
        }
        try {
          const parsed = JSON.parse(stdout || '{}');
          if (!parsed?.response?.sendMessage) {
            return reject(new Error(`unexpected agentapi response: ${(stdout || '').slice(0, 200)}`));
          }
          return resolve(parsed.response.sendMessage);
        } catch (parseErr) {
          return reject(new Error(`invalid agentapi JSON output: ${parseErr.message}`));
        }
      },
    );
  });
}

module.exports = {
  acquireReceiverLock,
  confirmLsCredentialsLive,
  deliverToAgySession,
  discoverConversationFromProcFd,
  findAncestorAgyProcess,
  isCurrentReceiverLock,
  isProcessAliveWithTicks,
  isStaleLsDeliveryError,
  markLsCredentialsStale,
  parseWindowsBatchWrapper,
  pinSessionBinding,
  readLsCredentials,
  readPinnedSessionBinding,
  readProcStat,
  reconcileLsParentProcess,
  recordHookSessionBind,
  releaseReceiverLock,
  resolveDefaultAgentapiBin,
  resolveSessionRoute,
  unpinSessionBinding,
};
