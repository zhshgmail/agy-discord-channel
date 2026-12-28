'use strict';

const { execFile, spawn } = require('node:child_process');
const readline = require('node:readline');

const WIN_INET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

function normalizeProxyUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function parseWindowsProxyServer(rawServer) {
  const raw = String(rawServer || '').trim();
  if (!raw) return '';

  // Format 1: single proxy host:port or url (e.g. "proxyca.huawei.com:8080")
  if (!raw.includes('=')) {
    return normalizeProxyUrl(raw);
  }

  // Format 2: per-protocol map (e.g. "http=10.0.0.1:8080;https=10.0.0.2:8443;ftp=...")
  const byProto = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const proto = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (proto && val) byProto[proto] = val;
  }

  const chosen = byProto.https || byProto.http || byProto.socks || '';
  if (!chosen) return '';
  if (byProto.https || byProto.http) {
    return normalizeProxyUrl(chosen);
  }
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(chosen) ? chosen : `socks5://${chosen}`;
}

function parseWindowsRegQueryOutput(stdout) {
  let proxyEnable = 0;
  let rawProxyServer = '';
  let autoConfigUrl = '';

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^(\S+)\s+REG_[A-Z0-9_]+\s+(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'proxyenable') {
      proxyEnable = val.toLowerCase().startsWith('0x')
        ? Number.parseInt(val, 16)
        : Number.parseInt(val, 10);
      if (!Number.isFinite(proxyEnable)) proxyEnable = 0;
    } else if (key === 'proxyserver') {
      rawProxyServer = val;
    } else if (key === 'autoconfigurl') {
      autoConfigUrl = val;
    }
  }

  const enabled = proxyEnable === 1;
  const proxyUrl = enabled ? parseWindowsProxyServer(rawProxyServer) : '';
  return {
    supported: true,
    enabled,
    proxyUrl,
    rawProxyServer,
    autoConfigUrl,
  };
}

function readWindowsSystemProxy(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') {
    return Promise.resolve({
      supported: false,
      enabled: false,
      proxyUrl: '',
      rawProxyServer: '',
      autoConfigUrl: '',
    });
  }

  const execFileImpl = deps.execFile || execFile;
  return new Promise((resolve) => {
    execFileImpl(
      'reg.exe',
      ['query', WIN_INET_SETTINGS_KEY],
      { encoding: 'utf8', timeout: 2000, windowsHide: true, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err) {
          return resolve({
            supported: true,
            enabled: false,
            proxyUrl: null,
            rawProxyServer: '',
            autoConfigUrl: '',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return resolve(parseWindowsRegQueryOutput(stdout));
      },
    );
  });
}

async function resolveEffectiveProxy(config, deps = {}) {
  const platform = deps.platform || process.platform;
  const mode = config?.proxyMode || (platform === 'win32' && !config?.proxyUrl ? 'system' : 'static');

  if (mode === 'direct') {
    return {
      mode: 'direct',
      proxyUrl: '',
      source: 'direct',
      dynamic: false,
      error: null,
    };
  }

  if (mode === 'system' && platform === 'win32') {
    const sys = await (deps.readWindowsSystemProxy || readWindowsSystemProxy)(deps);
    if (sys.error || sys.proxyUrl === null) {
      return {
        mode: 'system',
        proxyUrl: null,
        source: 'windows_system_error',
        dynamic: true,
        error: sys.error || 'failed to query Windows Internet Settings',
      };
    }
    return {
      mode: 'system',
      proxyUrl: sys.proxyUrl || '',
      source: sys.proxyUrl ? 'windows_system_proxy' : 'windows_system_direct',
      dynamic: true,
      rawProxyServer: sys.rawProxyServer || '',
      autoConfigUrl: sys.autoConfigUrl || '',
      error: null,
    };
  }

  const staticUrl = String(config?.proxyUrl || '').trim();
  return {
    mode: 'static',
    proxyUrl: staticUrl,
    source: staticUrl ? 'static_env' : 'direct',
    dynamic: false,
    error: null,
  };
}

function normalizeWindowsBridgeProxy(rawProxy) {
  if (!rawProxy || typeof rawProxy !== 'object') {
    return {
      supported: true,
      enabled: false,
      proxyUrl: '',
      rawProxyServer: '',
      autoConfigUrl: '',
      source: 'windows_system_direct',
    };
  }
  const enabled = Boolean(rawProxy.enabled);
  const rawProxyServer = String(rawProxy.rawProxyServer || '').trim();
  const autoConfigUrl = String(rawProxy.autoConfigUrl || '').trim();
  const proxyUrl = enabled ? parseWindowsProxyServer(rawProxyServer) : '';
  return {
    supported: true,
    enabled,
    proxyUrl,
    rawProxyServer,
    autoConfigUrl,
    source: proxyUrl ? 'windows_system_proxy' : 'windows_system_direct',
  };
}

function parseWindowsBridgeEventLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const type = String(parsed?.type || '').trim();
  if (!['ready', 'proxy_changed', 'network_changed', 'power_resume'].includes(type)) {
    return null;
  }
  return {
    type,
    regWatch: parsed.regWatch === undefined ? true : Boolean(parsed.regWatch),
    proxy: normalizeWindowsBridgeProxy(parsed.proxy),
    ts: Date.now(),
  };
}

