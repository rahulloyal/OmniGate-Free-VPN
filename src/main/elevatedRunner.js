'use strict';

// Standalone elevated runner spawned once on demand for Full TUN / OpenVPN mode.
// Listens on 127.0.0.1:<ephemeralPort>, requires X-Auth-Token, and auto-exits if parentPid dies.

const http = require('http');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

const [, , portFile, token, parentPidStr] = process.argv;
const parentPid = Number(parentPidStr) || 0;

if (!portFile || !token) {
  process.exit(1);
}

process.on('uncaughtException', (err) => {
  pushLog(`[helper warning] ${err.message}`);
});
process.on('unhandledRejection', (reason) => {
  pushLog(`[helper async warning] ${reason?.message || reason}`);
});

let child = null;
let childMeta = { running: false, pid: null, exitCode: null };
const logs = [];
const MAX_LOGS = 500;

function pushLog(line) {
  const text = String(line || '').trimEnd();
  if (!text) return;
  logs.push(text);
  if (logs.length > MAX_LOGS) {
    logs.splice(0, logs.length - MAX_LOGS);
  }
}

function stopChild() {
  return new Promise((resolve) => {
    if (!child || !childMeta.running) {
      child = null;
      childMeta.running = false;
      return resolve();
    }
    const pid = child.pid;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      child = null;
      childMeta.running = false;
      resolve();
    };

    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      // fallback to taskkill
    }

    setTimeout(() => {
      if (!done && pid) {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => finish());
      }
    }, 1200);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.headers['x-auth-token'] !== token) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  const reqUrl = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'GET' && reqUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ...childMeta }));
  }

  if (req.method === 'GET' && reqUrl.pathname === '/logs') {
    const since = Number(reqUrl.searchParams.get('since') || 0);
    const items = logs.slice(since);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ nextIndex: logs.length, items, ...childMeta }));
  }

  if (req.method === 'POST' && reqUrl.pathname === '/start') {
    try {
      const body = await readJsonBody(req);
      await stopChild();
      logs.length = 0;

      const spawned = spawn(body.exePath, body.args || [], {
        cwd: body.cwd || undefined,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = spawned;
      childMeta = { running: true, pid: spawned.pid, exitCode: null };

      spawned.stdout.on('data', (d) => {
        for (const l of d.toString('utf8').split(/\r?\n/)) pushLog(l);
      });
      spawned.stderr.on('data', (d) => {
        for (const l of d.toString('utf8').split(/\r?\n/)) pushLog(l);
      });
      spawned.on('exit', (code) => {
        if (child === spawned) {
          childMeta = { running: false, pid: null, exitCode: code };
          child = null;
        }
        pushLog(`[engine exited with code ${code}]`);
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pid: spawned.pid }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (req.method === 'POST' && reqUrl.pathname === '/stop') {
    await stopChild();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === 'POST' && reqUrl.pathname === '/shutdown') {
    await stopChild();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => process.exit(0), 100);
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  fs.writeFileSync(portFile, JSON.stringify({ port: addr.port, pid: process.pid }), 'utf8');
});

if (parentPid > 0) {
  setInterval(async () => {
    try {
      process.kill(parentPid, 0);
    } catch {
      await stopChild();
      process.exit(0);
    }
  }, 3000).unref();
}
