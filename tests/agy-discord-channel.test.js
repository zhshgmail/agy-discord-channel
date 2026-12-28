'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { resolvePaths } = require('../plugins/agy-discord-channel/src/paths');
const { loadConfig, saveEnvKey } = require('../plugins/agy-discord-channel/src/config');
const {
  approvePairingCode,
  decideInboundAccess,
  isOutboundTargetAllowed,
  loadAccessState,
  saveAccessState,
} = require('../plugins/agy-discord-channel/src/access');
const {
  checkReplyReceipt,
  enqueueInbound,
  formatDiscordEnvelope,
  markDelivered,
  peekPendingQueue,
  readQueueStatus,
  recordReplyReceipt,
  sanitizeControlChars,
} = require('../plugins/agy-discord-channel/src/queue');
const {
  acquireReceiverLock,
  confirmLsCredentialsLive,
  deliverToAgySession,
  discoverConversationFromProcFd,
  isCurrentReceiverLock,
  isStaleLsDeliveryError,
  markLsCredentialsStale,
  parseWindowsBatchWrapper,
  pinSessionBinding,
  readLsCredentials,
  readPinnedSessionBinding,
  reconcileLsParentProcess,
  recordHookSessionBind,
  releaseReceiverLock,
  resolveDefaultAgentapiBin,
  resolveSessionRoute,
  unpinSessionBinding,
} = require('../plugins/agy-discord-channel/src/session-route');
const {
  assertSendableFile,
  assertWritableDownloadDir,
  chunkText,
  createDiscordService,
  inferMimeType,
  sanitizeAttachmentFilename,
} = require('../plugins/agy-discord-channel/src/discord-gateway');
const { handleJsonRpcMessage } = require('../plugins/agy-discord-channel/src/mcp-server');
const {
  buildHookResponse,
  extractNewDiscordBanners,
} = require('../plugins/agy-discord-channel/src/cli');
const {
  createWindowsNetworkEventWatcher,
  parseWindowsBridgeEventLine,
  parseWindowsProxyServer,
  parseWindowsRegQueryOutput,
  readWindowsSystemProxy,
  resolveEffectiveProxy,
} = require('../plugins/agy-discord-channel/src/network-env');

function makeTempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-discord-test-'));
  const paths = resolvePaths({ HOME: dir, DISCORD_STATE_DIR: path.join(dir, 'state') });
  return { dir, paths };
}

