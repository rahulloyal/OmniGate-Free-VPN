'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCountryCode, getCountryName } = require('../src/shared/countries');
const { parseVpnGateCsv } = require('../src/main/nodeManager');

test('normalizes country names and aliases across feeds', () => {
  assert.equal(normalizeCountryCode('United_States.txt'), 'US');
  assert.equal(normalizeCountryCode('Ukraine'), 'UA');
  assert.equal(normalizeCountryCode('Russian Federation'), 'RU');
  assert.equal(normalizeCountryCode('China'), 'CN');
  assert.equal(normalizeCountryCode('Korea Republic of'), 'KR');
  assert.equal(getCountryName('UA'), 'Ukraine');
});

test('parses VPNGate CSV feed rows cleanly', () => {
  const sampleOvpn = Buffer.from('client\ndev tun\nproto tcp\nremote 203.0.113.5 443\n').toString('base64');
  const csv = [
    '*vpn_servers',
    '#HostName,IP,Score,Ping,Speed,CountryLong,CountryShort,NumVpnSessions,Uptime,TotalUsers,TotalTraffic,LogType,Operator,Message,OpenVPN_ConfigData_Base64',
    `vpn-us-1,203.0.113.5,99999,25,100000000,United States,US,10,12345,500,999999,2weeks,Uni,,${sampleOvpn}`,
  ].join('\n');

  const parsed = parseVpnGateCsv(csv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].countryCode, 'US');
  assert.equal(parsed[0].engine, 'openvpn');
  assert.equal(parsed[0].protocol, 'openvpn-tcp');
  assert.equal(parsed[0].server_port, 443);
});
