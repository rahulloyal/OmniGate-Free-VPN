'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { isProcessElevated, execFileAsync } = require('./windowsProxy');
const { fetchDirectIp } = require('./ipChecker');

const DEFAULT_OPENVPN_EXE = 'C:\\Program Files\\OpenVPN\\bin\\openvpn.exe';

function sanitizeOvpnConfig(rawConfig) {
  const lines = rawConfig
    .split(/\r?\n/)
    .filter((l) => !/^\s*(management|up|down|script-security|daemon|log|log-append)\b/i.test(l));

  // Ensure cipher compatibility with OpenVPN 2.6 + older VPNGate servers
  if (!lines.some((l) => /^\s*data-ciphers\b/i.test(l))) {
    lines.push('data-ciphers AES-256-GCM:AES-128-GCM:AES-128-CBC:CHACHA20-POLY1305');
  }
  if (!lines.some((l) => /^\s*auth-nocache\b/i.test(l))) {
    lines.push('auth-nocache');
  }
  lines.push('connect-retry 2 3');
  lines.push('connect-retry-max 1');
  return lines.join('\r\n') + '\r\n';
}

class OpenVpnEngine {
  constructor({ dataDir, elevatedClient, onLog, onTraffic, onUnexpectedExit }) {
    this.openvpnExe = DEFAULT_OPENVPN_EXE;
    this.dataDir = dataDir;
    this.elevatedClient = elevatedClient;
    this.configPath = path.join(dataDir, 'active-vpn.ovpn');
    this.mgmtPort = 17505;
    this.onLog = onLog || (() => {});
    this.onTraffic = onTraffic || (() => {});
    this.onUnexpectedExit = onUnexpectedExit || (() => {});

    this.child = null;
    this.usingElevated = false;
    this.mgmtSocket = null;
    this.isStopping = false;
    this.lastBytesIn = 0;
    this.lastBytesOut = 0;
    this.logPollTimer = null;
    this.logCursor = 0;
    this.earlyExitError = null;
  }

  isAvailable() {
    return fs.existsSync(this.openvpnExe);
  }

  async start(node, { targetCode = null, isCancelled = null } = {}) {
    if (!this.isAvailable()) {
      throw new Error(`OpenVPN binary not found at ${this.openvpnExe}.`);
    }
    if (!node || !node.ovpnConfig) {
      throw new Error('Selected node does not contain an OpenVPN configuration.');
    }

    await this.stop();
    this.isStopping = false;
    this.lastBytesIn = 0;
    this.lastBytesOut = 0;
    this.earlyExitError = null;

    if (isCancelled && isCancelled()) {
      throw new Error('Connection cancelled');
    }

    const cleanOvpn = sanitizeOvpnConfig(node.ovpnConfig);
    fs.writeFileSync(this.configPath, cleanOvpn, 'utf8');

    const args = [
      '--config',
      this.configPath,
      '--management',
      '127.0.0.1',
      String(this.mgmtPort),
      '--verb',
      '3',
    ];

    const elevated = await isProcessElevated();
    if (!elevated) {
      this.usingElevated = true;
      await this.elevatedClient.ensureStarted(this.onLog);
      this.logCursor = 0;
      await this.elevatedClient.startProcess(this.openvpnExe, args, path.dirname(this.openvpnExe));
      this.startLogPolling();
    } else {
      this.usingElevated = false;
      const child = spawn(this.openvpnExe, args, {
        cwd: path.dirname(this.openvpnExe),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;
      child.stdout.on('data', (d) => {
        for (const l of d.toString('utf8').split(/\r?\n/)) if (l.trim()) this.onLog(l);
      });
      child.stderr.on('data', (d) => {
        for (const l of d.toString('utf8').split(/\r?\n/)) if (l.trim()) this.onLog(l);
      });
      child.on('exit', (code) => {
        const wasStopping = this.isStopping;
        this.child = null;
        if (!wasStopping) {
          this.earlyExitError = `OpenVPN exited unexpectedly (code ${code})`;
          this.onUnexpectedExit(code);
        }
      });
    }

    await this.waitForOpenVpnConnected(22000, isCancelled);
    await execFileAsync('ipconfig', ['/flushdns']).catch(() => {});

    let ipInfo = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.isStopping || (isCancelled && isCancelled())) {
        throw new Error('Connection cancelled');
      }
      try {
        ipInfo = await fetchDirectIp(5500);
        if (ipInfo && ipInfo.ip) break;
      } catch {
        // route/DHCP may still be settling
      }
      await new Promise((r) => setTimeout(r, 900));
    }
    if (!ipInfo || !ipInfo.ip) {
      throw new Error('OpenVPN connected, but exit IP verification failed.');
    }
    const want = targetCode ? targetCode.toUpperCase() : null;
    if (want && want !== 'CU' && ipInfo.countryCode && ipInfo.countryCode !== 'UN' && ipInfo.countryCode !== want) {
      const err = new Error(`OpenVPN exited in ${ipInfo.countryName || ipInfo.countryCode} (${ipInfo.countryCode}) instead of ${want}.`);
      err.code = 'COUNTRY_MISMATCH';
      throw err;
    }
    return ipInfo;
  }