function buildWindowsEventBridgeScript(parentPid, options = {}) {
  const safeParentPid = Number.isInteger(Number(parentPid)) && Number(parentPid) > 0 ? Number(parentPid) : 0;
  const regDebounceMs = Math.max(50, Math.min(Number(options.regDebounceMs) || 150, 5000));
  const netDebounceMs = Math.max(100, Math.min(Number(options.netDebounceMs) || 1200, 10000));
  const powerDebounceMs = Math.max(100, Math.min(Number(options.powerDebounceMs) || 1500, 10000));
  const maxRunMs = Number.isInteger(Number(options.maxRunMs)) && Number(options.maxRunMs) > 0 ? Number(options.maxRunMs) : -1;

  return [
    "$ErrorActionPreference = 'Stop'",
    "$code = @'",
    'using System;',
    'using System.Diagnostics;',
    'using System.Net.NetworkInformation;',
    'using System.Runtime.InteropServices;',
    'using System.Threading;',
    'using Microsoft.Win32;',
    '',
    'public static class AgyWinNetBridge {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]',
    '  static extern int RegOpenKeyEx(IntPtr hKey, string subKey, int ulOptions, int samDesired, out IntPtr hkResult);',
    '  [DllImport("advapi32.dll")]',
    '  static extern int RegNotifyChangeKeyValue(IntPtr hKey, bool bWatchSubtree, int dwNotifyFilter, IntPtr hEvent, bool fAsynchronous);',
    '  [DllImport("advapi32.dll")]',
    '  static extern int RegCloseKey(IntPtr hKey);',
    '',
    '  static readonly IntPtr HKEY_CURRENT_USER = new IntPtr(unchecked((int)0x80000001));',
    '  const int KEY_NOTIFY = 0x0010;',
    '  const int REG_NOTIFY_CHANGE_LAST_SET = 0x00000004;',
    '  const string INET_SUBKEY = @"Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";',
    '',
    '  static string EscapeJson(string s) {',
    '    if (string.IsNullOrEmpty(s)) return "";',
    '    return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", "\\\\r").Replace("\\n", "\\\\n").Replace("\\t", "\\\\t");',
    '  }',
    '',
    '  static string ReadProxyJson() {',
    '    try {',
    '      using (var k = Registry.CurrentUser.OpenSubKey(INET_SUBKEY, false)) {',
    '        if (k == null) return "{\\"enabled\\":false,\\"rawProxyServer\\":\\"\\",\\"autoConfigUrl\\":\\"\\"}";',
    '        object en = k.GetValue("ProxyEnable", 0);',
    '        int enabledInt = 0;',
    '        if (en is int) enabledInt = (int)en;',
    '        else if (en != null) int.TryParse(en.ToString(), out enabledInt);',
    '        string server = k.GetValue("ProxyServer", "") as string ?? "";',
    '        string pac = k.GetValue("AutoConfigURL", "") as string ?? "";',
    '        return "{\\"enabled\\":" + (enabledInt == 1 ? "true" : "false") + ",\\"rawProxyServer\\":\\"" + EscapeJson(server) + "\\",\\"autoConfigUrl\\":\\"" + EscapeJson(pac) + "\\"}";',
    '      }',
    '    } catch {',
    '      return "{\\"enabled\\":false,\\"rawProxyServer\\":\\"\\",\\"autoConfigUrl\\":\\"\\"}";',
    '    }',
    '  }',
    '',
    '  static void Emit(string type, bool? regWatch) {',
    '    string extra = regWatch.HasValue ? (",\\"regWatch\\":" + (regWatch.Value ? "true" : "false")) : "";',
    '    Console.WriteLine("{\\"type\\":\\"" + type + "\\"" + extra + ",\\"proxy\\":" + ReadProxyJson() + "}");',
    '    Console.Out.Flush();',
    '  }',
    '',
    '  public static void Run(int parentPid, int regDebounceMs, int netDebounceMs, int powerDebounceMs, int maxRunMs) {',
    '    IntPtr hKey = IntPtr.Zero;',
    '    int rc = RegOpenKeyEx(HKEY_CURRENT_USER, INET_SUBKEY, 0, KEY_NOTIFY, out hKey);',
    '    var stopEvent = new ManualResetEvent(false);',
    '    var regEvent = new AutoResetEvent(false);',
    '    var netEvent = new AutoResetEvent(false);',
    '    var pwrEvent = new AutoResetEvent(false);',
    '',
    '    NetworkAddressChangedEventHandler onAddr = (s, e) => netEvent.Set();',
    '    NetworkAvailabilityChangedEventHandler onAvail = (s, e) => netEvent.Set();',
    '    PowerModeChangedEventHandler onPwr = (s, e) => { if (e.Mode == PowerModes.Resume) pwrEvent.Set(); };',
    '',
    '    NetworkChange.NetworkAddressChanged += onAddr;',
    '    NetworkChange.NetworkAvailabilityChanged += onAvail;',
    '    SystemEvents.PowerModeChanged += onPwr;',
    '',
    '    Process parent = null;',
    '    if (parentPid > 0) {',
    '      try {',
    '        parent = Process.GetProcessById(parentPid);',
    '        parent.EnableRaisingEvents = true;',
    '        parent.Exited += (s, e) => stopEvent.Set();',
    '        if (parent.HasExited) stopEvent.Set();',
    '      } catch { stopEvent.Set(); }',
    '    }',
    '',
    '    var stdinThread = new Thread(() => {',
    '      try { while (Console.In.ReadLine() != null) {} } catch {}',
    '      stopEvent.Set();',
    '    });',
    '    stdinThread.IsBackground = true;',
    '    stdinThread.Start();',
    '',
    '    bool regWatchOk = false;',
    '    if (rc == 0 && hKey != IntPtr.Zero) {',
    '      regWatchOk = RegNotifyChangeKeyValue(hKey, false, REG_NOTIFY_CHANGE_LAST_SET, regEvent.SafeWaitHandle.DangerousGetHandle(), true) == 0;',
    '    }',
    '',
    '    Emit("ready", regWatchOk);',
    '    var handles = new WaitHandle[] { stopEvent, regEvent, netEvent, pwrEvent };',
    '    var sw = Stopwatch.StartNew();',
    '',
    '    try {',
    '      while (!stopEvent.WaitOne(0)) {',
    '        int waitMs = Timeout.Infinite;',
    '        if (maxRunMs > 0) {',
    '          int remaining = maxRunMs - (int)sw.ElapsedMilliseconds;',
    '          if (remaining <= 0) break;',
    '          waitMs = remaining;',
    '        }',
    '        int idx = WaitHandle.WaitAny(handles, waitMs);',
    '        if (idx == 0 || idx == WaitHandle.WaitTimeout) break;',
    '        if (idx == 1) {',
    '          if (regWatchOk) {',
    '            RegNotifyChangeKeyValue(hKey, false, REG_NOTIFY_CHANGE_LAST_SET, regEvent.SafeWaitHandle.DangerousGetHandle(), true);',
    '          }',
    '          if (stopEvent.WaitOne(regDebounceMs)) break;',
    '          if (regEvent.WaitOne(0) && regWatchOk) {',
    '            RegNotifyChangeKeyValue(hKey, false, REG_NOTIFY_CHANGE_LAST_SET, regEvent.SafeWaitHandle.DangerousGetHandle(), true);',
    '          }',
    '          Emit("proxy_changed", null);',
    '        } else if (idx == 2) {',
    '          if (stopEvent.WaitOne(netDebounceMs)) break;',
    '          netEvent.Reset();',
    '          Emit("network_changed", null);',
    '        } else if (idx == 3) {',
    '          if (stopEvent.WaitOne(powerDebounceMs)) break;',
    '          pwrEvent.Reset();',
    '          Emit("power_resume", null);',
    '        }',
    '      }',
    '    } catch {} finally {',
    '      NetworkChange.NetworkAddressChanged -= onAddr;',
    '      NetworkChange.NetworkAvailabilityChanged -= onAvail;',
    '      SystemEvents.PowerModeChanged -= onPwr;',
    '      if (hKey != IntPtr.Zero) RegCloseKey(hKey);',
    '      if (parent != null) parent.Dispose();',
    '    }',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $code -Language CSharp',
    `[AgyWinNetBridge]::Run(${safeParentPid}, ${regDebounceMs}, ${netDebounceMs}, ${powerDebounceMs}, ${maxRunMs})`,
  ].join('\n');
}

