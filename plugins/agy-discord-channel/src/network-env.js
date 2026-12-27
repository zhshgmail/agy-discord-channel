'use strict';

const { execFile } = require('node:child_process');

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

module.exports = {
  WIN_INET_SETTINGS_KEY,
  normalizeProxyUrl,
  parseWindowsProxyServer,
  parseWindowsRegQueryOutput,
  readWindowsSystemProxy,
  resolveEffectiveProxy,
};
