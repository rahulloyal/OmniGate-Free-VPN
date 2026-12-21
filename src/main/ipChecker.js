'use strict';

const http = require('http');

function parseIpInfo(jsonText) {
  const data = JSON.parse(jsonText);
  if (data.status === 'fail' || data.success === false) {
    throw new Error(data.message || 'IP lookup failed');
  }
  const ip = data.query || data.ip;
  if (!ip) throw new Error('Missing IP in response');
  const rawCode = data.countryCode || data.country_code || data.country_iso || data.country || 'UN';
  const normalizedCode = String(rawCode).trim().toUpperCase();
  const countryCode = /^[A-Z]{2}$/.test(normalizedCode) ? normalizedCode : 'UN';
  return {
    ip,
    countryCode,
    countryName: data.country_name || data.country || 'Unknown',
    city: data.city || '',
    isp: data.isp || data.org || data.asn_org || (data.connection && data.connection.isp) || '',
  };
}

function httpGetViaProxy(proxyHost, proxyPort, targetHost, targetPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxyHost,
        port: proxyPort,
        method: 'GET',
        path: `http://${targetHost}${targetPath}`,
        headers: {
          Host: targetHost,
          'User-Agent': 'curl/8.0',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`Proxy IP check (${targetHost}) returned HTTP ${res.statusCode}`));
          }
          try {
            resolve(parseIpInfo(raw));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Proxy IP check (${targetHost}) timed out`)));
    req.on('error', reject);
    req.end();
  });
}

async function fetchIpViaHttpProxy(proxyHost = '127.0.0.1', proxyPort = 10808, timeoutMs = 5500) {
  const targets = [
    ['ip-api.com', '/json/?fields=status,message,country,countryCode,city,isp,query'],
    ['ipwho.is', '/'],
    ['ipinfo.io', '/json'],
    ['api.ipify.org', '/?format=json'],
  ];
  let lastErr = null;
  for (const [host, p] of targets) {
    try {
      return await httpGetViaProxy(proxyHost, proxyPort, host, p, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All proxy IP verification endpoints failed');
}

async function fetchDirectIp(timeoutMs = 7000) {
  const endpoints = [
    'http://ip-api.com/json/?fields=status,message,country,countryCode,city,isp,query',
    'https://ipwho.is/',
  ];

  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'OmniGateVPN/1.0' },
      });
      if (!res.ok) continue;
      const text = await res.text();
      return parseIpInfo(text);
    } catch {
      // try next
    } finally {
      clearTimeout(timer);
    }
  }

  // Minimal IP-only fallback
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: controller.signal });
    const data = await res.json();
    return { ip: data.ip, countryCode: 'UN', countryName: 'Unknown', city: '', isp: '' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  fetchDirectIp,
  fetchIpViaHttpProxy,
};
