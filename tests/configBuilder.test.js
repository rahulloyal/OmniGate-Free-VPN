'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { buildSingboxConfig, SingboxEngine } = require('../src/main/singboxEngine');
const { sanitizeOvpnConfig } = require('../src/main/openvpnEngine');

const SINGBOX_EXE = path.resolve(__dirname, '../bin/sing-box.exe');

const sampleNodes = [
  {
    id: 'n1',
    outbound: {
      type: 'vless',
      tag: 'vless-test-1',
      server: '47.253.226.114',
      server_port: 443,
      uuid: '055a1ce8-2a16-4a0d-a2c2-22826c9b2413',
      flow: 'xtls-rprx-vision',
      tls: {
        enabled: true,
        server_name: 'www.cloudflare.com',
        utls: { enabled: true, fingerprint: 'chrome' },
        reality: { enabled: true, public_key: 'Svl81isn16RPAFnjtmYw7A6TPnsEPLHuYYaJht65Rzc' },
      },
    },
  },
  {
    id: 'n2',
    outbound: {
      type: 'hysteria2',
      tag: 'hy2-test-2',
      server: '198.51.100.10',
      server_port: 443,
      password: 'demo',
      tls: { enabled: true, insecure: true, server_name: 'example.com' },
    },
  },
];

for (const mode of ['tun', 'proxy']) {
  test(`sing-box.exe check validates generated ${mode.toUpperCase()} config`, () => {
    const cfg = buildSingboxConfig({
      nodes: sampleNodes,
      tunnelMode: mode,
      dnsServer: '1.1.1.1',
      bypassLan: true,
      killSwitch: mode === 'tun',
    });

    const tmpFile = path.join(os.tmpdir(), `omnigate-check-${mode}.json`);
    fs.writeFileSync(tmpFile, JSON.stringify(cfg, null, 2), 'utf8');
    try {
      execFileSync(SINGBOX_EXE, ['check', '-c', tmpFile], { stdio: 'pipe' });
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });
}

test('sanitizeOvpnConfig strips conflicting directives and adds cipher fallback', () => {
  const raw = [
    'client',
    'dev tun',
    'remote 1.2.3.4 1194',
    'management 127.0.0.1 9999',
    'up /tmp/evil.sh',
  ].join('\n');
  const clean = sanitizeOvpnConfig(raw);
  assert.ok(!clean.includes('management 127.0.0.1'));
  assert.ok(!clean.includes('/tmp/evil.sh'));
  assert.ok(clean.includes('data-ciphers'));
  assert.ok(clean.includes('auth-nocache'));
});

test('buildSingboxConfig includes IPv6 leak guard', () => {
  const cfg = buildSingboxConfig({ nodes: sampleNodes, tunnelMode: 'tun' });
  assert.equal(cfg.dns.strategy, 'ipv4_only');
  assert.ok(cfg.inbounds[0].address.includes('fdfe:dcba:9876::1/126'));
});

test('verifyAndSelectWorkingNode skips wrong-country exit IPs and picks exact country match', async () => {
  let selectedTag = null;
  const clashServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/proxies/proxy') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ all: ['proxy-auto', 'node-ee', 'node-ru'], now: selectedTag || 'proxy-auto' }));
    }
    if (req.method === 'GET' && url.pathname.endsWith('/delay')) {
      const tag = decodeURIComponent(url.pathname.split('/')[2]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ delay: tag === 'node-ee' ? 40 : 120 }));
    }
    if (req.method === 'PUT' && url.pathname === '/proxies/proxy') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        selectedTag = JSON.parse(body).name;
        res.writeHead(204);
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const proxyServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (selectedTag === 'node-ee') {
      res.end(JSON.stringify({ status: 'success', query: '31.58.212.62', countryCode: 'EE', country: 'Estonia' }));
    } else {
      res.end(JSON.stringify({ status: 'success', query: '109.68.187.94', countryCode: 'RU', country: 'Russia' }));
    }
  });

  await new Promise((r) => clashServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));

  try {
    const eng = new SingboxEngine({ binDir: os.tmpdir(), dataDir: os.tmpdir() });
    eng.clashPort = clashServer.address().port;
    eng.mixedPort = proxyServer.address().port;

    const ipInfo = await eng.verifyAndSelectWorkingNode({ targetCode: 'RU' });
    assert.equal(ipInfo.countryCode, 'RU');
    assert.equal(ipInfo.ip, '109.68.187.94');
    assert.equal(selectedTag, 'node-ru');

    await assert.rejects(
      () => eng.verifyAndSelectWorkingNode({ targetCode: 'UA' }),
      (err) => err.code === 'COUNTRY_MISMATCH'
    );
  } finally {
    clashServer.close();
    proxyServer.close();
  }
});