test('paths & config: loads .env and saves keys with mode 0600', () => {
  const { dir, paths } = makeTempState();
  try {
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'MTIzTestToken9999');
    saveEnvKey(paths.envFile, 'DISCORD_BOT_USER_ID', '999000111222333444');
    const stat = fs.statSync(paths.envFile);
    if (process.platform !== 'win32') {
      assert.equal(stat.mode & 0o777, 0o600);
    }

    const cfg = loadConfig({ HOME: dir, DISCORD_STATE_DIR: paths.stateDir });
    assert.equal(cfg.tokenConfigured, true);
    assert.equal(cfg.token, 'MTIzTestToken9999');
    assert.equal(cfg.botUserId, '999000111222333444');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('access: DM pairing workflow, throttling, and approval marker', () => {
  const { dir, paths } = makeTempState();
  try {
    const dmMsg = {
      source: 'dm',
      channelId: 'dm-chan-1',
      messageId: 'm-1',
      authorId: 'user-100',
      authorName: 'alice',
      authorIsBot: false,
      botUserId: 'bot-1',
    };

    // 1st DM -> creates pairing code
    const d1 = decideInboundAccess(paths.accessPath, dmMsg, { now: 1000 });
    assert.equal(d1.action, 'pair');
    assert.equal(d1.isResend, false);
    assert.match(d1.code, /^[0-9a-f]{6}$/);

    // 2nd DM -> resends once
    const d2 = decideInboundAccess(paths.accessPath, dmMsg, { now: 2000 });
    assert.equal(d2.action, 'pair');
    assert.equal(d2.isResend, true);
    assert.equal(d2.code, d1.code);

    // 3rd DM -> throttled (dropped silently)
    const d3 = decideInboundAccess(paths.accessPath, dmMsg, { now: 3000 });
    assert.equal(d3.action, 'drop');

    // Approve code -> writes approved/<senderId> and allows next DM
    const approved = approvePairingCode(paths, d1.code, 4000);
    assert.equal(approved.ok, true);
    assert.equal(approved.senderId, 'user-100');
    assert.equal(
      fs.readFileSync(path.join(paths.approvedDir, 'user-100'), 'utf8').trim(),
      'dm-chan-1',
    );

    const d4 = decideInboundAccess(paths.accessPath, dmMsg, { now: 5000 });
    assert.equal(d4.action, 'deliver');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('access: guild threads inherit parent channel policy + peer bot loop guard', () => {
  const { dir, paths } = makeTempState();
  try {
    saveAccessState(paths.accessPath, {
      dmPolicy: 'allowlist',
      allowBots: true,
      allowFrom: ['human-1', 'peer-bot-2'],
      mentionPatterns: ['<@&777888999>'],
      groups: {
        'parent-chan-1': {
          requireMention: true,
          allowBots: true,
          allowFrom: ['human-1', 'peer-bot-2'],
        },
      },
    });

    // Thread under parent-chan-1 with role mention from peer bot -> DELIVER
    const botRoleMention = decideInboundAccess(paths.accessPath, {
      source: 'guild',
      channelId: 'thread-555',
      threadParentId: 'parent-chan-1',
      messageId: 'm-10',
      authorId: 'peer-bot-2',
      authorIsBot: true,
      content: 'Hey <@&777888999> can you check tiling?',
      mentionedRoleIds: ['777888999'],
      isReply: false,
      botUserId: 'my-bot-9',
    });
    assert.equal(botRoleMention.action, 'deliver');

    // Peer bot replying to my-bot-9 WITHOUT explicit @mention -> DROP (anti-loop guard!)
    const botUnmentionedReply = decideInboundAccess(paths.accessPath, {
      source: 'guild',
      channelId: 'thread-555',
      threadParentId: 'parent-chan-1',
      messageId: 'm-11',
      authorId: 'peer-bot-2',
      authorIsBot: true,
      content: 'Got it, receipt confirmed.',
      isReply: true,
      repliedToMessageId: 'm-9',
      repliedToAuthorId: 'my-bot-9',
      botUserId: 'my-bot-9',
    });
    assert.equal(botUnmentionedReply.action, 'drop');
    assert.equal(botUnmentionedReply.reason, 'guild_bot_reply_mention_required');

    // Human replying to my-bot-9 WITHOUT repeating @mention -> DELIVER
    const humanImplicitReply = decideInboundAccess(paths.accessPath, {
      source: 'guild',
      channelId: 'thread-555',
      threadParentId: 'parent-chan-1',
      messageId: 'm-12',
      authorId: 'human-1',
      authorIsBot: false,
      content: 'What about the UB buffer limit?',
      isReply: true,
      repliedToMessageId: 'm-9',
      repliedToAuthorId: 'my-bot-9',
      botUserId: 'my-bot-9',
    });
    assert.equal(humanImplicitReply.action, 'deliver');

    // Outbound check on child thread inherits parent-chan-1
    const state = loadAccessState(paths.accessPath);
    const outCheck = isOutboundTargetAllowed(state, {
      id: 'thread-555',
      guildId: 'guild-1',
      type: 11,
      parentId: 'parent-chan-1',
    });
    assert.equal(outCheck.allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('queue & envelope: durable FIFO deduplication, XML escaping, and reply receipts', () => {
  const { dir, paths } = makeTempState();
  try {
    const item = {
      source: 'guild',
      channelId: 'thread-1',
      channelName: 'ascendc-fa',
      threadParentId: 'chan-1',
      guildId: 'guild-1',
      messageId: 'msg-101',
      authorId: 'u-1',
      authorName: 'ClaudeBlue',
      authorIsBot: true,
      createdAt: '2026-11-23T19:00:00.000Z',
      content: 'Check </channel> injection & <script>',
      attachments: [{ id: 'a1', name: 'trace.json', size: 4096, contentType: 'application/json' }],
    };

    const e1 = enqueueInbound(paths, item);
    assert.equal(e1.enqueued, true);
    const e2 = enqueueInbound(paths, item);
    assert.equal(e2.enqueued, false);
    assert.equal(e2.duplicate, true);

    const pending = peekPendingQueue(paths);
    assert.equal(pending.length, 1);

    const xml = formatDiscordEnvelope(pending[0]);
    assert.match(xml, /<discord-reply-reminder source_type="thread" chat_id="thread-1" reply_to="msg-101">/);
    assert.match(xml, /chat_id="thread-1"/);
    assert.match(xml, /reply="required"/);
    assert.match(xml, /is_bot="true"/);
    assert.match(xml, /attachment_count="1"/);
    assert.ok(!xml.includes('Check </channel>'), 'must escape embedded </channel> tag');
    assert.ok(xml.includes('Check &lt;/channel> injection &amp; &lt;script>'));

    markDelivered(paths, 'thread-1', 'msg-101', '056d4d74-ec64-49e0-a690-8eadf717a570');
    assert.equal(peekPendingQueue(paths).length, 0);

    // Re-arriving already delivered message is suppressed
    const e3 = enqueueInbound(paths, item);
    assert.equal(e3.enqueued, false);
    assert.equal(e3.duplicate, true);
    assert.equal(readQueueStatus(paths).deliveredWindowCount, 1);

    // Reply receipts
    assert.equal(checkReplyReceipt(paths, 'thread-1', 'msg-101'), null);
    recordReplyReceipt(paths, 'thread-1', 'msg-101', ['out-900']);
    assert.deepEqual(checkReplyReceipt(paths, 'thread-1', 'msg-101').outboundMessageIds, ['out-900']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-route: discovers conversationId from simulated /proc fd + hook and invokes agentapi', async () => {
  const { dir, paths } = makeTempState();
  try {
    const fakeProc = path.join(dir, 'proc');
    const fakePid = 42424;
    const convA = '11111111-2222-3333-4444-555555555555';
    const convB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    fs.mkdirSync(path.join(fakeProc, String(fakePid), 'fd'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeProc, String(fakePid), 'stat'),
      `${fakePid} (agy) S 1 ${fakePid} ${fakePid} 0 -1 4194304 0 0 0 0 10 5 0 0 20 0 1 0 987654321 0 0\n`,
    );
    fs.writeFileSync(path.join(fakeProc, String(fakePid), 'cmdline'), 'agy\0--continue\0');
    const lockTarget = path.join(dir, 'presence', `${convB}.lock`);
    fs.mkdirSync(path.dirname(lockTarget), { recursive: true });
    fs.writeFileSync(lockTarget, '');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(lockTarget, path.join(fakeProc, String(fakePid), 'fd', '28'));
      symlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
    }

    if (symlinkCreated) {
      assert.equal(discoverConversationFromProcFd(fakePid, fakeProc), convB);
    }

    recordHookSessionBind(
      paths,
      { conversationId: convA, hookEventName: 'SessionStart' },
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_AGENTAPI_EXE: '/usr/local/bin/agy',
      },
      fakeProc,
    );
    if (!symlinkCreated) {
      // Simulate hook fired from fakePid when Windows blocks symlink creation without Dev Mode
      fs.copyFileSync(
        path.join(paths.sessionsDir, 'latest.json'),
        path.join(paths.sessionsDir, `agy-${fakePid}.json`),
      );
    }

    const cfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
      ANTIGRAVITY_AGENTAPI_EXE: '/usr/local/bin/agy',
    });

    // Live presence fd (convB) takes precedence over older hook convA for the same agy process
    const route = resolveSessionRoute(
      cfg,
      { pid: fakePid, startTicks: '987654321' },
      fakeProc,
    );
    const expectedConv = symlinkCreated ? convB : convA;
    assert.equal(route.ready, true);
    assert.equal(route.conversationId, expectedConv);
    assert.equal(route.conversationSource, symlinkCreated ? 'proc_presence_fd' : 'session_hook');

    let capturedCall = null;
    const res = await deliverToAgySession(route, 'Discord: blue', '<channel>hi</channel>', {
      execFile: (bin, args, opts, cb) => {
        capturedCall = { bin, args, env: opts.env };
        cb(
          null,
          JSON.stringify({
            response: { sendMessage: { recipientId: expectedConv, content: '<channel>hi</channel>' } },
          }),
          '',
        );
      },
    });
    assert.equal(res.recipientId, expectedConv);
    assert.deepEqual(capturedCall.args.slice(0, 4), [
      'agentapi',
      'send-message',
      '--title=Discord: blue',
      expectedConv,
    ]);
    assert.equal(capturedCall.env.ANTIGRAVITY_CSRF_TOKEN, 'csrf-secret');

    // Receiver lock acquire + release
    const l1 = acquireReceiverLock(paths, { pid: fakePid, startTicks: '987654321' });
    assert.equal(l1.acquired, true);
    releaseReceiverLock(paths);
    assert.equal(fs.existsSync(paths.receiverLockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway + MCP: end-to-end inbound multi-thread delivery, chunking, exfil guard, and JSON-RPC tools', async () => {
  const { dir, paths } = makeTempState();
  try {
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveAccessState(paths.accessPath, {
      dmPolicy: 'allowlist',
      allowBots: true,
      allowFrom: ['human-1', 'bot-peer'],
      groups: {
        'chan-main': { requireMention: true, allowBots: true, allowFrom: [] },
      },
    });

    const delivered = [];
    const sentMessages = [];

    class FakeClient {
      constructor() {
        this.handlers = {};
        this.user = { id: 'my-bot-id', tag: 'AgyBot#0001' };
        this.channels = {
          fetch: async (id) => ({
            id,
            name: id === 'thread-99' ? 'kernel-opt-thread' : 'main',
            guildId: id === 'dm-1' ? null : 'guild-1',
            type: id === 'dm-1' ? 1 : id === 'thread-99' ? 11 : 0,
            parentId: id === 'thread-99' ? 'chan-main' : null,
            recipientId: id === 'dm-1' ? 'human-1' : null,
            isTextBased: () => true,
            isThread: () => id === 'thread-99',
            send: async (payload) => {
              const outId = `out-${sentMessages.length + 1}`;
              sentMessages.push({ channelId: id, outId, payload });
              return { id: outId };
            },
            messages: {
              fetch: async () =>
                new Map([
                  [
                    'm-prev',
                    {
                      id: 'm-prev',
                      content: 'previous msg',
                      author: { id: 'bot-peer', username: 'ClaudeBlue', bot: true },
                      createdAt: new Date('2026-11-23T19:00:00Z'),
                      attachments: new Map(),
                    },
                  ],
                ]),
            },
          }),
        };
      }
      on(ev, fn) {
        this.handlers[ev] = fn;
      }
      async login() {
        if (this.handlers.ready) this.handlers.ready(this);
        return 'ok';
      }
      async destroy() {}
    }

    const fakeDiscord = {
      Client: FakeClient,
      Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
      GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
      Partials: { Channel: 1 },
    };

    const cfg = loadConfig({ HOME: dir, DISCORD_STATE_DIR: paths.stateDir });
    const service = createDiscordService({
      initialConfig: cfg,
      logger: () => {},
      deps: {
        ownerAgy: null,
        discord: fakeDiscord,
        resolveSessionRoute: () => ({
          ready: true,
          conversationId: '056d4d74-ec64-49e0-a690-8eadf717a570',
          conversationSource: 'proc_presence_fd',
        }),
        deliverToAgySession: async (route, title, content) => {
          delivered.push({ route, title, content });
          return { recipientId: route.conversationId };
        },
      },
    });

    await service.tryConnectGateway();

    // Inbound 1: Thread message from peer bot mentioning us
    await service.handleInboundMessage({
      id: 'in-thread-1',
      channelId: 'thread-99',
      guildId: 'guild-1',
      content: '<@my-bot-id> can you benchmark the 950DT matmul?',
      author: { id: 'bot-peer', username: 'ClaudeBlue', bot: true },
      channel: {
        type: 11,
        name: 'kernel-opt-thread',
        parentId: 'chan-main',
        isThread: () => true,
        sendTyping: async () => {},
      },
      mentions: {
        everyone: false,
        users: new Map([['my-bot-id', true]]),
        roles: new Map(),
      },
      attachments: new Map(),
      createdAt: new Date('2026-11-23T19:05:00Z'),
      react: async () => {},
    });

    // Inbound 1b: Peer bot quote-replies WITHOUT <@my-bot-id> in content, even though Discord sets mentions.users!
    let unmentionedBotReplyReacted = false;
    await service.handleInboundMessage({
      id: 'in-thread-1b',
      channelId: 'thread-99',
      guildId: 'guild-1',
      content: 'Verification passed, no need to reply.',
      reference: { messageId: 'out-prev' },
      fetchReference: async () => ({ id: 'out-prev', author: { id: 'my-bot-id' } }),
      author: { id: 'bot-peer', username: 'ClaudeBlue', bot: true },
      channel: {
        type: 11,
        name: 'kernel-opt-thread',
        parentId: 'chan-main',
        isThread: () => true,
        sendTyping: async () => {},
      },
      mentions: {
        everyone: false,
        // Discord gateway populates mentions.users with repliedUser on native quote-replies!
        users: new Map([['my-bot-id', true]]),
        repliedUser: { id: 'my-bot-id' },
        roles: new Map(),
      },
      attachments: new Map(),
      createdAt: new Date('2026-11-23T19:05:02Z'),
      react: async () => {
        unmentionedBotReplyReacted = true;
      },
    });
    assert.equal(unmentionedBotReplyReacted, false, 'Must not react or ingest unmentioned bot quote-reply');

    // Inbound 2: Direct Message from allowlisted human -> SAME session!
    await service.handleInboundMessage({
      id: 'in-dm-2',
      channelId: 'dm-1',
      guildId: null,
      content: 'Please prioritize the flash-attention thread first.',
      author: { id: 'human-1', username: 'owner', bot: false },
      channel: {
        type: 1,
        name: 'DM',
        isThread: () => false,
        sendTyping: async () => {},
      },
      mentions: { everyone: false, users: new Map(), roles: new Map() },
      attachments: new Map(),
      createdAt: new Date('2026-11-23T19:05:05Z'),
      react: async () => {},
    });

    assert.equal(delivered.length, 2, 'Both thread message and DM must route to the same AGY session');
    assert.match(delivered[0].content, /chat_id="thread-99".*is_bot="true"/);
    assert.match(delivered[1].content, /chat_id="dm-1".*is_bot="false"/);

    // Outbound reply via MCP JSON-RPC
    const rpcResponses = [];
    await handleJsonRpcMessage(
      service,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'reply',
          arguments: {
            chat_id: 'thread-99',
            reply_to: 'in-thread-1',
            text: 'Running benchmark now!',
          },
        },
      },
      (msg) => rpcResponses.push(msg),
    );

    assert.equal(rpcResponses[0].result.content[0].text, 'sent (id: out-1)');
    assert.equal(sentMessages[0].channelId, 'thread-99');
    assert.equal(sentMessages[0].payload.reply.messageReference, 'in-thread-1');

    // Exfiltration guard: must block sending state .env
    assert.throws(() => assertSendableFile(paths.envFile, paths.stateDir), /Refusing to upload/);

    // Chunking check
    const chunks = chunkText(`${'a'.repeat(1200)}\n\n${'b'.repeat(1200)}`, 2000, 'newline');
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].length, 1200);
    assert.equal(chunks[1].length, 1200);

    await service.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cli PreInvocation hook: extracts unseen Discord <channel> blocks into TUI user_markdown once', () => {
  const { dir, paths } = makeTempState();
  try {
    const transcript = path.join(dir, 'transcript.jsonl');
    const step = {
      step_index: 10,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content:
        '<SYSTEM_MESSAGE>\n<channel source="discord" chat_id="1500001" channel_name="ops" message_id="m-777" user="alice" is_bot="false">\n&lt;@999000111> hello TUI!\n</channel>\n</SYSTEM_MESSAGE>',
    };
    fs.writeFileSync(transcript, `${JSON.stringify(step)}\n`);

    const b1 = extractNewDiscordBanners(transcript, paths.tuiEchoStatePath);
    assert.equal(b1.length, 1);
    assert.match(b1[0], /\[Discord · #ops\].*@alice/);
    assert.match(b1[0], /> <@999000111> hello TUI!/);

    // Second invocation does not re-emit already echoed message_id
    const b2 = extractNewDiscordBanners(transcript, paths.tuiEchoStatePath);
    assert.equal(b2.length, 0);

    // buildHookResponse injects LS bind prompt when lsAddress/csrfToken missing
    const convId = '00000000-1111-4222-8333-444444444444';
    const unboundOut = buildHookResponse(
      {
        conversationId: convId,
        hookEventName: 'PreInvocation',
        transcriptPath: transcript,
      },
      { HOME: dir, DISCORD_STATE_DIR: paths.stateDir },
      '/opt/plugin',
    );
    assert.equal(unboundOut.injectSteps.length, 1);
    assert.match(unboundOut.injectSteps[0].systemMessage.systemMessage, /bind-hook/);

    // Once LS credentials are bound, buildHookResponse emits TUI banner for new Discord message and no bind prompt
    const step2 = {
      step_index: 11,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content:
        '<SYSTEM_MESSAGE>\n<channel source="discord" chat_id="1500001" channel_name="DM" message_id="m-778" user="bob" is_bot="false">\nhi again\n</channel>\n</SYSTEM_MESSAGE>',
    };
    fs.appendFileSync(transcript, `${JSON.stringify(step2)}\n`);
    const boundOut = buildHookResponse(
      {
        conversationId: convId,
        hookEventName: 'PreInvocation',
        transcriptPath: transcript,
      },
      {
        HOME: dir,
        DISCORD_STATE_DIR: paths.stateDir,
        ANTIGRAVITY_LS_ADDRESS: 'localhost:40585',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
      },
      '/opt/plugin',
    );
    assert.equal(boundOut.injectSteps.length, 1);
    assert.match(boundOut.injectSteps[0].systemMessage.metadata.user_markdown, /hi again/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-hardened safeguards: ANSI escape sanitization, stale backlog archival, duplicate reply suppression, and generation lock check', async () => {
  const { dir, paths } = makeTempState();
  try {
    // 1. ANSI control sequence escaping
    assert.equal(sanitizeControlChars('hello \x1b[31mred\x00world\nnext'), 'hello \\x1b[31mred\\x00world\nnext');

    // 2. Stale backlog (>6h) archived automatically without replaying
    enqueueInbound(paths, {
      source: 'dm',
      channelId: 'dm-old',
      messageId: 'm-stale',
      authorId: 'u-1',
      content: 'very old message',
    });
    const farFuture = Date.now() + 7 * 60 * 60 * 1000;
    const ready = peekPendingQueue(paths, { now: farFuture });
    assert.equal(ready.length, 0);
    assert.equal(readQueueStatus(paths).archivedCount, 1);

    // 3. Receiver lock generation check detects stolen/rotated generation
    const lock = acquireReceiverLock(paths, null);
    assert.equal(lock.acquired, true);
    assert.equal(isCurrentReceiverLock(paths, lock.holder), true);
    assert.equal(
      isCurrentReceiverLock(paths, { ...lock.holder, generation: 'different-gen' }),
      false,
    );
    releaseReceiverLock(paths, lock.holder);

    // 4. Duplicate reply suppression unless followup=true
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveAccessState(paths.accessPath, {
      dmPolicy: 'allowlist',
      allowBots: true,
      allowFrom: ['human-1'],
      groups: { 'chan-1': { requireMention: true, allowBots: true, allowFrom: [] } },
    });

    let sendCount = 0;
    class MinimalClient {
      constructor() {
        this.user = { id: 'bot-1', tag: 'Bot#1' };
        this.channels = {
          fetch: async (id) => ({
            id,
            name: 'chan-1',
            guildId: 'g-1',
            type: 0,
            isTextBased: () => true,
            isThread: () => false,
            send: async () => ({ id: `sent-${++sendCount}` }),
          }),
        };
      }
      on() {}
      async login() {
        return 'ok';
      }
      async destroy() {}
    }

    const svc = createDiscordService({
      initialConfig: loadConfig({
        HOME: dir,
        DISCORD_STATE_DIR: paths.stateDir,
        DISCORD_PROXY_MODE: 'direct',
      }),
      logger: () => {},
      deps: {
        ownerAgy: null,
        discord: {
          Client: MinimalClient,
          Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
          GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
          Partials: { Channel: 1 },
        },
        resolveSessionRoute: () => ({ ready: true, conversationId: '056d4d74-ec64-49e0-a690-8eadf717a570' }),
      },
    });
    await svc.tryConnectGateway();

    const r1 = await svc.sendReply({ chatId: 'chan-1', replyTo: 'src-55', text: 'first answer' });
    assert.equal(r1.duplicateSuppressed, false);
    assert.equal(sendCount, 1);

    const r2 = await svc.sendReply({ chatId: 'chan-1', replyTo: 'src-55', text: 'accidental duplicate' });
    assert.equal(r2.duplicateSuppressed, true);
    assert.equal(sendCount, 1, 'second reply without followup=true must not hit Discord API');

    const r3 = await svc.sendReply({
      chatId: 'chan-1',
      replyTo: 'src-55',
      text: 'explicit followup',
      followup: true,
    });
    assert.equal(r3.duplicateSuppressed, false);
    assert.equal(sendCount, 2);

    await svc.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attachments: 2-step Cloud Attachments upload (58KB .md + retry + file-only), multipart fallback, and validation guards', async () => {
  const { dir, paths } = makeTempState();
  let server = null;
  try {
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveAccessState(paths.accessPath, {
      dmPolicy: 'allowlist',
      allowBots: true,
      allowFrom: ['human-1'],
      groups: { 'chan-1': { requireMention: true, allowBots: true, allowFrom: [] } },
    });

    const putRequests = [];
    let failFirstPut = true;

    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (req.method === 'PUT' && req.url.startsWith('/upload/')) {
          putRequests.push({
            url: req.url,
            contentType: req.headers['content-type'],
            bytes: body,
          });
          if (failFirstPut) {
            failFirstPut = false;
            res.writeHead(503, { 'content-type': 'text/plain' });
            res.end('transient storage error');
            return;
          }
          res.writeHead(200);
          res.end('');
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const restPosts = [];
    const fallbackSends = [];
    let forceCloudReserveError = false;
    let configuredRestOpts = null;

    class CloudCapableClient {
      constructor(opts) {
        configuredRestOpts = opts?.rest || null;
        this.user = { id: 'bot-1', tag: 'Bot#1' };
        this.rest = {
          post: async (route, req) => {
            restPosts.push({ route, body: req.body });
            if (route.endsWith('/attachments')) {
              if (forceCloudReserveError) {
                throw new Error('simulated cloud attachments endpoint failure');
              }
              return {
                attachments: req.body.files.map((f) => ({
                  id: f.id,
                  upload_url: `http://127.0.0.1:${port}/upload/${f.id}/${encodeURIComponent(f.filename)}`,
                  upload_filename: `gcs-bucket/${f.id}-${f.filename}`,
                })),
              };
            }
            if (route.endsWith('/messages')) {
              return { id: `cloud-msg-${restPosts.length}` };
            }
            throw new Error(`Unexpected REST route: ${route}`);
          },
        };
        this.channels = {
          fetch: async (id) => ({
            id,
            name: id === 'dm-1' ? 'DM' : 'chan-1',
            guildId: id === 'dm-1' ? null : 'g-1',
            type: id === 'dm-1' ? 1 : 0,
            recipientId: id === 'dm-1' ? 'human-1' : null,
            isTextBased: () => true,
            isThread: () => false,
            send: async (payload) => {
              const outId = `fallback-msg-${fallbackSends.length + 1}`;
              fallbackSends.push({ id, outId, payload });
              return { id: outId };
            },
          }),
        };
      }
      on() {}
      async login() {
        return 'ok';
      }
      async destroy() {}
    }

    const cfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      DISCORD_PROXY_MODE: 'direct',
      DISCORD_REST_TIMEOUT_MS: '45000',
      DISCORD_TRANSFER_TIMEOUT_MS: '15000',
    });
    const svc = createDiscordService({
      initialConfig: cfg,
      logger: () => {},
      deps: {
        ownerAgy: null,
        discord: {
          Client: CloudCapableClient,
          Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
          GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
          Partials: { Channel: 1 },
        },
        resolveSessionRoute: () => ({
          ready: true,
          conversationId: '056d4d74-ec64-49e0-a690-8eadf717a570',
        }),
      },
    });
    await svc.tryConnectGateway();
    assert.equal(configuredRestOpts.timeout, 45000, 'Client must configure generous REST timeout');

    // 1. 58 KB Markdown upload via 2-step Cloud Attachments (with transient 503 retry on PUT!)
    const mdPath = path.join(dir, 'ARCHITECTURE_ANALYSIS_58KB.md');
    const mdContent = `# Architecture Analysis\n\n${'Optimization details line.\n'.repeat(2200)}`;
    fs.writeFileSync(mdPath, mdContent, 'utf8');
    const expectedBytes = fs.readFileSync(mdPath);
    assert.ok(expectedBytes.length > 58000);

    const rpcOut = [];
    await handleJsonRpcMessage(
      svc,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'reply',
          arguments: {
            chat_id: 'dm-1',
            reply_to: 'in-msg-1',
            text: 'Here is the 58KB report.',
            files: [mdPath],
            followup: true,
          },
        },
      },
      (m) => rpcOut.push(m),
    );
    assert.equal(rpcOut[0].result.isError, undefined);
    assert.match(rpcOut[0].result.content[0].text, /^sent \(id: cloud-msg-\d+, attachments: 1\)$/);
    assert.equal(putRequests.length, 2, 'First 503 PUT must retry automatically and succeed');
    assert.equal(Buffer.compare(putRequests[1].bytes, expectedBytes), 0, 'Uploaded bytes must match file 100%');
    assert.match(putRequests[1].contentType, /^text\/markdown/);
    assert.equal(fallbackSends.length, 0, 'Cloud Attachments path should not hit legacy multipart send');

    const msgPost = restPosts.find((p) => p.route === '/channels/dm-1/messages');
    assert.ok(msgPost, 'Must create message via pure-JSON REST POST');
    assert.equal(msgPost.body.attachments.length, 1);
    assert.equal(msgPost.body.attachments[0].filename, 'ARCHITECTURE_ANALYSIS_58KB.md');
    assert.equal(msgPost.body.message_reference.message_id, 'in-msg-1');

    // 2. File-only reply (omitted text) via MCP JSON-RPC
    const tinyTxt = path.join(dir, 'probe74.txt');
    fs.writeFileSync(tinyTxt, 'x'.repeat(74));
    const rpcFileOnly = [];
    await handleJsonRpcMessage(
      svc,
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'reply',
          arguments: {
            chat_id: 'dm-1',
            files: [tinyTxt],
          },
        },
      },
      (m) => rpcFileOnly.push(m),
    );
    assert.equal(rpcFileOnly[0].result.isError, undefined);
    assert.match(rpcFileOnly[0].result.content[0].text, /attachments: 1\)$/);

    // 3. Automatic fallback to buffered multipart ch.send when Cloud Attachments fails
    forceCloudReserveError = true;
    const fallbackRes = await svc.sendReply({
      chatId: 'chan-1',
      text: 'Fallback upload test',
      files: [tinyTxt],
    });
    assert.equal(fallbackSends.length, 1);
    assert.ok(Buffer.isBuffer(fallbackSends[0].payload.files[0].attachment), 'Fallback must pass in-memory Buffer');
    assert.equal(fallbackSends[0].payload.files[0].attachment.length, 74);
    assert.match(fallbackRes.message, /attachments: 1/);

    // 4. Validation guards: empty text + empty files, missing file, directory path, state .env exfil
    await assert.rejects(
      () => svc.sendReply({ chatId: 'dm-1', text: '   ', files: [] }),
      /requires non-empty text or at least one file/,
    );
    await assert.rejects(
      () => svc.sendReply({ chatId: 'dm-1', text: 'missing', files: [path.join(dir, 'nope.txt')] }),
      /Attachment file not found/,
    );
    await assert.rejects(
      () => svc.sendReply({ chatId: 'dm-1', text: 'dir', files: [dir] }),
      /not a regular file/,
    );
    await assert.rejects(
      () => svc.sendReply({ chatId: 'dm-1', text: 'secret', files: [paths.envFile] }),
      /Refusing to upload internal channel state file/,
    );

    await svc.shutdown();
  } finally {
    if (server) server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attachments: download_attachment preserves filenames, retries transient errors, verifies SHA-256, and guards save_dir/25MB', async () => {
  const { dir, paths } = makeTempState();
  let cdnServer = null;
  try {
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveAccessState(paths.accessPath, {
      dmPolicy: 'allowlist',
      allowBots: true,
      allowFrom: ['human-1'],
      groups: {},
    });

    const configPayload = Buffer.from('{"team":"alpha","threshold":0.95}\n', 'utf8');
    const archivePayload = crypto.randomBytes(8192);
    let configHits = 0;

    cdnServer = http.createServer((req, res) => {
      if (req.url === '/cdn/config') {
        configHits += 1;
        if (configHits === 1) {
          res.writeHead(502);
          res.end('bad gateway');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(configPayload);
        return;
      }
      if (req.url === '/cdn/logs.tar.xz') {
        res.writeHead(200, { 'content-type': 'application/x-xz' });
        res.end(archivePayload);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
    const port = cdnServer.address().port;

    const fakeAttachments = new Map([
      [
        'att-100',
        {
          id: 'att-100',
          name: 'config',
          url: `http://127.0.0.1:${port}/cdn/config`,
          contentType: 'application/json',
          size: configPayload.length,
        },
      ],
      [
        'att-101',
        {
          id: 'att-101',
          name: '../logs.tar.xz',
          url: `http://127.0.0.1:${port}/cdn/logs.tar.xz`,
          contentType: 'application/x-xz',
          size: archivePayload.length,
        },
      ],
    ]);

    class DownloadTestClient {
      constructor() {
        this.user = { id: 'bot-1', tag: 'Bot#1' };
        this.channels = {
          fetch: async (id) => ({
            id,
            name: 'DM',
            guildId: null,
            type: 1,
            recipientId: 'human-1',
            isTextBased: () => true,
            isThread: () => false,
            messages: {
              fetch: async (arg) => {
                if (typeof arg === 'string') {
                  return { id: arg, attachments: fakeAttachments };
                }
                return new Map([
                  [
                    'msg-with-att',
                    {
                      id: 'msg-with-att',
                      content: 'attached files',
                      author: { id: 'human-1', username: 'alice', bot: false },
                      createdAt: new Date('2026-11-24T19:00:00Z'),
                      attachments: fakeAttachments,
                    },
                  ],
                ]);
              },
            },
          }),
        };
      }
      on() {}
      async login() {
        return 'ok';
      }
      async destroy() {}
    }

    const svc = createDiscordService({
      initialConfig: loadConfig({
        HOME: dir,
        DISCORD_STATE_DIR: paths.stateDir,
        DISCORD_PROXY_MODE: 'direct',
      }),
      logger: () => {},
      deps: {
        ownerAgy: null,
        fetch: globalThis.fetch,
        discord: {
          Client: DownloadTestClient,
          Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
          GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
          Partials: { Channel: 1 },
        },
        resolveSessionRoute: () => ({
          ready: true,
          conversationId: '056d4d74-ec64-49e0-a690-8eadf717a570',
        }),
      },
    });
    await svc.tryConnectGateway();

    // History output surfaces attachment IDs and sanitized filenames
    const hist = await svc.fetchMessages({ channelId: 'dm-1', limit: 5 });
    assert.match(hist.formatted, /\+2att\[att-100:config \(\d+KB\), att-101:logs\.tar\.xz \(\d+KB\)\]/);

    // Default inbox download + transient 502 retry + exact SHA-256 verification
    const dlOut = [];
    await handleJsonRpcMessage(
      svc,
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'download_attachment',
          arguments: { chat_id: 'dm-1', message_id: 'msg-with-att' },
        },
      },
      (m) => dlOut.push(m),
    );
    const dlText = dlOut[0].result.content[0].text;
    assert.match(dlText, /downloaded 2 attachment\(s\):/);
    assert.equal(configHits, 2, 'Transient 502 on attachment download must retry once');

    const inboxFiles = fs.readdirSync(paths.inboxDir).sort();
    assert.equal(inboxFiles.length, 2);
    const savedConfig = inboxFiles.find((f) => f.endsWith('-att-100-config'));
    const savedArchive = inboxFiles.find((f) => f.endsWith('-att-101-logs.tar.xz'));
    assert.ok(savedConfig, 'Extensionless filename "config" must be preserved without appending .bin');
    assert.ok(savedArchive, 'Path traversal "../logs.tar.xz" must sanitize to basename "logs.tar.xz"');
    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(paths.inboxDir, savedConfig)), configPayload),
      0,
    );
    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(paths.inboxDir, savedArchive)), archivePayload),
      0,
    );

    // Custom save_dir + attachment_id filter
    const customDir = path.join(dir, 'downloads');
    const filteredText = await svc.downloadMessageAttachments({
      chatId: 'dm-1',
      messageId: 'msg-with-att',
      saveDir: customDir,
      attachmentId: 'att-100',
    });
    assert.match(filteredText, /downloaded 1 attachment\(s\):/);
    assert.equal(fs.readdirSync(customDir).length, 1);

    // State directory write guard
    assert.throws(
      () => assertWritableDownloadDir(paths.stateDir, paths.stateDir),
      /Refusing to write downloaded attachments into internal state directory/,
    );
    assert.doesNotThrow(() => assertWritableDownloadDir(paths.inboxDir, paths.stateDir));

    // Helper unit checks
    assert.equal(sanitizeAttachmentFilename('FAG_MXFP8_ANALYSIS.md'), 'FAG_MXFP8_ANALYSIS.md');
    assert.equal(inferMimeType('report.md'), 'text/markdown; charset=utf-8');
    assert.equal(inferMimeType('bundle.tar.xz'), 'application/x-xz');

    await svc.shutdown();
  } finally {
    if (cdnServer) cdnServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-route (Windows): unwraps agentapi.bat to native .exe and passes multiline Unicode via execFile without shell', async () => {
  const { dir } = makeTempState();
  try {
    const geminiHome = path.join(dir, '.gemini');
    const binDir = path.join(geminiHome, 'antigravity', 'bin');
    const exeDir = path.join(dir, 'AppData', 'Local', 'Programs', 'antigravity', 'resources', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(exeDir, { recursive: true });

    const fakeExe = path.join(exeDir, 'language_server.exe');
    fs.writeFileSync(fakeExe, 'MZ-fake-pe');
    const fakeBat = path.join(binDir, 'agentapi.bat');
    fs.writeFileSync(fakeBat, `@echo off\r\n"${fakeExe}" agentapi %*\r\n`, 'utf8');

    const unwrapped = parseWindowsBatchWrapper(fakeBat);
    assert.ok(unwrapped);
    assert.equal(unwrapped.bin, fakeExe);
    assert.deepEqual(unwrapped.subcommandPrefix, ['agentapi']);
    assert.equal(unwrapped.isBatch, false);

    const discovered = resolveDefaultAgentapiBin({ HOME: dir, GEMINI_HOME: geminiHome }, 'win32');
    assert.equal(discovered.bin, fakeExe);
    assert.deepEqual(discovered.subcommandPrefix, ['agentapi']);
    assert.equal(discovered.isBatch, false);

    const convId = '12345678-1234-4234-8234-1234567890ab';
    const multilinePayload = '<channel source="discord">中文测试 & | ^ %PATH% > out\nLine 2 "quoted"</channel>';
    let captured = null;
    await deliverToAgySession(
      {
        ready: true,
        conversationId: convId,
        lsAddress: '127.0.0.1:50051',
        csrfToken: 'win-csrf',
        agentapiBin: discovered.bin,
        agentapiPrefix: discovered.subcommandPrefix,
        agentapiIsBatch: discovered.isBatch,
      },
      'Discord: win-test',
      multilinePayload,
      {
        execFile: (bin, args, opts, cb) => {
          captured = { bin, args, env: opts.env };
          cb(null, JSON.stringify({ response: { sendMessage: { recipientId: convId } } }), '');
        },
      },
    );

    assert.equal(captured.bin, fakeExe);
    assert.deepEqual(captured.args, [
      'agentapi',
      'send-message',
      '--title=Discord: win-test',
      convId,
      multilinePayload,
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-route (App mode): pinned 1-Bot=1-Main-Session resists tab hijacking and tracks rotated LS credentials', () => {
  const { dir, paths } = makeTempState();
  try {
    const convMain = '11111111-1111-4111-8111-111111111111';
    const convOtherTab = '22222222-2222-4222-8222-222222222222';
    const convRebound = '33333333-3333-4333-8333-333333333333';

    // Require-pin mode blocks delivery until explicitly pinned
    const strictCfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      AGY_DISCORD_REQUIRE_PIN: '1',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41001',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-v1',
    });
    const blocked = resolveSessionRoute(strictCfg, null, path.join(dir, 'no-proc'));
    assert.equal(blocked.ready, false);
    assert.equal(blocked.reason, 'waiting_for_session_pin');

    // Main tab binds LS creds v1 and pins itself as the single main brain
    recordHookSessionBind(
      paths,
      { conversationId: convMain, hookEventName: 'SessionStart' },
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41001',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-v1',
      },
      path.join(dir, 'no-proc'),
    );
    pinSessionBinding(paths, convMain, { source: 'test', note: 'main-brain' });

    // An unrelated App tab opens later after an App restart (rotated LS port & CSRF)
    recordHookSessionBind(
      paths,
      { conversationId: convOtherTab, hookEventName: 'SessionStart' },
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42002',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-v2',
      },
      path.join(dir, 'no-proc'),
    );

    const appCfg = loadConfig({ HOME: dir, DISCORD_STATE_DIR: paths.stateDir });
    const pinnedRoute = resolveSessionRoute(appCfg, null, path.join(dir, 'no-proc'));
    assert.equal(pinnedRoute.ready, true);
    assert.equal(pinnedRoute.conversationId, convMain, 'Unrelated App tab must NOT hijack pinned bot session');
    assert.equal(pinnedRoute.bindingMode, 'pinned_session');
    assert.equal(pinnedRoute.lsAddress, '127.0.0.1:42002', 'Must pick up rotated LS credentials');
    assert.equal(pinnedRoute.csrfToken, 'csrf-v2');

    // Explicit unbind pauses inbound push cleanly
    unpinSessionBinding(paths, { source: 'test' });
    assert.equal(readPinnedSessionBinding(paths).unbound, true);
    const pausedRoute = resolveSessionRoute(appCfg, null, path.join(dir, 'no-proc'));
    assert.equal(pausedRoute.ready, false);
    assert.equal(pausedRoute.reason, 'session_unbound');
    assert.equal(pausedRoute.bindingMode, 'pinned_unbound');

    // Rebinding switches the single main brain to a new conversation cleanly
    pinSessionBinding(paths, convRebound, { source: 'test' });
    const reboundRoute = resolveSessionRoute(appCfg, null, path.join(dir, 'no-proc'));
    assert.equal(reboundRoute.ready, true);
    assert.equal(reboundRoute.conversationId, convRebound);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP tools + hook: discord_bind_session / discord_unbind_session and PreInvocation suppresses echo on non-pinned App tabs', async () => {
  const { dir, paths } = makeTempState();
  try {
    const convMain = 'aaaaaaaa-1111-4111-8111-111111111111';
    const convOther = 'bbbbbbbb-2222-4222-8222-222222222222';
    const noProc = path.join(dir, 'no-proc');

    recordHookSessionBind(
      paths,
      { conversationId: convMain, hookEventName: 'SessionStart' },
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43003',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-v3',
      },
      noProc,
    );

    const cfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      DISCORD_CHANNEL_DISABLE_LOGIN: '1',
    });
    const service = createDiscordService({
      initialConfig: cfg,
      logger: () => {},
      deps: { ownerAgy: null },
    });

    const out = [];
    await handleJsonRpcMessage(
      service,
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'discord_bind_session',
          arguments: { conversation_id: convMain, note: 'primary-app-session' },
        },
      },
      (m) => out.push(m),
    );
    const bindPayload = JSON.parse(out[0].result.content[0].text);
    assert.equal(bindPayload.bound, true);
    assert.equal(bindPayload.conversationId, convMain);
    assert.equal(bindPayload.bindingMode, 'pinned_session');

    // PreInvocation on a NON-pinned App tab must NOT echo Discord banners or bind-hook prompts
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content:
          '<SYSTEM_MESSAGE>\n<channel source="discord" chat_id="9001" channel_name="dev" message_id="m-pin-1" user="alice" is_bot="false">\nhello main brain\n</channel>\n</SYSTEM_MESSAGE>',
      })}\n`,
    );

    const otherTabHook = buildHookResponse(
      { conversationId: convOther, hookEventName: 'PreInvocation', transcriptPath: transcript },
      { HOME: dir, DISCORD_STATE_DIR: paths.stateDir },
      '/opt/plugin',
    );
    assert.deepEqual(otherTabHook, {}, 'Non-pinned App tab must not receive Discord banner or bind prompt');

    // PreInvocation on the PINNED main tab receives the Discord banner cleanly
    const mainTabHook = buildHookResponse(
      { conversationId: convMain, hookEventName: 'PreInvocation', transcriptPath: transcript },
      {
        HOME: dir,
        DISCORD_STATE_DIR: paths.stateDir,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43003',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-v3',
      },
      '/opt/plugin',
    );
    assert.equal(mainTabHook.injectSteps.length, 1);
    assert.match(mainTabHook.injectSteps[0].systemMessage.metadata.user_markdown, /hello main brain/);

    // Unbind via MCP tool
    await handleJsonRpcMessage(
      service,
      {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'discord_unbind_session', arguments: {} },
      },
      (m) => out.push(m),
    );
    const unbindPayload = JSON.parse(out[1].result.content[0].text);
    assert.equal(unbindPayload.bound, false);
    assert.equal(unbindPayload.unbound, true);

    const status = service.getStatus();
    assert.equal(status.sessionRoute.ready, false);
    assert.equal(status.sessionRoute.reason, 'session_unbound');

    await service.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('network-env (Windows): parses Registry ProxyEnable/ProxyServer formats and leaves Linux/WSL static behavior untouched', async () => {
  assert.equal(parseWindowsProxyServer('proxyca.huawei.com:8080'), 'http://proxyca.huawei.com:8080');
  assert.equal(parseWindowsProxyServer('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(
    parseWindowsProxyServer('http=10.0.0.1:8080;https=10.0.0.2:8443;ftp=10.0.0.3:21'),
    'http://10.0.0.2:8443',
  );
  assert.equal(parseWindowsProxyServer(''), '');

  const regEnabled = parseWindowsRegQueryOutput(
    [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    proxyca.huawei.com:8080',
      '    AutoConfigURL    REG_SZ    ',
    ].join('\r\n'),
  );
  assert.equal(regEnabled.enabled, true);
  assert.equal(regEnabled.proxyUrl, 'http://proxyca.huawei.com:8080');

  const regDisabled = parseWindowsRegQueryOutput(
    [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    proxyca.huawei.com:8080',
    ].join('\r\n'),
  );
  assert.equal(regDisabled.enabled, false);
  assert.equal(regDisabled.proxyUrl, '');

  // Linux/WSL path must NEVER shell out to reg.exe and preserves static proxy semantics
  let regCalledOnLinux = false;
  const linuxRes = await resolveEffectiveProxy(
    { proxyMode: 'static', proxyUrl: 'http://corp-proxy:8080' },
    {
      platform: 'linux',
      execFile: () => {
        regCalledOnLinux = true;
      },
    },
  );
  assert.equal(regCalledOnLinux, false);
  assert.equal(linuxRes.proxyUrl, 'http://corp-proxy:8080');
  assert.equal(linuxRes.source, 'static_env');
  assert.equal(linuxRes.dynamic, false);

  // Windows readWindowsSystemProxy handles transient reg.exe error gracefully without flapping
  const errRes = await readWindowsSystemProxy({
    platform: 'win32',
    execFile: (_bin, _args, _opts, cb) => cb(new Error('reg query busy')),
  });
  assert.equal(errRes.proxyUrl, null);
  assert.match(errRes.error, /reg query busy/);
});

test('gateway (Windows): hot-reconnects in-place on VPN/system proxy toggle, sleep/hibernate resume, and disconnect watchdog', async () => {
  const { dir, paths } = makeTempState();
  try {
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveEnvKey(paths.envFile, 'DISCORD_PROXY_MODE', 'system');

    let fakeNow = 1_700_000_000_000;
    let currentSysProxy = {
      mode: 'system',
      proxyUrl: 'http://proxyca.huawei.com:8080',
      source: 'windows_system_proxy',
      dynamic: true,
      error: null,
    };

    const configuredProxies = [];
    const createdClients = [];
    let destroyCount = 0;

    class HotReconnectClient {
      constructor() {
        this.handlers = {};
        this.user = { id: 'bot-win', tag: 'Agy01#7462' };
        createdClients.push(this);
      }
      on(ev, fn) {
        this.handlers[ev] = fn;
      }
      emit(ev, ...args) {
        if (this.handlers[ev]) this.handlers[ev](...args);
      }
      async login() {
        if (this.handlers.ready) this.handlers.ready(this);
        return 'ok';
      }
      async destroy() {
        destroyCount += 1;
      }
    }

    const cfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      AGY_DISCORD_SLEEP_JUMP_MS: '30000',
    });

    const svc = createDiscordService({
      initialConfig: cfg,
      logger: () => {},
      deps: {
        ownerAgy: null,
        now: () => fakeNow,
        resolveEffectiveProxy: async () => ({ ...currentSysProxy }),
        configureNetwork: (_cfg, _log, opts) => {
          configuredProxies.push(opts.effectiveProxyUrl);
          return { close: async () => {} };
        },
        discord: {
          Client: HotReconnectClient,
          Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
          GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
          Partials: { Channel: 1 },
        },
        resolveSessionRoute: () => ({
          ready: true,
          bindingMode: 'pinned_session',
          conversationId: '29266ea8-74f3-4657-91a6-a9ebad03a612',
        }),
      },
    });

    // 1. Startup on company LAN / VPN with Windows system proxy
    await svc.tryConnectGateway({ reason: 'startup' });
    assert.deepEqual(configuredProxies, ['http://proxyca.huawei.com:8080']);
    assert.equal(svc.getStatus().network.activeProxySource, 'windows_system_proxy');
    assert.equal(svc.getStatus().network.reconnectCount, 0);

    // 2. Normal 5s tick with unchanged proxy -> noop
    fakeNow += 5000;
    const noopRes = await svc.checkNetworkAndHealth();
    assert.equal(noopRes.action, 'noop');
    assert.equal(createdClients.length, 1);

    // 3. Disconnect VPN / switch to home direct Wi-Fi (ProxyEnable=0) -> hot-reconnect to direct!
    currentSysProxy = {
      mode: 'system',
      proxyUrl: '',
      source: 'windows_system_direct',
      dynamic: true,
      error: null,
    };
    fakeNow += 5000;
    const directRes = await svc.checkNetworkAndHealth();
    assert.equal(directRes.action, 'reconnected');
    assert.equal(directRes.reason, 'proxy_changed');
    assert.equal(destroyCount, 1);
    assert.deepEqual(configuredProxies, ['http://proxyca.huawei.com:8080', '']);
    assert.equal(svc.getStatus().network.activeProxyUrl, '');
    assert.equal(svc.getStatus().network.activeProxySource, 'windows_system_direct');
    assert.equal(svc.getStatus().network.reconnectCount, 1);

    // 4. Turn VPN back on -> hot-reconnect back to proxy!
    currentSysProxy = {
      mode: 'system',
      proxyUrl: 'http://proxyca.huawei.com:8080',
      source: 'windows_system_proxy',
      dynamic: true,
      error: null,
    };
    fakeNow += 5000;
    const vpnRes = await svc.checkNetworkAndHealth();
    assert.equal(vpnRes.action, 'reconnected');
    assert.equal(vpnRes.reason, 'proxy_changed');
    assert.equal(destroyCount, 2);
    assert.equal(svc.getStatus().network.activeProxyUrl, 'http://proxyca.huawei.com:8080');
    assert.equal(svc.getStatus().network.reconnectCount, 2);

    // 5. Laptop Hibernate / Sleep wake-up (+120s clock jump) -> clean forced reconnect!
    fakeNow += 120_000;
    const wakeRes = await svc.checkNetworkAndHealth();
    assert.equal(wakeRes.action, 'reconnected');
    assert.equal(wakeRes.reason, 'system_sleep_resume');
    assert.equal(destroyCount, 3);
    assert.equal(svc.getStatus().network.reconnectCount, 3);
    assert.equal(svc.getStatus().network.lastReconnectReason, 'system_sleep_resume');

    // 6. Disconnected shard stuck > 45s (2 normal ticks of 25s each) -> disconnect_watchdog reconnect!
    createdClients[createdClients.length - 1].emit('shardDisconnect');
    assert.equal(svc.getStatus().gateway.connected, false);
    fakeNow += 25_000;
    assert.equal((await svc.checkNetworkAndHealth()).action, 'noop');
    fakeNow += 25_000;
    const wdRes = await svc.checkNetworkAndHealth();
    assert.equal(wdRes.action, 'reconnected');
    assert.equal(wdRes.reason, 'disconnect_watchdog');
    assert.equal(destroyCount, 4);
    assert.equal(svc.getStatus().gateway.connected, true);

    await svc.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-route & cli: detects stale LS credentials via parent PID change or delivery error and triggers PreInvocation self-heal', () => {
  const { dir, paths } = makeTempState();
  try {
    const convMain = '44444444-1111-4111-8111-111111111111';
    const noProc = path.join(dir, 'no-proc');

    // Error classifier matches Windows connectex, POSIX ECONNREFUSED, and 401/403 CSRF failures
    assert.equal(
      isStaleLsDeliveryError(
        'agentapi send-message failed: dial tcp 127.0.0.1:5131: connectex: No connection could be made because the target machine actively refused it.',
      ),
      true,
    );
    assert.equal(isStaleLsDeliveryError('HTTP 401 Unauthenticated: invalid csrf token'), true);
    assert.equal(isStaleLsDeliveryError('conversation busy, retry later'), false);

    // Bind initial credentials + pin main session + confirm live under LS PID 10001
    recordHookSessionBind(
      paths,
      { conversationId: convMain, hookEventName: 'SessionStart' },
      { ANTIGRAVITY_LS_ADDRESS: 'localhost:5131', ANTIGRAVITY_CSRF_TOKEN: 'csrf-old' },
      noProc,
    );
    pinSessionBinding(paths, convMain, { source: 'test' });
    assert.equal(confirmLsCredentialsLive(paths, 'localhost:5131', 10001), true);
    assert.equal(readLsCredentials(paths).lsPid, 10001);

    // Same parent PID (e.g. plugin disabled & re-enabled without LS restart) -> stays healthy!
    assert.equal(reconcileLsParentProcess(paths, 10001).changed, false);
    const cfg = loadConfig({ HOME: dir, DISCORD_STATE_DIR: paths.stateDir });
    assert.equal(resolveSessionRoute(cfg, null, noProc).ready, true);

    // LS restarts with new PID 20002 -> instantly marked stale!
    const recon = reconcileLsParentProcess(paths, 20002);
    assert.equal(recon.changed, true);
    assert.equal(recon.previousLsPid, 10001);
    assert.equal(recon.currentLsPid, 20002);

    const staleRoute = resolveSessionRoute(cfg, null, noProc);
    assert.equal(staleRoute.ready, false);
    assert.equal(staleRoute.reason, 'ls_credentials_stale');
    assert.equal(staleRoute.staleReason, 'ls_process_restarted');
    assert.equal(staleRoute.staleAddress, 'localhost:5131');

    // PreInvocation (invocationNum 0) without LS env must NOT copy dead prior creds; it must inject re-bind prompt!
    const hookTurnStart = buildHookResponse(
      { conversationId: convMain, hookEventName: 'PreInvocation', invocationNum: 0 },
      { HOME: dir, DISCORD_STATE_DIR: paths.stateDir },
      '/opt/plugin',
    );
    assert.equal(hookTurnStart.injectSteps.length, 1);
    assert.match(hookTurnStart.injectSteps[0].systemMessage.systemMessage, /stale/i);
    assert.match(hookTurnStart.injectSteps[0].systemMessage.systemMessage, /bind-hook/);

    // Follow-up model call in the same turn (invocationNum 1) must NOT spam duplicate bind prompts
    const hookFollowup = buildHookResponse(
      { conversationId: convMain, hookEventName: 'PreInvocation', invocationNum: 1 },
      { HOME: dir, DISCORD_STATE_DIR: paths.stateDir },
      '/opt/plugin',
    );
    assert.deepEqual(hookFollowup, {});

    // Running bind-hook from run_command with fresh LS env clears stale and restores ready route
    const refreshed = recordHookSessionBind(
      paths,
      { conversationId: convMain, hookEventName: '' },
      { ANTIGRAVITY_LS_ADDRESS: 'localhost:5826', ANTIGRAVITY_CSRF_TOKEN: 'csrf-new' },
      noProc,
    );
    assert.equal(refreshed.lsCredentialsStale, false);
    const liveRoute = resolveSessionRoute(cfg, null, noProc);
    assert.equal(liveRoute.ready, true);
    assert.equal(liveRoute.lsAddress, 'localhost:5826');
    assert.equal(liveRoute.csrfToken, 'csrf-new');

    // Race guard: late stale mark for old address must NOT clobber freshly updated localhost:5826
    const raceRes = markLsCredentialsStale(paths, 'delivery_connection_refused', {
      lsAddress: 'localhost:5131',
      lsPid: 20002,
    });
    assert.equal(raceRes.marked, false);
    assert.equal(raceRes.reason, 'already_refreshed');
    assert.equal(resolveSessionRoute(cfg, null, noProc).ready, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway: ECONNREFUSED marks LS stale, sends ONE debounced notice to human (never bot, no reply receipt), and drains after refresh', async () => {
  const { dir, paths } = makeTempState();
  try {
    const convMain = '55555555-1111-4111-8111-111111111111';
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveAccessState(paths.accessPath, {
      dmPolicy: 'allowlist',
      allowBots: true,
      allowFrom: ['human-1', 'peer-bot'],
      groups: { 'chan-1': { requireMention: false, allowBots: true, allowFrom: [] } },
    });
    recordHookSessionBind(
      paths,
      { conversationId: convMain },
      { ANTIGRAVITY_LS_ADDRESS: 'localhost:5131', ANTIGRAVITY_CSRF_TOKEN: 'csrf-old' },
      path.join(dir, 'no-proc'),
    );
    pinSessionBinding(paths, convMain, { source: 'test' });

    let fakeNow = 1_700_000_000_000;
    const sentToDiscord = [];
    const deliveredToAgy = [];

    class StaleNoticeClient {
      constructor() {
        this.handlers = {};
        this.user = { id: 'bot-1', tag: 'Agy01#7462' };
        this.channels = {
          fetch: async (id) => ({
            id,
            name: id === 'dm-1' ? 'DM' : 'chan-1',
            guildId: id === 'dm-1' ? null : 'g-1',
            type: id === 'dm-1' ? 1 : 0,
            recipientId: id === 'dm-1' ? 'human-1' : null,
            isTextBased: () => true,
            isThread: () => false,
            send: async (payload) => {
              const outId = `notice-${sentToDiscord.length + 1}`;
              sentToDiscord.push({ id, payload });
              return { id: outId };
            },
          }),
        };
      }
      on(ev, fn) {
        this.handlers[ev] = fn;
      }
      async login() {
        if (this.handlers.ready) this.handlers.ready(this);
        return 'ok';
      }
      async destroy() {}
    }

    const cfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      DISCORD_PROXY_MODE: 'direct',
      AGY_DISCORD_WIN_EVENT_BRIDGE: '0',
      AGY_DISCORD_STALE_NOTICE_COOLDOWN_MS: '600000',
    });

    const svc = createDiscordService({
      initialConfig: cfg,
      logger: () => {},
      deps: {
        ownerAgy: null,
        currentLsPid: 32536,
        now: () => fakeNow,
        discord: {
          Client: StaleNoticeClient,
          Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
          GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
          Partials: { Channel: 1 },
        },
        deliverToAgySession: async (route, title, content) => {
          if (route.lsAddress === 'localhost:5131') {
            throw new Error(
              'agentapi send-message failed: dial tcp 127.0.0.1:5131: connectex: No connection could be made because the target machine actively refused it.',
            );
          }
          deliveredToAgy.push({ lsAddress: route.lsAddress, title, content });
          return { recipientId: route.conversationId };
        },
      },
    });

    await svc.tryConnectGateway();

    // 1. Human sends DM while old port 5131 is dead -> marks stale & sends 1 notice (without receipt!)
    await svc.handleInboundMessage({
      id: 'dm-msg-1',
      channelId: 'dm-1',
      guildId: null,
      content: 'hello after VPN reconnect',
      author: { id: 'human-1', username: 'owner', bot: false },
      channel: { type: 1, name: 'DM', isThread: () => false, sendTyping: async () => {} },
      mentions: { everyone: false, users: new Map(), roles: new Map() },
      attachments: new Map(),
      createdAt: new Date(fakeNow),
      react: async () => {},
    });

    assert.equal(svc.getStatus().sessionRoute.ready, false);
    assert.equal(svc.getStatus().sessionRoute.reason, 'ls_credentials_stale');
    assert.equal(sentToDiscord.length, 1, 'Must send one lightweight notice to human sender');
    assert.equal(
      checkReplyReceipt(paths, 'dm-1', 'dm-msg-1'),
      null,
      'Stale notice must NOT create a reply-receipt that would suppress the real reply later',
    );

    // 2. Second human DM 30s later -> debounced (no second notice spam!)
    fakeNow += 30_000;
    await svc.handleInboundMessage({
      id: 'dm-msg-2',
      channelId: 'dm-1',
      guildId: null,
      content: 'second message while stale',
      author: { id: 'human-1', username: 'owner', bot: false },
      channel: { type: 1, name: 'DM', isThread: () => false, sendTyping: async () => {} },
      mentions: { everyone: false, users: new Map(), roles: new Map() },
      attachments: new Map(),
      createdAt: new Date(fakeNow),
      react: async () => {},
    });
    assert.equal(sentToDiscord.length, 1, 'Cooldown must debounce repeated notices');

    // 3. Peer bot message while stale -> NEVER send stale notice to peer bot!
    await svc.handleInboundMessage({
      id: 'bot-msg-1',
      channelId: 'chan-1',
      guildId: 'g-1',
      content: '<@bot-1> peer status',
      author: { id: 'peer-bot', username: 'ClaudeBlue', bot: true },
      channel: { type: 0, name: 'chan-1', isThread: () => false, sendTyping: async () => {} },
      mentions: { everyone: false, users: new Map([['bot-1', true]]), roles: new Map() },
      attachments: new Map(),
      createdAt: new Date(fakeNow),
      react: async () => {},
    });
    assert.equal(sentToDiscord.length, 1, 'Must never send stale notice to a peer bot');

    // 4. Refresh LS credentials via bind-hook -> drain delivers all 3 queued messages & backfills lsPid!
    recordHookSessionBind(
      paths,
      { conversationId: convMain },
      { ANTIGRAVITY_LS_ADDRESS: 'localhost:5826', ANTIGRAVITY_CSRF_TOKEN: 'csrf-new' },
      path.join(dir, 'no-proc'),
    );
    await svc.drainPendingQueue();
    assert.equal(deliveredToAgy.length, 3);
    assert.equal(deliveredToAgy[0].lsAddress, 'localhost:5826');
    assert.equal(readLsCredentials(paths).lsPid, 32536);

    // 5. Real reply to dm-msg-1 succeeds (not suppressed by receipt dedup!)
    const realReply = await svc.sendReply({ chatId: 'dm-1', replyTo: 'dm-msg-1', text: 'Real answer!' });
    assert.equal(realReply.duplicateSuppressed, false);

    await svc.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('network-env & gateway: Windows kernel event bridge replaces polling and hot-reconnects on proxy/network/power OS events', async () => {
  // Event parser checks
  const evReady = parseWindowsBridgeEventLine(
    '{"type":"ready","regWatch":true,"proxy":{"enabled":true,"rawProxyServer":"proxyca.huawei.com:8080","autoConfigUrl":""}}',
  );
  assert.equal(evReady.type, 'ready');
  assert.equal(evReady.regWatch, true);
  assert.equal(evReady.proxy.proxyUrl, 'http://proxyca.huawei.com:8080');
  assert.equal(evReady.proxy.source, 'windows_system_proxy');
  assert.equal(parseWindowsBridgeEventLine('not json'), null);

  // Non-Windows platforms must NEVER spawn the Windows OS event bridge
  assert.equal(createWindowsNetworkEventWatcher({ deps: { platform: 'linux' } }), null);

  const { dir, paths } = makeTempState();
  try {
    saveEnvKey(paths.envFile, 'DISCORD_BOT_TOKEN', 'fake-token');
    saveEnvKey(paths.envFile, 'DISCORD_PROXY_MODE', 'system');

    let fakeNow = 1_700_000_000_000;
    let resolveProxyCalls = 0;
    const configuredProxies = [];
    let watcherHandlers = null;
    let watcherActive = false;
    let watcherStopped = false;

    class EventBridgeClient {
      constructor() {
        this.handlers = {};
        this.user = { id: 'bot-ev', tag: 'Agy01#7462' };
      }
      on(ev, fn) {
        this.handlers[ev] = fn;
      }
      async login() {
        if (this.handlers.ready) this.handlers.ready(this);
        return 'ok';
      }
      async destroy() {}
    }

    const baseCfg = loadConfig({
      HOME: dir,
      DISCORD_STATE_DIR: paths.stateDir,
      AGY_DISCORD_WIN_EVENT_BRIDGE: '1',
    });
    const cfg = {
      ...baseCfg,
      proxyMode: 'system',
    };
    cfg.reload = () => cfg;

    const svc = createDiscordService({
      initialConfig: cfg,
      logger: () => {},
      deps: {
        ownerAgy: null,
        now: () => fakeNow,
        resolveEffectiveProxy: async () => {
          resolveProxyCalls += 1;
          return {
            mode: 'system',
            proxyUrl: 'http://proxyca.huawei.com:8080',
            source: 'windows_system_proxy',
            dynamic: true,
            error: null,
          };
        },
        createWindowsNetworkEventWatcher: (opts) => {
          watcherHandlers = opts;
          return {
            start() {
              watcherActive = true;
              opts.onStatusChange({ active: true, regWatch: true, error: null });
            },
            stop() {
              watcherActive = false;
              watcherStopped = true;
            },
            isActive() {
              return watcherActive;
            },
          };
        },
        configureNetwork: (_cfg, _log, opts) => {
          configuredProxies.push(opts.effectiveProxyUrl);
          return { close: async () => {} };
        },
        discord: {
          Client: EventBridgeClient,
          Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
          GatewayIntentBits: { DirectMessages: 1, Guilds: 2, GuildMessages: 4, MessageContent: 8 },
          Partials: { Channel: 1 },
        },
        resolveSessionRoute: () => ({
          ready: true,
          bindingMode: 'pinned_session',
          conversationId: '29266ea8-74f3-4657-91a6-a9ebad03a612',
        }),
      },
    });

    await svc.start();
    assert.equal(resolveProxyCalls, 1, 'Only initial startup should query proxy once');
    assert.equal(svc.getStatus().network.watchMode, 'win32_kernel_events');
    assert.equal(svc.getStatus().network.eventBridgeActive, true);

    // Watchdog tick while event bridge is active must NOT poll resolveEffectiveProxy/reg.exe!
    fakeNow += 5000;
    const tickRes = await svc.checkNetworkAndHealth();
    assert.equal(tickRes.action, 'noop');
    assert.equal(resolveProxyCalls, 1, 'Zero reg.exe polling while Windows kernel event bridge is active');

    // OS RegNotifyChangeKeyValue event: VPN off -> direct
    const proxyRes = await svc.handleWindowsOsEvent({
      type: 'proxy_changed',
      proxy: { enabled: false, proxyUrl: '', source: 'windows_system_direct' },
    });
    assert.equal(proxyRes.action, 'reconnected');
    assert.equal(proxyRes.reason, 'win_event_proxy_changed');
    assert.deepEqual(configuredProxies, ['http://proxyca.huawei.com:8080', '']);
    assert.equal(resolveProxyCalls, 1, 'OS event carries fresh proxy directly without extra reg.exe spawn');

    // OS PowerModeChanged(Resume) event -> immediate hot-reconnect
    const powerRes = await svc.handleWindowsOsEvent({
      type: 'power_resume',
      proxy: { enabled: true, proxyUrl: 'http://proxyca.huawei.com:8080', source: 'windows_system_proxy' },
    });
    assert.equal(powerRes.action, 'reconnected');
    assert.equal(powerRes.reason, 'win_event_power_resume');
    assert.deepEqual(configuredProxies, [
      'http://proxyca.huawei.com:8080',
      '',
      'http://proxyca.huawei.com:8080',
    ]);
    assert.equal(svc.getStatus().network.lastOsEvent.type, 'power_resume');

    assert.ok(watcherHandlers);
    await svc.shutdown();
    assert.equal(watcherStopped, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('network-env (win32 live): real Windows OS event bridge starts, reports ready with regWatch, and stops cleanly', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only live kernel event bridge test');
    return;
  }
  const readyEvent = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      watcher.stop();
      reject(new Error('Windows OS event bridge did not emit ready within 8s'));
    }, 8000);
    const watcher = createWindowsNetworkEventWatcher({
      maxRunMs: 6000,
      onEvent: (ev) => {
        if (ev.type === 'ready') {
          clearTimeout(timer);
          watcher.stop();
          resolve(ev);
        }
      },
    });
    assert.ok(watcher, 'Expected watcher instance on win32');
    watcher.start();
  });
  assert.equal(readyEvent.type, 'ready');
  assert.equal(readyEvent.regWatch, true);
  assert.equal(typeof readyEvent.proxy.proxyUrl, 'string');
});
