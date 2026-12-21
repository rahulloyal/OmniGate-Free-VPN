'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const WebSocket = require('ws');
const { isProcessElevated, execFileAsync } = require('./windowsProxy');
const { fetchIpViaHttpProxy } = require('./ipChecker');

const TASK_NAME = 'OmniGateVPNCore';

function buildSingboxConfig({
  nodes,
  tunnelMode = 'tun', // 'tun' | 'proxy'
  dnsServer = '1.1.1.1',
  bypassLan = true,
  killSwitch = false,
  clashPort = 19090,
  mixedPort = 10808,
}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error('No proxy nodes provided for sing-box configuration.');
  }

  const uniqueOutbounds = [];
  const nodeTags = [];
  const seenTags = new Set();

  for (let i = 0; i < nodes.length; i++) {
    const rawOut = nodes[i].outbound;
    if (!rawOut || !rawOut.type) continue;
    const out = JSON.parse(JSON.stringify(rawOut));
    let tag = out.tag || `node-${i}`;
    while (seenTags.has(tag) || ['direct', 'proxy', 'proxy-auto'].includes(tag)) {
      tag = `${tag}-${i}`;
    }
    out.tag = tag;
    seenTags.add(tag);
    uniqueOutbounds.push(out);
    nodeTags.push(tag);
  }

  if (nodeTags.length === 0) {
    throw new Error('Selected nodes did not contain any valid sing-box outbounds.');
  }

  const inbounds = [];
  if (tunnelMode === 'tun') {
    inbounds.push({
      type: 'tun',
      tag: 'tun-in',
      interface_name: 'OmniGateTUN',
      address: ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'],
      mtu: 1420,
      auto_route: true,
      strict_route: false,
      stack: 'gvisor',
    });
  }
  inbounds.push({
    type: 'mixed',
    tag: 'mixed-in',
    listen: '127.0.0.1',
    listen_port: mixedPort,
    set_system_proxy: false,
  });

  const routeRules = [
    { action: 'sniff' },
    { protocol: 'dns', action: 'hijack-dns' },
  ];
  if (bypassLan) {
    routeRules.push({ ip_is_private: true, outbound: 'direct' });
  }

  const outbounds = [
    ...uniqueOutbounds,
    {
      type: 'urltest',
      tag: 'proxy-auto',
      outbounds: nodeTags,
      url: 'http://www.gstatic.com/generate_204',
      interval: '2m',
      tolerance: 200,
    },
    {
      type: 'selector',
      tag: 'proxy',
      outbounds: ['proxy-auto', ...nodeTags],
      default: 'proxy-auto',
    },
    {
      type: 'direct',
      tag: 'direct',
    },
  ];

  return {
    log: {
      level: 'info',
      timestamp: true,
    },
    dns: {
      servers: [
        {
          tag: 'dns-remote',
          type: 'udp',
          server: dnsServer || '1.1.1.1',
          detour: 'proxy',
        },
        {
          tag: 'dns-local',
          type: 'local',
        },
      ],
      rules: [
        {
          domain_suffix: ['local', 'lan', 'home.arpa', 'internal'],
          server: 'dns-local',
        },
      ],
      final: 'dns-remote',
      strategy: 'ipv4_only',
    },
    inbounds,
    outbounds,
    route: {
      rules: routeRules,
      final: killSwitch ? 'proxy' : 'proxy',
      auto_detect_interface: true,
      default_domain_resolver: {
        server: 'dns-local',
      },
    },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${clashPort}`,
      },
    },
  };
}

function syncFileIfChanged(src, dst) {
  if (!fs.existsSync(src)) return;
  const srcStat = fs.statSync(src);
  if (fs.existsSync(dst)) {
    const dstStat = fs.statSync(dst);
    if (dstStat.size === srcStat.size) return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

class ElevatedClient {
  constructor(dataDir, binDir) {
    this.dataDir = dataDir;
    this.srcBinDir = binDir;
    this.runtimeBinDir = path.join(dataDir, 'bin');
    this.helperExe = path.join(this.runtimeBinDir, 'omnigate-helper.exe');
    this.portFile = path.join(dataDir, 'elevated-port.json');
    this.tokenFile = path.join(dataDir, 'helper-token.txt');
    this.port = null;
    this.token = this.loadOrCreateToken();
  }

  loadOrCreateToken() {
    try {
      if (fs.existsSync(this.tokenFile)) {
        const existing = fs.readFileSync(this.tokenFile, 'utf8').trim();
        if (existing.length >= 24) return existing;
      }
    } catch {
      // regenerate
    }
    const fresh = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.tokenFile, fresh, 'utf8');
    return fresh;
  }

  syncRuntimeBinaries() {
    fs.mkdirSync(this.runtimeBinDir, { recursive: true });
    for (const file of ['omnigate-helper.exe', 'sing-box.exe', 'wintun.dll']) {
      try {
        syncFileIfChanged(path.join(this.srcBinDir, file), path.join(this.runtimeBinDir, file));
      } catch {
        // ignore if locked while running
      }
    }
  }

  async checkRunningHelper() {
    if (this.port) {
      try {
        const h = await this.request('GET', '/health');
        if (h && h.ok) return true;
      } catch {
        this.port = null;
      }
    }
    if (fs.existsSync(this.portFile)) {
      try {
        const info = JSON.parse(fs.readFileSync(this.portFile, 'utf8'));
        if (info && info.port) {
          this.port = info.port;
          const h = await this.request('GET', '/health');
          if (h && h.ok) return true;
        }
      } catch {
        this.port = null;
      }
    }
    return false;
  }

  async isScheduledTaskInstalled() {
    try {
      await execFileAsync('schtasks', ['/Query', '/TN', TASK_NAME]);
      return true;
    } catch {
      return false;
    }
  }

  async waitForHelperReady(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.checkRunningHelper()) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async ensureStarted(onLog) {
    this.syncRuntimeBinaries();

    let forceUpgrade = false;
    if (await this.checkRunningHelper()) {
      const h = await this.getHealth();
      if (h && h.version && h.version >= 2) {
        return true;
      }
      // Older helper version running: try graceful shutdown first
      await this.request('POST', '/shutdown?exit=1').catch(() => {});
      await execFileAsync('schtasks', ['/End', '/TN', TASK_NAME]).catch(() => {});
      await new Promise((r) => setTimeout(r, 350));
      this.port = null;
      if (await this.checkRunningHelper()) {
        forceUpgrade = true;
      } else {
        this.syncRuntimeBinaries();
      }
    }

    // 1. Try launching silently via existing Scheduled Task (ZERO UAC prompt!)
    if (!forceUpgrade && (await this.isScheduledTaskInstalled())) {
      try {
        if (onLog) onLog('Starting background VPN service (no UAC needed)...');
        await execFileAsync('schtasks', ['/Run', '/TN', TASK_NAME]);
        if (await this.waitForHelperReady(6000)) {
          const h = await this.getHealth();
          if (h && h.version && h.version >= 2) {
            return true;
          }
          forceUpgrade = true;
        }
      } catch {
        // fall through to one-time registration/launch
      }
    }

    // 2. First-time setup or helper upgrade: ONE single UAC prompt registers the Highest-Privilege task AND starts helper
    try {
      if (fs.existsSync(this.portFile)) fs.unlinkSync(this.portFile);
    } catch {
      // ignore
    }

    const srcHelperPath = path.join(this.srcBinDir, 'omnigate-helper.exe').replace(/'/g, "''");
    const helperPath = this.helperExe.replace(/'/g, "''");
    const portPath = this.portFile.replace(/'/g, "''");
    const tokenPath = this.tokenFile.replace(/'/g, "''");

    const elevatedCmd = [
      `Stop-Process -Name 'omnigate-helper','sing-box' -Force -ErrorAction SilentlyContinue`,
      `Start-Sleep -Milliseconds 350`,
      `if (Test-Path '${srcHelperPath}') { Copy-Item -Path '${srcHelperPath}' -Destination '${helperPath}' -Force -ErrorAction SilentlyContinue }`,
      `$argStr = '"{0}" "{1}" 0 --daemon' -f '${portPath}', '${tokenPath}'`,
      `$action = New-ScheduledTaskAction -Execute '${helperPath}' -Argument $argStr`,
      `$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest`,
      `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0)`,
      `Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Principal $principal -Settings $settings -Force | Out-Null`,
      `Start-Process -FilePath '${helperPath}' -ArgumentList $argStr -WindowStyle Hidden`,
    ].join('; ');

    const encoded = Buffer.from(elevatedCmd, 'utf16le').toString('base64');
    const launcherArgs = [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${encoded}') -Verb RunAs -WindowStyle Hidden`,
    ];

    if (onLog) onLog('One-time setup: Allow Administrator permission once so future VPN connects need zero prompts...');
    try {
      await execFileAsync('powershell', launcherArgs);
    } catch {
      throw new Error('Administrator permission was cancelled. You can also switch to "System Proxy (No UAC)" in Settings.');
    }

    if (await this.waitForHelperReady(12000)) {
      return true;
    }

    throw new Error('Background VPN helper did not respond. Please allow the Windows permission prompt or switch to System Proxy mode in Settings.');
  }

  async request(method, reqPath, body = null) {
    if (!this.port) throw new Error('Elevated helper not started');
    const opts = {
      method,
      headers: {
        'X-Auth-Token': this.token,
        'Content-Type': 'application/json',
      },
    };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${this.port}${reqPath}`, opts);
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Helper HTTP ${res.status}: ${txt}`);
    }
    return await res.json();
  }

  async getHealth() {
    if (!this.port) return null;
    try {
      return await this.request('GET', '/health');
    } catch {
      return null;
    }
  }

  async startProcess(exePath, args, cwd) {
    return await this.request('POST', '/start', { exePath, args, cwd });
  }

  async stopProcess() {
    if (!this.port) {
      await this.checkRunningHelper().catch(() => false);
    }
    if (!this.port) return;
    await this.request('POST', '/stop').catch(() => {});
  }

  async fetchLogs(since = 0) {
    if (!this.port) return { nextIndex: since, items: [], running: false };
    return await this.request('GET', `/logs?since=${since}`);
  }

  async shutdown() {
    await this.stopProcess();
  }
}