  startLogPolling() {
    clearInterval(this.logPollTimer);
    this.logPollTimer = setInterval(async () => {
      if (!this.usingElevated || this.isStopping) return;
      try {
        const res = await this.elevatedClient.fetchLogs(this.logCursor);
        this.logCursor = res.nextIndex;
        for (const l of res.items || []) this.onLog(l);
        if (!res.running && !this.isStopping) {
          clearInterval(this.logPollTimer);
          this.earlyExitError = `OpenVPN exited unexpectedly (code ${res.exitCode})`;
          this.onUnexpectedExit(res.exitCode);
        }
      } catch {
        // ignore
      }
    }, 600);
  }

  waitForOpenVpnConnected(timeoutMs = 22000, isCancelled = null) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      let resolved = false;

      const finishReject = (err) => {
        if (resolved) return;
        resolved = true;
        reject(err);
      };

      const tryConnectMgmt = () => {
        if (resolved) return;
        if (this.isStopping || (isCancelled && isCancelled())) {
          return finishReject(new Error('OpenVPN connection cancelled'));
        }
        if (this.earlyExitError) {
          return finishReject(new Error(this.earlyExitError));
        }
        if (Date.now() > deadline) {
          return finishReject(new Error('OpenVPN timed out waiting for tunnel connection.'));
        }

        const sock = new net.Socket();
        sock.connect(this.mgmtPort, '127.0.0.1', () => {
          this.mgmtSocket = sock;
          sock.write('state on\nbytecount 1\n');
        });

        let buffer = '';
        sock.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (line.startsWith('>STATE:')) {
              const parts = line.split(',');
              const stateName = parts[1];
              if (stateName === 'CONNECTED' && parts[2] === 'SUCCESS' && !resolved) {
                resolved = true;
                resolve();
              } else if (stateName === 'EXITING' && !resolved) {
                finishReject(new Error(`OpenVPN exited (${parts[2] || 'error'})`));
              }
            } else if (line.startsWith('>BYTECOUNT:')) {
              const [inStr, outStr] = line.slice('>BYTECOUNT:'.length).split(',');
              const bIn = Number(inStr) || 0;
              const bOut = Number(outStr) || 0;
              const down = Math.max(0, bIn - this.lastBytesIn);
              const up = Math.max(0, bOut - this.lastBytesOut);
              this.lastBytesIn = bIn;
              this.lastBytesOut = bOut;
              this.onTraffic({ up, down });
            }
          }
        });

        sock.on('error', () => {
          sock.destroy();
          if (!resolved && !this.isStopping) {
            setTimeout(tryConnectMgmt, 350);
          }
        });
      };

      setTimeout(tryConnectMgmt, 400);
    });
  }

  async stop() {
    this.isStopping = true;
    clearInterval(this.logPollTimer);
    if (this.mgmtSocket) {
      try {
        this.mgmtSocket.write('signal SIGTERM\n');
        this.mgmtSocket.destroy();
      } catch {
        // ignore
      }
      this.mgmtSocket = null;
    }

    if (this.usingElevated || this.elevatedClient.port || fs.existsSync(this.elevatedClient.portFile)) {
      await this.elevatedClient.stopProcess();
    }
    if (this.child) {
      const proc = this.child;
      this.child = null;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (proc.pid) execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          else resolve();
        }, 1200);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }
}

module.exports = {
  OpenVpnEngine,
  sanitizeOvpnConfig,
};
