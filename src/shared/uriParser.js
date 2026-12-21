'use strict';

const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_SS_METHODS = new Set([
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  '2022-blake3-chacha20-poly1305',
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
  'xchacha20-ietf-poly1305',
  'none',
  'plain',
  'aes-128-cfb',
  'aes-256-cfb',
  'rc4-md5',
  'chacha20-ietf',
]);

function decodeBase64Safe(str) {
  if (!str) return '';
  let normalized = str.trim().replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) normalized += '=';
  try {
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function isValidHostAndPort(server, port) {
  if (!server || typeof server !== 'string') return false;
  const s = server.trim();
  if (!s || s === '0.0.0.0' || s === '127.0.0.1' || s === 'localhost' || s.startsWith('1.0.2.')) return false;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (port === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(s)) return false;
  return true;
}

function unescapeHtmlEntities(line) {
  return line
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();
}

function makeTag(prefix, server, port, indexHint = '') {
  const hash = crypto
    .createHash('sha1')
    .update(`${prefix}:${server}:${port}:${indexHint}`)
    .digest('hex')
    .slice(0, 8);
  return `${prefix}-${hash}`;
}

function buildTransport(params) {
  const type = (params.get('type') || params.get('net') || 'tcp').toLowerCase();
  if (type === 'ws') {
    const t = { type: 'ws', path: params.get('path') || '/' };
    const host = params.get('host');
    if (host) t.headers = { Host: host };
    return t;
  }
  if (type === 'grpc') {
    return {
      type: 'grpc',
      service_name: params.get('serviceName') || params.get('path') || 'grpc',
    };
  }
  if (type === 'http' || type === 'h2') {
    const t = { type: 'http', path: params.get('path') || '/' };
    const host = params.get('host');
    if (host) t.host = host.split(',').map((h) => h.trim()).filter(Boolean);
    return t;
  }
  if (type === 'httpupgrade') {
    const t = { type: 'httpupgrade', path: params.get('path') || '/' };
    const host = params.get('host');
    if (host) t.host = host;
    return t;
  }
  return null;
}

function buildTls(params, fallbackServerName, defaultEnabled = false) {
  const security = (params.get('security') || '').toLowerCase();
  const sni = params.get('sni') || params.get('peer') || '';
  const insecure = params.get('allowInsecure') === '1' || params.get('insecure') === '1' || params.get('insecure') === 'true';
  const alpnRaw = params.get('alpn');
  const fp = params.get('fp') || 'chrome';

  if (security === 'reality') {
    const pbk = params.get('pbk') || '';
    if (!pbk) return { invalid: true };
    const tls = {
      enabled: true,
      server_name: sni || fallbackServerName || 'www.cloudflare.com',
      utls: { enabled: true, fingerprint: fp || 'chrome' },
      reality: {
        enabled: true,
        public_key: pbk,
      },
    };
    const sid = params.get('sid');
    if (sid) tls.reality.short_id = sid;
    return tls;
  }

  if (security === 'tls' || defaultEnabled) {
    const tls = {
      enabled: true,
      insecure,
    };
    if (sni || fallbackServerName) tls.server_name = sni || fallbackServerName;
    if (alpnRaw) {
      tls.alpn = alpnRaw.split(',').map((a) => a.trim()).filter(Boolean);
    }
    if (fp) {
      tls.utls = { enabled: true, fingerprint: fp };
    }
    return tls;
  }

  return null;
}

function parseVless(rawUri) {
  const url = new URL(rawUri);
  const uuid = decodeURIComponent(url.username || '');
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  if (!UUID_RE.test(uuid) || !isValidHostAndPort(server, port)) return null;

  const params = url.searchParams;
  const tls = buildTls(params, server, false);
  if (tls && tls.invalid) return null;

  const outbound = {
    type: 'vless',
    tag: makeTag('vless', server, port, uuid),
    server,
    server_port: port,
    uuid,
  };
  const flow = params.get('flow');
  if (flow && tls && tls.enabled) outbound.flow = flow;
  if (tls) outbound.tls = tls;

  const transport = buildTransport(params);
  if (transport) outbound.transport = transport;
  return outbound;
}

function parseVmess(rawUri) {
  const b64 = rawUri.slice('vmess://'.length).split('#')[0];
  const decoded = decodeBase64Safe(b64);
  if (!decoded) return null;
  let cfg;
  try {
    cfg = JSON.parse(decoded);
  } catch {
    return null;
  }
  const server = String(cfg.add || '').trim();
  const port = Number(cfg.port);
  const uuid = String(cfg.id || '').trim();
  if (!UUID_RE.test(uuid) || !isValidHostAndPort(server, port)) return null;

  const outbound = {
    type: 'vmess',
    tag: makeTag('vmess', server, port, uuid),
    server,
    server_port: port,
    uuid,
    security: cfg.scy || 'auto',
    alter_id: Number(cfg.aid || 0) || 0,
  };

  if (String(cfg.tls || '').toLowerCase() === 'tls') {
    outbound.tls = {
      enabled: true,
      server_name: cfg.sni || cfg.host || server,
      insecure: cfg.skip_cert_verify === true || cfg.insecure === true,
      utls: { enabled: true, fingerprint: cfg.fp || 'chrome' },
    };
    if (cfg.alpn) {
      outbound.tls.alpn = String(cfg.alpn).split(',').map((a) => a.trim()).filter(Boolean);
    }
  }

  const net = String(cfg.net || 'tcp').toLowerCase();
  if (net === 'ws') {
    outbound.transport = {
      type: 'ws',
      path: cfg.path || '/',
    };
    if (cfg.host) outbound.transport.headers = { Host: cfg.host };
  } else if (net === 'grpc') {
    outbound.transport = {
      type: 'grpc',
      service_name: cfg.path || 'grpc',
    };
  } else if (net === 'h2' || net === 'http') {
    outbound.transport = {
      type: 'http',
      path: cfg.path || '/',
    };
    if (cfg.host) outbound.transport.host = String(cfg.host).split(',').map((h) => h.trim()).filter(Boolean);
  }

  return outbound;
}

function parseTrojan(rawUri) {
  const url = new URL(rawUri);
  const password = decodeURIComponent(url.username || '');
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  if (!password || !isValidHostAndPort(server, port)) return null;

  const params = url.searchParams;
  const tls = buildTls(params, server, true);
  if (tls && tls.invalid) return null;

  const outbound = {
    type: 'trojan',
    tag: makeTag('trojan', server, port, password),
    server,
    server_port: port,
    password,
    tls,
  };
  const transport = buildTransport(params);
  if (transport) outbound.transport = transport;
  return outbound;
}

function parseShadowsocks(rawUri) {
  // Handle scrapers that accidentally tagged vless:// links as ss://
  const body = rawUri.slice('ss://'.length).split('#')[0];
  const atIdx = body.indexOf('@');
  if (atIdx !== -1) {
    const userPart = body.slice(0, atIdx);
    const rest = body.slice(atIdx + 1);
    if (UUID_RE.test(userPart) && (rest.includes('security=') || rest.includes('pbk=') || rest.includes('encryption='))) {
      return parseVless(`vless://${body}`);
    }
  }

  let method = '';
  let password = '';
  let server = '';
  let port = 0;

  if (atIdx === -1) {
    // Legacy SIP002 full base64: ss://base64(method:password@host:port)
    const decoded = decodeBase64Safe(body.split('?')[0]);
    const match = decoded.match(/^([^:]+):(.+)@([^@:]+):(\d+)$/);
    if (!match) return null;
    [, method, password, server] = match;
    port = Number(match[4]);
  } else {
    const rawCreds = decodeURIComponent(body.slice(0, atIdx));
    const hostPortPart = body.slice(atIdx + 1).split('?')[0];
    const lastColon = hostPortPart.lastIndexOf(':');
    if (lastColon === -1) return null;
    server = hostPortPart.slice(0, lastColon).replace(/^\[|\]$/g, '');
    port = Number(hostPortPart.slice(lastColon + 1));

    if (rawCreds.includes(':')) {
      const idx = rawCreds.indexOf(':');
      method = rawCreds.slice(0, idx);
      password = rawCreds.slice(idx + 1);
    } else {
      const decodedCreds = decodeBase64Safe(rawCreds);
      const idx = decodedCreds.indexOf(':');
      if (idx === -1) return null;
      method = decodedCreds.slice(0, idx);
      password = decodedCreds.slice(idx + 1);
    }
  }

  method = method.trim().toLowerCase();
  if (!VALID_SS_METHODS.has(method) || !password || !isValidHostAndPort(server, port)) {
    return null;
  }

  return {
    type: 'shadowsocks',
    tag: makeTag('ss', server, port, `${method}:${password}`),
    server,
    server_port: port,
    method,
    password,
  };
}

function parseHysteria2(rawUri) {
  const normalized = rawUri.replace(/^hy2:\/\//i, 'hysteria2://');
  const url = new URL(normalized);
  const password = decodeURIComponent(url.username || '');
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  if (!password || !isValidHostAndPort(server, port)) return null;

  const params = url.searchParams;
  const sni = params.get('sni') || params.get('peer') || server;
  const insecure = params.get('insecure') === '1' || params.get('allowInsecure') === '1';

  const outbound = {
    type: 'hysteria2',
    tag: makeTag('hy2', server, port, password),
    server,
    server_port: port,
    password,
    tls: {
      enabled: true,
      server_name: sni,
      insecure,
    },
  };
  const obfs = params.get('obfs');
  const obfsPassword = params.get('obfs-password');
  if (obfs === 'salamander' && obfsPassword) {
    outbound.obfs = { type: 'salamander', password: obfsPassword };
  }
  return outbound;
}

function parseTuic(rawUri) {
  const url = new URL(rawUri);
  const uuid = decodeURIComponent(url.username || '');
  const password = decodeURIComponent(url.password || '');
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 443);
  if (!UUID_RE.test(uuid) || !isValidHostAndPort(server, port)) return null;

  const params = url.searchParams;
  return {
    type: 'tuic',
    tag: makeTag('tuic', server, port, uuid),
    server,
    server_port: port,
    uuid,
    password,
    congestion_control: params.get('congestion_control') || 'bbr',
    tls: {
      enabled: true,
      server_name: params.get('sni') || server,
      insecure: params.get('allow_insecure') === '1' || params.get('insecure') === '1',
      alpn: (params.get('alpn') || 'h3').split(',').map((a) => a.trim()).filter(Boolean),
    },
  };
}

function parseProxyUri(rawLine) {
  if (!rawLine || typeof rawLine !== 'string') return null;
  const line = unescapeHtmlEntities(rawLine);
  if (!line || line.startsWith('#')) return null;

  let remark = '';
  const hashIdx = line.indexOf('#');
  if (hashIdx !== -1) {
    try {
      remark = decodeURIComponent(line.slice(hashIdx + 1).replace(/\+/g, ' '));
    } catch {
      remark = line.slice(hashIdx + 1);
    }
  }

  try {
    let outbound = null;
    if (/^vless:\/\//i.test(line)) outbound = parseVless(line);
    else if (/^vmess:\/\//i.test(line)) outbound = parseVmess(line);
    else if (/^trojan:\/\//i.test(line)) outbound = parseTrojan(line);
    else if (/^ss:\/\//i.test(line)) outbound = parseShadowsocks(line);
    else if (/^(?:hy2|hysteria2):\/\//i.test(line)) outbound = parseHysteria2(line);
    else if (/^tuic:\/\//i.test(line)) outbound = parseTuic(line);

    if (!outbound) return null;
    return { outbound, remark: remark.trim() };
  } catch {
    return null;
  }
}

function parseSubscriptionText(text) {
  if (!text || typeof text !== 'string') return [];
  let content = text.trim();
  // Support base64-encoded subscription payloads
  if (!content.includes('://') && /^[A-Za-z0-9+/=_\r\n-]+$/.test(content)) {
    const decoded = decodeBase64Safe(content.replace(/\s+/g, ''));
    if (decoded.includes('://')) content = decoded;
  }
  const results = [];
  const seenTags = new Set();
  for (const rawLine of content.split(/\r?\n/)) {
    const parsed = parseProxyUri(rawLine);
    if (parsed && !seenTags.has(parsed.outbound.tag)) {
      seenTags.add(parsed.outbound.tag);
      results.push(parsed);
    }
  }
  return results;
}

module.exports = {
  parseProxyUri,
  parseSubscriptionText,
  isValidHostAndPort,
  decodeBase64Safe,
};
