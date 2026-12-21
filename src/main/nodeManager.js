'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { COUNTRIES, TOP_COUNTRY_CODES, normalizeCountryCode, getCountryName } = require('../shared/countries');
const { parseSubscriptionText, isValidHostAndPort } = require('../shared/uriParser');

const AU1RXX_BASE = 'https://raw.githubusercontent.com/Au1rxx/free-vpn-subscriptions/main/output';
const SOLISPIRIT_BASE = 'https://raw.githubusercontent.com/SoliSpirit/v2ray-configs/main/Countries';
const VPNGATE_URL = 'https://www.vpngate.net/api/iphone/';

// Supplemental SoliSpirit country filenames for regions often missing from Au1rxx (especially Ukraine)
const SOLISPIRIT_FALLBACK_FILES = {
  UA: 'Ukraine.txt',
  BY: 'Belarus.txt',
  AR: 'Argentina.txt',
  EG: 'Egypt.txt',
  GE: 'Georgia.txt',
  AM: 'Armenia.txt',
  AZ: 'Azerbaijan.txt',
  UZ: 'Uzbekistan.txt',
  CL: 'Chile.txt',
  CO: 'Colombia.txt',
  PE: 'Peru.txt',
  MX: 'Mexico.txt',
  MA: 'Morocco.txt',
  PK: 'Pakistan.txt',
  BD: 'Bangladesh.txt',
  DZ: 'Algeria.txt',
  CN: 'China.txt',
  RU: 'Russia.txt',
  US: 'United_States.txt',
  GB: 'United_Kingdom.txt',
  DE: 'Germany.txt',
};

function getAppDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dir = path.join(base, 'OmniGateVPN');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function fetchText(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'OmniGateVPN/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseVpnGateCsv(csvText) {
  const servers = [];
  if (!csvText) return servers;
  const lines = csvText.split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.startsWith('*') || line.startsWith('#')) continue;
    const parts = line.split(',');
    if (parts.length < 15) continue;
    const [
      hostName,
      ip,
      score,
      ping,
      speed,
      countryLong,
      countryShort,
      numSessions,
      uptime,
      totalUsers,
      totalTraffic,
      logType,
      operator,
      _message,
      ovpnB64,
    ] = parts;

    if (!ip || !ovpnB64) continue;
    const code = normalizeCountryCode(countryShort) || normalizeCountryCode(countryLong);
    if (!code) continue;

    let ovpnConfig = '';
    try {
      ovpnConfig = Buffer.from(ovpnB64.trim(), 'base64').toString('utf8');
    } catch {
      continue;
    }
    if (!ovpnConfig.includes('remote ')) continue;

    // Extract remote host/port from ovpnConfig for fast TCP probing if proto is tcp
    const remoteMatch = ovpnConfig.match(/^\s*remote\s+([^\s]+)\s+(\d+)/m);
    const protoMatch = ovpnConfig.match(/^\s*proto\s+(tcp|udp)/im);
    const port = remoteMatch ? Number(remoteMatch[2]) : 1194;
    const proto = protoMatch ? protoMatch[1].toLowerCase() : 'udp';

    servers.push({
      id: `ovpn-${code}-${ip}-${port}`,
      engine: 'openvpn',
      protocol: `openvpn-${proto}`,
      countryCode: code,
      countryName: getCountryName(code),
      name: `${hostName || ip} (${operator ? operator.slice(0, 24) : 'VPNGate'})`,
      server: ip,
      server_port: port,
      ping: Number(ping) > 0 ? Number(ping) : 999,
      speedMbps: Math.round((Number(speed) || 0) / 1e6),
      sessions: Number(numSessions) || 0,
      score: Number(score) || 0,
      logType: logType || '2weeks',
      ovpnConfig,
      source: 'VPNGate',
    });
  }
  servers.sort((a, b) => b.score - a.score);
  return servers;
}

function tcpProbe(host, port, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok ? Date.now() - start : null);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));

    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

class NodeManager {
  constructor() {
    this.dataDir = getAppDataDir();
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.customFile = path.join(this.dataDir, 'custom-nodes.json');
    fs.mkdirSync(this.cacheDir, { recursive: true });

    this.manifest = null; // { generated_at, collections: { 'country/US': count, ... } }
    this.vpngateServers = [];
    this.countryNodesCache = new Map(); // code -> { fetchedAt, nodes }
    this.customNodes = this.loadCustomNodes();
  }