function isLocalPortOpen(port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const done = (open) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    try {
      sock.connect(port, '127.0.0.1');
    } catch {
      done(false);
    }
  });
}

class SingboxEngine {
  constructor({ binDir, dataDir, onLog, onTraffic, onUnexpectedExit }) {
    this.srcBinDir = binDir;
    this.dataDir = dataDir;
    this.runtimeBinDir = path.join(dataDir, 'bin');
    this.singboxExe = path.join(this.runtimeBinDir, 'sing-box.exe');
    this.configPath = path.join(dataDir, 'singbox-active.json');
    this.onLog = onLog || (() => {});
    this.onTraffic = onTraffic || (() => {});
    this.onUnexpectedExit = onUnexpectedExit || (() => {});

    this.clashPort = 19090;
    this.mixedPort = 10808;
    this.child = null;
    this.usingElevated = false;
    this.elevatedClient = new ElevatedClient(dataDir, binDir);
    this.logPollTimer = null;
    this.logCursor = 0;
    this.trafficWs = null;
    this.isStopping = false;
    this.localExited = false;
    this.localExitCode = null;
    this.elevatedExited = false;
    this.elevatedExitCode = null;
  }

  getActiveSingboxPath() {
    if (fs.existsSync(this.singboxExe)) {
      return { exe: this.singboxExe, cwd: this.runtimeBinDir };
    }
    return { exe: path.join(this.srcBinDir, 'sing-box.exe'), cwd: this.srcBinDir };
  }

