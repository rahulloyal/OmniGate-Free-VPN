'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseProxyUri, parseSubscriptionText } = require('../src/shared/uriParser');

test('parses VLESS Reality URI cleanly', () => {
  const uri = 'vless://055a1ce8-2a16-4a0d-a2c2-22826c9b2413@47.253.226.114:443?security=reality&pbk=Svl81isn16RPAFnjtmYw7A6TPnsEPLHuYYaJht65Rzc&sni=www.cloudflare.com&flow=xtls-rprx-vision#US-Node';
  const res = parseProxyUri(uri);
  assert.ok(res);
  assert.equal(res.remark, 'US-Node');
  assert.equal(res.outbound.type, 'vless');
  assert.equal(res.outbound.server, '47.253.226.114');
  assert.equal(res.outbound.server_port, 443);
  assert.equal(res.outbound.tls.reality.enabled, true);
  assert.equal(res.outbound.flow, 'xtls-rprx-vision');
});

test('recovers mislabeled VLESS-as-SS from SoliSpirit with HTML entities', () => {
  const uri = 'ss://04812b68-47ad-48ee-b96d-ab9127679634@147.45.61.144:443?security=reality&amp;encryption=none&amp;pbk=tmiOsPsVgiWU7usQWetCpVdEp3ZTWl9tPY#RU-Test';
  const res = parseProxyUri(uri);
  assert.ok(res);
  assert.equal(res.outbound.type, 'vless');
  assert.equal(res.outbound.server, '147.45.61.144');
  assert.equal(res.outbound.tls.reality.public_key, 'tmiOsPsVgiWU7usQWetCpVdEp3ZTWl9tPY');
});

test('parses Shadowsocks SIP002 base64 credentials', () => {
  const creds = Buffer.from('aes-256-gcm:mySecretPass123').toString('base64');
  const uri = `ss://${creds}@37.19.218.197:8389#Ukraine-SS`;
  const res = parseProxyUri(uri);
  assert.ok(res);
  assert.equal(res.outbound.type, 'shadowsocks');
  assert.equal(res.outbound.method, 'aes-256-gcm');
  assert.equal(res.outbound.password, 'mySecretPass123');
  assert.equal(res.outbound.server, '37.19.218.197');
});

test('parses VMess JSON base64 URI', () => {
  const payload = Buffer.from(JSON.stringify({
    v: '2',
    add: '183.236.51.23',
    port: '51707',
    id: '418048af-a293-4b99-9b0c-1234567890ab',
    net: 'ws',
    path: '/ws',
    tls: 'tls',
    sni: 'example.com',
  })).toString('base64');
  const res = parseProxyUri(`vmess://${payload}`);
  assert.ok(res);
  assert.equal(res.outbound.type, 'vmess');
  assert.equal(res.outbound.server_port, 51707);
  assert.equal(res.outbound.transport.type, 'ws');
  assert.equal(res.outbound.tls.enabled, true);
});

test('parses Hysteria2 URI', () => {
  const res = parseProxyUri('hy2://secret123@1.2.3.4:443?sni=example.org&insecure=1#FastHy2');
  assert.ok(res);
  assert.equal(res.outbound.type, 'hysteria2');
  assert.equal(res.outbound.tls.insecure, true);
});

test('filters bogus placeholder IPs like 1.0.2.3:1', () => {
  const creds = Buffer.from('aes-256-gcm:123456').toString('base64');
  const res = parseProxyUri(`ss://${creds}@1.0.2.3:1#Fake`);
  assert.equal(res, null);
});

test('parses base64 subscription list', () => {
  const plain = [
    'trojan://pass123@8.8.4.4:443?sni=test.org#T1',
    'vless://055a1ce8-2a16-4a0d-a2c2-22826c9b2413@47.253.226.114:443?security=tls&sni=cf.com#V1',
  ].join('\n');
  const b64 = Buffer.from(plain).toString('base64');
  const list = parseSubscriptionText(b64);
  assert.equal(list.length, 2);
});