  loadCustomNodes() {
    try {
      if (fs.existsSync(this.customFile)) {
        return JSON.parse(fs.readFileSync(this.customFile, 'utf8'));
      }
    } catch {
      // ignore corrupt file
    }
    return [];
  }

  saveCustomNodes() {
    fs.writeFileSync(this.customFile, JSON.stringify(this.customNodes, null, 2), 'utf8');
  }

  readCache(name, maxAgeMs = 30 * 60 * 1000) {
    try {
      const p = path.join(this.cacheDir, name);
      if (!fs.existsSync(p)) return null;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (maxAgeMs > 0 && Date.now() - (raw.cachedAt || 0) > maxAgeMs) return null;
      return raw.data;
    } catch {
      return null;
    }
  }

  writeCache(name, data) {
    try {
      const p = path.join(this.cacheDir, name);
      fs.writeFileSync(p, JSON.stringify({ cachedAt: Date.now(), data }), 'utf8');
    } catch {
      // non-fatal
    }
  }

  async refreshCatalog(force = false) {
    const manifestPromise = (async () => {
      if (!force) {
        const cached = this.readCache('au1rxx-manifest.json');
        if (cached) return cached;
      }
      try {
        const text = await fetchText(`${AU1RXX_BASE}/manifest.json`, 10000);
        const parsed = JSON.parse(text);
        this.writeCache('au1rxx-manifest.json', parsed);
        return parsed;
      } catch {
        return this.readCache('au1rxx-manifest.json', 0) || { collections: {} };
      }
    })();

    const vpngatePromise = (async () => {
      if (!force) {
        const cached = this.readCache('vpngate-servers.json');
        if (cached) return cached;
      }
      try {
        const text = await fetchText(VPNGATE_URL, 15000);
        const parsed = parseVpnGateCsv(text);
        if (parsed.length > 0) this.writeCache('vpngate-servers.json', parsed);
        return parsed;
      } catch {
        return this.readCache('vpngate-servers.json', 0) || [];
      }
    })();

    if (force) {
      this.countryNodesCache.clear();
    }

    const [manifest, vpngate] = await Promise.all([manifestPromise, vpngatePromise]);
    this.manifest = manifest;
    this.vpngateServers = vpngate;
    return this.getCountrySummaryList();
  }

  getCountrySummaryList() {
    const counts = new Map();

    // 1. Au1rxx counts
    const collections = (this.manifest && this.manifest.collections) || {};
    for (const [key, count] of Object.entries(collections)) {
      if (!key.startsWith('country/')) continue;
      const code = normalizeCountryCode(key.slice('country/'.length));
      if (!code || !count) continue;
      const entry = counts.get(code) || { singbox: 0, openvpn: 0, custom: 0 };
      entry.singbox += Number(count) || 0;
      counts.set(code, entry);
    }

    // 2. VPNGate counts
    for (const srv of this.vpngateServers) {
      const entry = counts.get(srv.countryCode) || { singbox: 0, openvpn: 0, custom: 0 };
      entry.openvpn += 1;
      counts.set(srv.countryCode, entry);
    }

    // 3. Guarantee fallback countries (like UA) appear in the list even before lazy fetch
    for (const code of Object.keys(SOLISPIRIT_FALLBACK_FILES)) {
      if (!counts.has(code)) {
        counts.set(code, { singbox: 15, openvpn: 0, custom: 0, estimated: true });
      }
    }

    // 4. Custom nodes
    for (const node of this.customNodes) {
      const code = node.countryCode || 'CU';
      const entry = counts.get(code) || { singbox: 0, openvpn: 0, custom: 0 };
      entry.custom += 1;
      counts.set(code, entry);
    }

    const list = [];
    for (const [code, stats] of counts.entries()) {
      const total = stats.singbox + stats.openvpn + stats.custom;
      if (total <= 0) continue;
      list.push({
        code,
        name: getCountryName(code),
        totalNodes: total,
        singboxCount: stats.singbox,
        openvpnCount: stats.openvpn,
        customCount: stats.custom,
        isTop: TOP_COUNTRY_CODES.includes(code),
        topOrder: TOP_COUNTRY_CODES.indexOf(code),
        protocols: [
          ...(stats.singbox > 0 || stats.custom > 0 ? ['sing-box'] : []),
          ...(stats.openvpn > 0 ? ['OpenVPN'] : []),
        ],
      });
    }

    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
  }

