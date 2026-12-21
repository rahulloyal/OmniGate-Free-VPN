'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

test('omnigate-helper.exe launches via PowerShell EncodedCommand with spaces in paths', async () => {
  const dir = path.join(process.env.LOCALAPPDATA, 'OmniGateVPN', 'test-helper-dir with space');
  fs.mkdirSync(dir, { recursive: true });
  const pf = path.join(dir, 'test port.json');
  const tf = path.join(dir, 'test token.txt');
  if (fs.existsSync(pf)) fs.unlinkSync(pf);
  fs.writeFileSync(tf, 'tokensecret123456', 'utf8');

  const helper = path.resolve(__dirname, '../bin/omnigate-helper.exe').replace(/'/g, "''");
  const portPath = pf.replace(/'/g, "''");
  const tokenPath = tf.replace(/'/g, "''");

  const cmd = [
    `$argStr = '"{0}" "{1}" 0' -f '${portPath}', '${tokenPath}'`,
    `Start-Process -FilePath '${helper}' -ArgumentList $argStr -WindowStyle Hidden`,
  ].join('; ');

  const enc = Buffer.from(cmd, 'utf16le').toString('base64');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc]);

  let info = null;
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(pf)) {
      info = JSON.parse(fs.readFileSync(pf, 'utf8'));
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(info && info.port);

  const health = await fetch(`http://127.0.0.1:${info.port}/health`, {
    headers: { 'X-Auth-Token': 'tokensecret123456' },
  }).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.version, 2);

  // Start a long-lived child process, replace it via /start, and ensure the first PID is terminated
  const nodeExe = process.execPath;
  const start1 = await fetch(`http://127.0.0.1:${info.port}/start`, {
    method: 'POST',
    headers: { 'X-Auth-Token': 'tokensecret123456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ exePath: nodeExe, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dir }),
  }).then((r) => r.json());
  assert.equal(start1.ok, true);
  assert.ok(start1.pid);

  const start2 = await fetch(`http://127.0.0.1:${info.port}/start`, {
    method: 'POST',
    headers: { 'X-Auth-Token': 'tokensecret123456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ exePath: nodeExe, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dir }),
  }).then((r) => r.json());
  assert.equal(start2.ok, true);
  assert.ok(start2.pid && start2.pid !== start1.pid);

  // Verify start1.pid is actually dead (process.kill(pid, 0) throws ESRCH)
  let firstStillAlive = false;
  try {
    process.kill(start1.pid, 0);
    firstStillAlive = true;
  } catch {
    firstStillAlive = false;
  }
  assert.equal(firstStillAlive, false);

  await fetch(`http://127.0.0.1:${info.port}/stop`, {
    method: 'POST',
    headers: { 'X-Auth-Token': 'tokensecret123456' },
  });

  let secondStillAlive = false;
  try {
    process.kill(start2.pid, 0);
    secondStillAlive = true;
  } catch {
    secondStillAlive = false;
  }
  assert.equal(secondStillAlive, false);

  await fetch(`http://127.0.0.1:${info.port}/shutdown?exit=1`, {
    method: 'POST',
    headers: { 'X-Auth-Token': 'tokensecret123456' },
  });
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(dir, { recursive: true, force: true });
});