  async validateConfig(configObj) {
    this.elevatedClient.syncRuntimeBinaries();
    const { exe, cwd } = this.getActiveSingboxPath();
    const tempPath = path.join(this.dataDir, 'singbox-validate.json');
    fs.writeFileSync(tempPath, JSON.stringify(configObj, null, 2), 'utf8');
    try {
      await execFileAsync(exe, ['check', '-c', tempPath], { cwd });
      return true;
    } finally {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore
      }
    }
  }

  async waitForPortFree(port, timeoutMs = 3500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const open = await isLocalPortOpen(port, 200);
      if (!open) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async start(options) {
    await this.stop();
    this.isStopping = false;
    this.localExited = false;
    this.localExitCode = null;
    this.elevatedExited = false;
    this.elevatedExitCode = null;

    if (options.isCancelled && options.isCancelled()) {
      throw new Error('Connection cancelled');
    }

    const config = buildSingboxConfig({
      ...options,
      clashPort: this.clashPort,
      mixedPort: this.mixedPort,
    });

    await this.validateConfig(config);
    if (options.isCancelled && options.isCancelled()) {
      throw new Error('Connection cancelled');
    }
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2), 'utf8');

    const needsElevation = options.tunnelMode === 'tun' && !(await isProcessElevated());
    if (needsElevation) {
      this.usingElevated = true;
      await this.elevatedClient.ensureStarted(this.onLog);
    }

    // Ensure previous sing-box instance is completely gone and ports are free
    const clashFree = await this.waitForPortFree(this.clashPort, 3500);
    if (!clashFree) {
      await this.elevatedClient.stopProcess().catch(() => {});
      const freedAfterStop = await this.waitForPortFree(this.clashPort, 2500);
      if (!freedAfterStop) {
        throw new Error(`Previous sing-box instance is still holding port ${this.clashPort}. Please restart OmniGate VPN as Administrator once.`);
      }
    }

    const { exe, cwd } = this.getActiveSingboxPath();

    if (needsElevation) {
      this.logCursor = 0;
      await this.elevatedClient.startProcess(exe, ['run', '-c', this.configPath], cwd);
      this.startElevatedLogPolling();
    } else {
      this.usingElevated = false;
      this.spawnLocalProcess(exe, cwd);
    }

    await this.waitForClashApi(8000, options.isCancelled);
    this.connectTrafficStream();

    return await this.verifyAndSelectWorkingNode({
      targetCode: options.targetCode || null,
      isCancelled: options.isCancelled || null,
    });
  }

  spawnLocalProcess(exe, cwd) {
    const child = spawn(exe, ['run', '-c', this.configPath], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    const emitLines = (buf) => {
      for (const l of buf.toString('utf8').split(/\r?\n/)) {
        if (l.trim()) this.onLog(l);
      }
    };
    child.stdout.on('data', emitLines);
    child.stderr.on('data', emitLines);
    child.on('exit', (code) => {
      const wasStopping = this.isStopping;
      this.child = null;
      this.localExited = true;
      this.localExitCode = code;
      if (!wasStopping) {
        this.onUnexpectedExit(code);
      }
    });
  }

  startElevatedLogPolling() {
    clearInterval(this.logPollTimer);
    this.logPollTimer = setInterval(async () => {
      if (!this.usingElevated || this.isStopping) return;
      try {
        const res = await this.elevatedClient.fetchLogs(this.logCursor);
        this.logCursor = res.nextIndex;
        for (const item of res.items || []) {
          this.onLog(item);
        }
        if (!res.running && !this.isStopping) {
          clearInterval(this.logPollTimer);
          this.elevatedExited = true;
          this.elevatedExitCode = res.exitCode;
          this.onUnexpectedExit(res.exitCode);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 600);
  }

  async waitForClashApi(timeoutMs = 8000, isCancelled = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.isStopping || (isCancelled && isCancelled())) {
        throw new Error('Connection cancelled');
      }
      if (!this.usingElevated && this.localExited) {
        throw new Error(`sing-box exited unexpectedly during startup (code ${this.localExitCode}).`);
      }
      if (this.usingElevated) {
        if (this.elevatedExited) {
          throw new Error(`sing-box exited unexpectedly during startup (code ${this.elevatedExitCode}).`);
        }
        const health = await this.elevatedClient.getHealth();
        if (health && !health.running) {
          throw new Error(`sing-box exited unexpectedly during startup (code ${health.exitCode}).`);
        }
      }
      try {
        const res = await fetch(`http://127.0.0.1:${this.clashPort}/version`);
        if (res.ok) return true;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('sing-box engine did not become ready in time.');
  }

  async probeSingleProxyDelay(tag, timeoutMs = 2600) {
    const url = `http://127.0.0.1:${this.clashPort}/proxies/${encodeURIComponent(tag)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent('http://www.gstatic.com/generate_204')}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data.delay === 'number' && data.delay > 0 ? data.delay : null;
  }

  async verifyAndSelectWorkingNode({ targetCode = null, isCancelled = null } = {}) {
    const checkCancelled = () => {
      if (this.isStopping || (isCancelled && isCancelled())) {
        throw new Error('Connection cancelled');
      }
    };

    checkCancelled();
    const selectorRes = await fetch(`http://127.0.0.1:${this.clashPort}/proxies/proxy`).then((r) => r.json()).catch(() => null);
    const candidates = (selectorRes && Array.isArray(selectorRes.all)) ? selectorRes.all.filter((t) => t !== 'proxy-auto') : [];
    const wantCountry = targetCode ? targetCode.toUpperCase() : null;
    const requireCountryMatch = Boolean(wantCountry && wantCountry !== 'CU');
    const mismatches = [];

    if (candidates.length > 0) {
      this.onLog(`Testing ${candidates.length} candidate tunnel(s) in parallel...`);
      const delayResults = await Promise.all(
        candidates.map(async (tag) => {
          const delay = await this.probeSingleProxyDelay(tag, 2800).catch(() => null);
          return delay ? { tag, delay } : null;
        })
      );

      checkCancelled();
      const working = delayResults.filter(Boolean).sort((a, b) => a.delay - b.delay);
      for (const item of working) {
        checkCancelled();
        try {
          await this.selectNode(item.tag);
          const ipInfo = await fetchIpViaHttpProxy('127.0.0.1', this.mixedPort, 4200);
          if (requireCountryMatch) {
            const actual = (ipInfo.countryCode || 'UN').toUpperCase();
            if (actual !== wantCountry) {
              this.onLog(`Skipping ${item.tag}: exit IP ${ipInfo.ip} is in ${ipInfo.countryName || actual} (${actual}), not ${wantCountry}.`);
              mismatches.push({ tag: item.tag, ...ipInfo });
              continue;
            }
          }
          this.onLog(`Verified ${wantCountry || 'tunnel'} node: ${item.tag} (${item.delay}ms) -> ${ipInfo.ip} (${ipInfo.countryCode})`);
          return ipInfo;
        } catch (err) {
          if (/cancelled/i.test(err.message || '')) throw err;
          // try next fastest
        }
      }
    }

    if (mismatches.length > 0 && requireCountryMatch) {
      const foundList = [...new Set(mismatches.map((m) => `${m.countryName || m.countryCode} (${m.countryCode})`))];
      const err = new Error(`Tested nodes exited in ${foundList.join(', ')} instead of ${wantCountry}.`);
      err.code = 'COUNTRY_MISMATCH';
      err.foundCountries = [...new Set(mismatches.map((m) => m.countryCode))];
      throw err;
    }

    // Fallback direct test on proxy-auto only when no country mismatch blocked it
    try {
      checkCancelled();
      await this.selectNode('proxy-auto');
      const ipInfo = await fetchIpViaHttpProxy('127.0.0.1', this.mixedPort, 4000);
      if (requireCountryMatch && (ipInfo.countryCode || 'UN').toUpperCase() !== wantCountry) {
        const err = new Error(`Auto-selected node exited in ${ipInfo.countryName || ipInfo.countryCode} (${ipInfo.countryCode}) instead of ${wantCountry}.`);
        err.code = 'COUNTRY_MISMATCH';
        err.foundCountries = [ipInfo.countryCode];
        throw err;
      }
      return ipInfo;
    } catch (err) {
      if (err.code === 'COUNTRY_MISMATCH' || /cancelled/i.test(err.message || '')) throw err;
      throw new Error('No free nodes in this batch passed live traffic verification right now.');
    }
  }

  async selectNode(tag) {
    const res = await fetch(`http://127.0.0.1:${this.clashPort}/proxies/proxy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: tag }),
    });
    if (!res.ok) throw new Error(`Failed to switch node to ${tag}`);
  }

  async getActiveProxyInfo() {
    try {
      const res = await fetch(`http://127.0.0.1:${this.clashPort}/proxies/proxy`);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  connectTrafficStream() {
    this.closeTrafficStream();
    if (this.isStopping) return;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${this.clashPort}/traffic`);
      this.trafficWs = ws;
      ws.on('message', (msg) => {
        try {
          const data = JSON.parse(msg.toString());
          this.onTraffic({ up: data.up || 0, down: data.down || 0 });
        } catch {
          // ignore
        }
      });
      ws.on('close', () => {
        if (!this.isStopping && this.trafficWs === ws) {
          setTimeout(() => this.connectTrafficStream(), 1500);
        }
      });
      ws.on('error', () => {});
    } catch {
      // ignore
    }
  }

  closeTrafficStream() {
    if (this.trafficWs) {
      try {
        this.trafficWs.close();
      } catch {
        // ignore
      }
      this.trafficWs = null;
    }
  }

  async stop() {
    this.isStopping = true;
    clearInterval(this.logPollTimer);
    this.closeTrafficStream();

    if (this.usingElevated || this.elevatedClient.port || fs.existsSync(this.elevatedClient.portFile)) {
      await this.elevatedClient.stopProcess();
    }
    if (this.child) {
      const proc = this.child;
      this.child = null;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (proc.pid) {
            execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          } else {
            resolve();
          }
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

  async shutdownHelper() {
    await this.stop();
    await this.elevatedClient.shutdown();
  }
}

module.exports = {
  SingboxEngine,
  buildSingboxConfig,
  ElevatedClient,
  TASK_NAME,
};