  async getNodesForCountry(countryCode, { force = false, engineFilter = 'all' } = {}) {
    const code = (countryCode || 'US').toUpperCase();
    const cachedMem = this.countryNodesCache.get(code);
    let nodes = null;

    if (!force && cachedMem && Date.now() - cachedMem.fetchedAt < 15 * 60 * 1000) {
      nodes = cachedMem.nodes;
    }

    if (!nodes) {
      nodes = [];
      const seenTags = new Set();

      // Custom nodes for this country
      for (const cn of this.customNodes) {
        if ((cn.countryCode || 'CU') === code) {
          nodes.push(cn);
          seenTags.add(cn.id);
        }
      }

      // VPNGate OpenVPN nodes for this country
      for (const ov of this.vpngateServers) {
        if (ov.countryCode === code && !seenTags.has(ov.id)) {
          seenTags.add(ov.id);
          nodes.push(ov);
        }
      }

      // Au1rxx verified sing-box shard
      const auCount = this.manifest?.collections?.[`country/${code}`] || 0;
      if (auCount > 0) {
        const cacheKey = `au1rxx-${code}.json`;
        let sbData = force ? null : this.readCache(cacheKey);
        if (!sbData) {
          try {
            const raw = await fetchText(`${AU1RXX_BASE}/country/${code}/singbox-0001.json`, 12000);
            sbData = JSON.parse(raw);
            this.writeCache(cacheKey, sbData);
          } catch {
            sbData = this.readCache(cacheKey, 0);
          }
        }
        if (sbData && Array.isArray(sbData.outbounds)) {
          for (const out of sbData.outbounds) {
            if (!out || !out.type || ['direct', 'block', 'dns', 'selector', 'urltest'].includes(out.type)) {
              continue;
            }
            if (!isValidHostAndPort(out.server, Number(out.server_port))) continue;
            const id = `sb-${code}-${out.tag}`;
            if (seenTags.has(id)) continue;
            seenTags.add(id);
            nodes.push({
              id,
              engine: 'singbox',
              protocol: out.type,
              countryCode: code,
              countryName: getCountryName(code),
              name: `${out.type.toUpperCase()} • ${out.server}:${out.server_port}`,
              server: out.server,
              server_port: Number(out.server_port),
              outbound: out,
              source: 'Au1rxx Verified',
            });
          }
        }
      }

      // Supplemental SoliSpirit feed (especially for UA/RU or when Au1rxx has < 60 nodes)
      const soliFile = SOLISPIRIT_FALLBACK_FILES[code];
      if (soliFile && nodes.filter((n) => n.engine === 'singbox').length < 60) {
        const cacheKey = `soli-${code}.json`;
        let parsedSoli = force ? null : this.readCache(cacheKey);
        if (!parsedSoli) {
          try {
            const rawText = await fetchText(`${SOLISPIRIT_BASE}/${soliFile}`, 12000);
            parsedSoli = parseSubscriptionText(rawText);
            if (parsedSoli.length > 0) this.writeCache(cacheKey, parsedSoli);
          } catch {
            parsedSoli = this.readCache(cacheKey, 0) || [];
          }
        }
        for (const item of parsedSoli) {
          const out = item.outbound;
          const id = `soli-${code}-${out.tag}`;
          if (seenTags.has(id)) continue;
          seenTags.add(id);
          nodes.push({
            id,
            engine: 'singbox',
            protocol: out.type,
            countryCode: code,
            countryName: getCountryName(code),
            name: `${out.type.toUpperCase()} • ${out.server}:${out.server_port}`,
            server: out.server,
            server_port: Number(out.server_port),
            outbound: out,
            source: 'SoliSpirit',
          });
        }
      }

      this.countryNodesCache.set(code, { fetchedAt: Date.now(), nodes });
    }

    if (engineFilter === 'openvpn') return nodes.filter((n) => n.engine === 'openvpn');
    if (engineFilter === 'singbox') return nodes.filter((n) => n.engine === 'singbox');
    return nodes;
  }