function createWindowsNetworkEventWatcher(options = {}) {
  const deps = options.deps || {};
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return null;

  const spawnImpl = deps.spawn || spawn;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const onStatusChange =
    typeof options.onStatusChange === 'function' ? options.onStatusChange : () => {};

  let child = null;
  let rl = null;
  let active = false;
  let regWatch = false;
  let stopped = false;
  let restartAttempts = 0;
  let restartTimer = null;
  let lastError = null;
  let lastEvent = null;

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function scheduleRestart() {
    if (stopped || restartTimer) return;
    restartAttempts += 1;
    const delayMs = Math.min(60000, 5000 * 2 ** Math.min(restartAttempts - 1, 3));
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!stopped) launch();
    }, delayMs);
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function launch() {
    if (stopped || child) return;
    const script = buildWindowsEventBridgeScript(process.pid, options);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let stderrTail = '';
    try {
      child = spawnImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encoded,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      active = false;
      onStatusChange({ active: false, regWatch: false, error: lastError });
      logger('WARN', 'Failed to start Windows OS network event bridge; using fallback watchdog', {
        error: lastError,
      });
      scheduleRestart();
      return;
    }

    const thisChild = child;
    if (thisChild.stderr) {
      thisChild.stderr.on('data', (chunk) => {
        stderrTail = `${stderrTail}${String(chunk)}`.slice(-1000);
      });
    }
    if (thisChild.stdout) {
      rl = readline.createInterface({ input: thisChild.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (stopped || child !== thisChild) return;
        const ev = parseWindowsBridgeEventLine(line);
        if (!ev) return;
        lastEvent = { type: ev.type, at: new Date(ev.ts).toISOString() };
        if (ev.type === 'ready') {
          active = true;
          regWatch = ev.regWatch;
          restartAttempts = 0;
          lastError = null;
          onStatusChange({ active: true, regWatch, error: null });
          logger('INFO', 'Windows OS network/proxy/power event bridge active', {
            regWatch,
            proxyUrl: ev.proxy.proxyUrl || '(direct)',
          });
        }
        try {
          onEvent(ev);
        } catch (err) {
          logger('WARN', 'Windows OS event handler error', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }

    thisChild.on('error', (err) => {
      if (child !== thisChild) return;
      lastError = err instanceof Error ? err.message : String(err);
      active = false;
      regWatch = false;
      onStatusChange({ active: false, regWatch: false, error: lastError });
      logger('WARN', 'Windows OS event bridge process error', { error: lastError });
    });

    thisChild.on('exit', (code, signal) => {
      if (child !== thisChild) return;
      child = null;
      if (rl) {
        try {
          rl.close();
        } catch {}
        rl = null;
      }
      const wasActive = active;
      active = false;
      regWatch = false;
      if (!stopped) {
        lastError = stderrTail.trim() || `exited (code=${code}, signal=${signal})`;
        onStatusChange({ active: false, regWatch: false, error: lastError });
        logger('WARN', 'Windows OS event bridge exited; falling back and scheduling restart', {
          wasActive,
          code,
          signal,
          error: lastError.slice(0, 240),
        });
        scheduleRestart();
      }
    });
  }

  return {
    start() {
      stopped = false;
      clearRestartTimer();
      launch();
    },
    stop() {
      stopped = true;
      active = false;
      regWatch = false;
      clearRestartTimer();
      if (rl) {
        try {
          rl.close();
        } catch {}
        rl = null;
      }
      const current = child;
      child = null;
      if (current) {
        try {
          if (current.stdin && !current.stdin.destroyed) {
            current.stdin.end();
          }
        } catch {}
        const killTimer = setTimeout(() => {
          try {
            current.kill();
          } catch {}
        }, 400);
        if (typeof killTimer.unref === 'function') killTimer.unref();
        try {
          current.once('exit', () => clearTimeout(killTimer));
        } catch {}
      }
    },
    isActive() {
      return active;
    },
    getState() {
      return {
        active,
        regWatch,
        lastError,
        lastEvent,
      };
    },
  };
}

module.exports = {
  WIN_INET_SETTINGS_KEY,
  buildWindowsEventBridgeScript,
  createWindowsNetworkEventWatcher,
  normalizeProxyUrl,
  normalizeWindowsBridgeProxy,
  parseWindowsBridgeEventLine,
  parseWindowsProxyServer,
  parseWindowsRegQueryOutput,
  readWindowsSystemProxy,
  resolveEffectiveProxy,
};