  async probeBestNodes(nodes, { maxCandidates = 80, maxWorking = 12, timeoutMs = 1500 } = {}) {
    if (!nodes || nodes.length === 0) return [];

    // Deduplicate identical host:port endpoints first so we test diverse servers
    const uniqueCandidates = [];
    const seenEndpoints = new Set();
    for (const node of nodes) {
      const ep = `${node.engine}:${node.server}:${node.server_port}`;
      if (seenEndpoints.has(ep)) continue;
      seenEndpoints.add(ep);
      uniqueCandidates.push(node);
      if (uniqueCandidates.length >= maxCandidates) break;
    }

    const results = await Promise.all(
      uniqueCandidates.map(async (node) => {
        // UDP-only OpenVPN / Hysteria2 / TUIC cannot be reliably probed via TCP connect
        if (node.protocol === 'openvpn-udp' || node.protocol === 'hysteria2' || node.protocol === 'tuic') {
          return { ...node, latencyMs: node.ping && node.ping < 999 ? node.ping : 220, probed: false };
        }
        const latency = await tcpProbe(node.server, node.server_port, timeoutMs);
        return latency !== null ? { ...node, latencyMs: latency, probed: true } : null;
      })
    );

    const alive = results.filter(Boolean);
    alive.sort((a, b) => {
      const aCustom = a.source === 'Custom' ? 0 : 1;
      const bCustom = b.source === 'Custom' ? 0 : 1;
      if (aCustom !== bCustom) return aCustom - bCustom;
      if (a.probed !== b.probed) return a.probed ? -1 : 1;
      return (a.latencyMs || 999) - (b.latencyMs || 999);
    });
    return alive.slice(0, maxWorking);
  }

  async importCustomText(rawText, countryCode = 'CU') {
    const trimmed = (rawText || '').trim();
    if (!trimmed) throw new Error('Input is empty.');

    let textToParse = trimmed;
    if (/^https?:\/\//i.test(trimmed) && !trimmed.includes('\n')) {
      textToParse = await fetchText(trimmed, 15000);
    }

    // Check if it's an OpenVPN .ovpn profile
    if (textToParse.includes('remote ') && (textToParse.includes('dev tun') || textToParse.includes('<ca>'))) {
      const remoteMatch = textToParse.match(/^\s*remote\s+([^\s]+)\s+(\d+)/m);
      const server = remoteMatch ? remoteMatch[1] : 'custom-ovpn';
      const port = remoteMatch ? Number(remoteMatch[2]) : 1194;
      const code = normalizeCountryCode(countryCode) || 'CU';
      const node = {
        id: `custom-ovpn-${Date.now()}`,
        engine: 'openvpn',
        protocol: 'openvpn-custom',
        countryCode: code,
        countryName: getCountryName(code),
        name: `Custom OVPN • ${server}:${port}`,
        server,
        server_port: port,
        ovpnConfig: textToParse,
        source: 'Custom',
      };
      this.customNodes.unshift(node);
      this.saveCustomNodes();
      this.countryNodesCache.delete(code);
      return [node];
    }

    const parsed = parseSubscriptionText(textToParse);
    if (parsed.length === 0) {
      throw new Error('No valid VLESS, VMess, Trojan, Shadowsocks, Hysteria2, TUIC, or OpenVPN configs found.');
    }

    const code = normalizeCountryCode(countryCode) || 'CU';
    const added = parsed.map((item, idx) => ({
      id: `custom-sb-${Date.now()}-${idx}`,
      engine: 'singbox',
      protocol: item.outbound.type,
      countryCode: code,
      countryName: getCountryName(code),
      name: item.remark || `${item.outbound.type.toUpperCase()} • ${item.outbound.server}:${item.outbound.server_port}`,
      server: item.outbound.server,
      server_port: item.outbound.server_port,
      outbound: item.outbound,
      source: 'Custom',
    }));

    this.customNodes = [...added, ...this.customNodes];
    this.saveCustomNodes();
    this.countryNodesCache.delete(code);
    return added;
  }

  removeCustomNode(nodeId) {
    this.customNodes = this.customNodes.filter((n) => n.id !== nodeId);
    this.saveCustomNodes();
    this.countryNodesCache.clear();
  }

  getCustomNodes() {
    return this.customNodes;
  }
}

module.exports = {
  NodeManager,
  parseVpnGateCsv,
  tcpProbe,
  getAppDataDir,
};
