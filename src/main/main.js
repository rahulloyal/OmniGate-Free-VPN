'use strict';

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { NodeManager, getAppDataDir } = require('./nodeManager');
const { WindowsProxyManager, isProcessElevated, execFileAsync } = require('./windowsProxy');
const { SingboxEngine } = require('./singboxEngine');
const { OpenVpnEngine } = require('./openvpnEngine');
const { fetchDirectIp, fetchIpViaHttpProxy } = require('./ipChecker');
const { getCountryName } = require('../shared/countries');

const ROOT_DIR = path.resolve(__dirname, '../..');
const BIN_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'bin')
  : path.join(ROOT_DIR, 'bin');
const ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'assets', 'icon.ico')
  : path.join(ROOT_DIR, 'assets', 'icon.ico');
const TRAY_PNG_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'assets', 'icon.png')
  : path.join(ROOT_DIR, 'assets', 'icon.png');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let userRequestedDisconnect = false;
let autoReconnectAttempts = 0;
let isReconnecting = false;
let connectGeneration = 0;
let connectionQueue = Promise.resolve();

function enqueueConnectionOp(fn) {
  const run = connectionQueue.then(fn, fn);
  connectionQueue = run.catch(() => {});
  return run;
}

async function flushWindowsDns() {
  await execFileAsync('ipconfig', ['/flushdns']).catch(() => {});
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

process.on('uncaughtException', (err) => {
  appendLog(`Runtime notice: ${err.message}`);
});

process.on('unhandledRejection', (reason) => {
  appendLog(`Async notice: ${reason?.message || reason}`);
});

const dataDir = getAppDataDir();
const settingsFile = path.join(dataDir, 'settings.json');

const DEFAULT_SETTINGS = {
  selectedCountry: 'US',
  tunnelMode: 'tun', // 'tun' | 'proxy'
  enginePreference: 'auto', // 'auto' | 'singbox' | 'openvpn'
  dnsServer: '1.1.1.1',
  bypassLan: true,
  killSwitch: false,
  minimizeToTray: false,
};

function loadSettings() {
  try {
    if (fs.existsSync(settingsFile)) {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(s) {
  fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2), 'utf8');
}

let settings = loadSettings();
const nodeManager = new NodeManager();
const proxyManager = new WindowsProxyManager(dataDir);

const logsBuffer = [];
function appendLog(line) {
  const msg = `[${new Date().toLocaleTimeString('en-GB', { hour12: false })}] ${line}`;
  logsBuffer.push(msg);
  if (logsBuffer.length > 400) logsBuffer.splice(0, logsBuffer.length - 400);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('vpn:log', msg);
  }
}

const vpnState = {
  status: 'disconnected', // 'disconnected' | 'connecting' | 'connected' | 'error'
  error: null,
  connectedAt: null,
  activeEngine: null, // 'singbox' | 'openvpn'
  activeTunnelMode: settings.tunnelMode,
  activeCountry: settings.selectedCountry,
  activeNodeName: null,
  activeNodeId: null,
  directIp: null,
  exitIp: null,
  totalUpBytes: 0,
  totalDownBytes: 0,
  upBps: 0,
  downBps: 0,
};

function broadcastStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('vpn:status', { ...vpnState });
  }
  updateTrayMenu();
}

function handleTraffic({ up, down }) {
  vpnState.upBps = up || 0;
  vpnState.downBps = down || 0;
  vpnState.totalUpBytes += vpnState.upBps;
  vpnState.totalDownBytes += vpnState.downBps;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('vpn:traffic', {
      upBps: vpnState.upBps,
      downBps: vpnState.downBps,
      totalUpBytes: vpnState.totalUpBytes,
      totalDownBytes: vpnState.totalDownBytes,
    });
  }
}

async function handleUnexpectedDisconnect(engineName, code) {
  if (userRequestedDisconnect || isQuitting || isReconnecting) return;
  if (vpnState.status !== 'connected') return;

  const activeGen = connectGeneration;
  if (autoReconnectAttempts < 4) {
    isReconnecting = true;
    autoReconnectAttempts += 1;
    const country = vpnState.activeCountry || settings.selectedCountry;
    appendLog(`${engineName} dropped (code ${code}). Auto-reconnecting (${autoReconnectAttempts}/4) to keep VPN alive...`);
    setTimeout(async () => {
      try {
        if (connectGeneration !== activeGen || userRequestedDisconnect || isQuitting) return;
        await connectFlow({ countryCode: country, isAutoReconnect: true });
      } finally {
        isReconnecting = false;
      }
    }, 1500);
  } else {
    appendLog(`${engineName} stopped unexpectedly (code ${code}). Auto-reconnect limit reached.`);
    await cleanupConnection('error', `${engineName} stopped unexpectedly (code ${code}). Click Connect to retry.`);
  }
}

const singboxEngine = new SingboxEngine({
  binDir: BIN_DIR,
  dataDir,
  onLog: appendLog,
  onTraffic: handleTraffic,
  onUnexpectedExit: async (code) => {
    await handleUnexpectedDisconnect('sing-box', code);
  },
});

const openvpnEngine = new OpenVpnEngine({
  dataDir,
  elevatedClient: singboxEngine.elevatedClient,
  onLog: appendLog,
  onTraffic: handleTraffic,
  onUnexpectedExit: async (code) => {
    await handleUnexpectedDisconnect('OpenVPN', code);
  },
});

async function cleanupConnection(nextStatus = 'disconnected', errorMsg = null) {
  await singboxEngine.stop().catch(() => {});
  await openvpnEngine.stop().catch(() => {});
  await proxyManager.disableSystemProxy().catch(() => {});

  vpnState.status = nextStatus;
  vpnState.error = errorMsg;
  vpnState.connectedAt = null;
  vpnState.activeEngine = null;
  vpnState.activeNodeName = null;
  vpnState.activeNodeId = null;
  vpnState.exitIp = null;
  vpnState.upBps = 0;
  vpnState.downBps = 0;
  broadcastStatus();
}

function createTrayIcon() {
  if (fs.existsSync(TRAY_PNG_PATH)) {
    return nativeImage.createFromPath(TRAY_PNG_PATH).resize({ width: 32, height: 32 });
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <path d="M16 2L4 7v8c0 7.5 5.1 13.8 12 15.5C22.9 28.8 28 22.5 28 15V7L16 2z" fill="#185ADB"/>
    <path d="M12 10v7a4 4 0 0 0 8 0v-7h-2.5v7a1.5 1.5 0 0 1-3 0v-7H12z" fill="#FFFFFF"/>
  </svg>`;
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  return nativeImage.createFromDataURL(dataUrl);
}

function updateTrayMenu() {
  if (!tray) return;
  const isConnected = vpnState.status === 'connected';
  const label = isConnected
    ? `Connected: ${getCountryName(vpnState.activeCountry)}`
    : vpnState.status === 'connecting'
      ? 'Connecting...'
      : 'Not connected';

  tray.setToolTip(`OmniGate VPN — ${label}`);
  const menu = Menu.buildFromTemplate([
    { label: `Status: ${label}`, enabled: false },
    { type: 'separator' },
    {
      label: 'Open OmniGate VPN',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    isConnected
      ? {
          label: 'Disconnect',
          click: () => {
            disconnectFlow();
          },
        }
      : { label: `Quick Connect (${getCountryName(settings.selectedCountry)})`, click: () => connectFlow({ countryCode: settings.selectedCountry }) },
    { type: 'separator' },
    {
      label: 'Quit',
      click: async () => {
        isQuitting = true;
        userRequestedDisconnect = true;
        await shutdownAll();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

async function tryOpenVpnCandidates(ovNodes, targetCode, isCancelled, exactNode = null) {
  const candidates = exactNode
    ? [exactNode]
    : await nodeManager.probeBestNodes(ovNodes, { maxCandidates: 15, maxWorking: 4 });
  const list = candidates.length > 0 ? candidates : ovNodes.slice(0, 4);

  let lastErr = null;
  for (const ovNode of list.slice(0, 4)) {
    if (isCancelled()) throw new Error('Connection cancelled');
    vpnState.activeEngine = 'openvpn';
    vpnState.activeTunnelMode = 'tun';
    vpnState.activeNodeName = ovNode.name;
    vpnState.activeNodeId = ovNode.id;
    broadcastStatus();
    appendLog(`Connecting via OpenVPN (${targetCode || 'Custom'}): ${ovNode.name}`);
    try {
      const exitIpInfo = await openvpnEngine.start(ovNode, {
        targetCode: exactNode ? null : targetCode,
        isCancelled,
      });
      return { exitIpInfo, ovNode };
    } catch (err) {
      if (isCancelled() || /cancelled/i.test(err.message || '')) throw err;
      lastErr = err;
      appendLog(`OpenVPN relay ${ovNode.name} failed (${err.message}); trying next relay...`);
      await openvpnEngine.stop().catch(() => {});
    }
  }
  throw lastErr || new Error(`No OpenVPN relay succeeded for ${getCountryName(targetCode)}.`);
}

async function connectFlow({ countryCode, nodeId = null, isAutoReconnect = false } = {}) {
  const targetCode = (countryCode || settings.selectedCountry || 'US').toUpperCase();
  settings.selectedCountry = targetCode;
  saveSettings(settings);

  userRequestedDisconnect = false;
  if (!isAutoReconnect) {
    autoReconnectAttempts = 0;
  }

  const myGen = ++connectGeneration;
  const isCancelled = () => myGen !== connectGeneration || userRequestedDisconnect || isQuitting;

  // Immediately show switching state in UI while previous connection stops cleanly
  vpnState.status = 'connecting';
  vpnState.error = null;
  vpnState.activeCountry = targetCode;
  vpnState.activeTunnelMode = settings.tunnelMode;
  vpnState.exitIp = null;
  broadcastStatus();

  return enqueueConnectionOp(async () => {
    if (isCancelled()) {
      return { ok: false, cancelled: true };
    }

    await cleanupConnection('connecting', null);
    await flushWindowsDns();
    if (isCancelled()) {
      return { ok: false, cancelled: true };
    }

    vpnState.activeCountry = targetCode;
    vpnState.activeTunnelMode = settings.tunnelMode;
    vpnState.totalUpBytes = 0;
    vpnState.totalDownBytes = 0;
    broadcastStatus();

    try {
      appendLog(`Preparing connection to ${getCountryName(targetCode)} (${targetCode}) [${settings.tunnelMode.toUpperCase()} mode]...`);

      let allNodes = await nodeManager.getNodesForCountry(targetCode, {
        engineFilter: settings.enginePreference === 'all' ? 'all' : settings.enginePreference,
      });

      if (allNodes.length === 0 && settings.enginePreference !== 'auto') {
        allNodes = await nodeManager.getNodesForCountry(targetCode, { engineFilter: 'all' });
      }
      if (allNodes.length === 0) {
        throw new Error(`No free nodes currently available for ${getCountryName(targetCode)}. Try refreshing nodes or selecting another country.`);
      }
      if (isCancelled()) throw new Error('Connection cancelled');

      let exactOpenVpnNode = null;
      let candidateSingboxNodes = [];

      if (nodeId) {
        const exact = allNodes.find((n) => n.id === nodeId);
        if (exact) {
          if (exact.engine === 'openvpn') exactOpenVpnNode = exact;
          else candidateSingboxNodes = [exact];
        }
      }

      const sbNodes = allNodes.filter((n) => n.engine === 'singbox');
      const ovNodes = allNodes.filter((n) => n.engine === 'openvpn');

      if (!exactOpenVpnNode && candidateSingboxNodes.length === 0) {
        if (settings.enginePreference === 'openvpn' && ovNodes.length > 0) {
          appendLog(`Probing ${Math.min(ovNodes.length, 15)} OpenVPN relays in ${targetCode}...`);
        } else if (sbNodes.length > 0) {
          appendLog(`Probing fastest distinct nodes among ${sbNodes.length} servers in ${targetCode}...`);
          candidateSingboxNodes = await nodeManager.probeBestNodes(sbNodes, {
            maxCandidates: 160,
            maxWorking: 80,
            timeoutMs: 1500,
          });
          if (candidateSingboxNodes.length === 0) {
            candidateSingboxNodes = sbNodes.slice(0, 40);
          }
        }
      }
      if (isCancelled()) throw new Error('Connection cancelled');

      let exitIpInfo = null;
      const shouldUseOpenVpnDirectly = Boolean(exactOpenVpnNode)
        || (settings.enginePreference === 'openvpn' && ovNodes.length > 0)
        || (candidateSingboxNodes.length === 0 && ovNodes.length > 0);

      if (shouldUseOpenVpnDirectly) {
        const ovRes = await tryOpenVpnCandidates(ovNodes, targetCode, isCancelled, exactOpenVpnNode);
        exitIpInfo = ovRes.exitIpInfo;
      } else {
        const BATCH_SIZE = 40;
        const batches = [];
        for (let i = 0; i < candidateSingboxNodes.length; i += BATCH_SIZE) {
          batches.push(candidateSingboxNodes.slice(i, i + BATCH_SIZE));
          if (batches.length >= 2) break;
        }

        let sbErr = null;
        let activeBatch = batches[0] || [];
        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          if (isCancelled()) throw new Error('Connection cancelled');
          const batch = batches[bIdx];
          activeBatch = batch;
          vpnState.activeEngine = 'singbox';
          vpnState.activeTunnelMode = settings.tunnelMode;
          vpnState.activeNodeName = batch[0]?.name || `${targetCode} Auto-Select`;
          vpnState.activeNodeId = batch[0]?.id || null;
          appendLog(`Starting sing-box (${settings.tunnelMode.toUpperCase()}) batch ${bIdx + 1}/${batches.length} with ${batch.length} candidate node(s)...`);

          try {
            exitIpInfo = await singboxEngine.start({
              nodes: batch,
              tunnelMode: settings.tunnelMode,
              dnsServer: settings.dnsServer,
              bypassLan: settings.bypassLan,
              killSwitch: settings.killSwitch,
              targetCode: nodeId ? null : targetCode,
              isCancelled,
            });
            sbErr = null;
            break;
          } catch (err) {
            sbErr = err;
            const isElevationErr = /administrator|cancelled|permission/i.test(err.message || '');
            if (isCancelled() || isElevationErr) throw err;
            if (bIdx + 1 < batches.length) {
              appendLog(`Batch ${bIdx + 1} did not verify a ${targetCode} exit (${err.message}); testing next batch...`);
              await singboxEngine.stop().catch(() => {});
            }
          }
        }

        if (sbErr) {
          const isElevationErr = /administrator|cancelled|permission/i.test(sbErr.message || '');
          const ovFallback = allNodes.filter((n) => n.engine === 'openvpn');
          if (!isElevationErr && settings.enginePreference === 'auto' && ovFallback.length > 0 && openvpnEngine.isAvailable()) {
            appendLog(`sing-box could not verify a ${targetCode} exit (${sbErr.message}); falling back to OpenVPN relay...`);
            await singboxEngine.stop().catch(() => {});
            const ovRes = await tryOpenVpnCandidates(ovFallback, targetCode, isCancelled);
            exitIpInfo = ovRes.exitIpInfo;
          } else {
            throw sbErr;
          }
        }

        if (vpnState.activeEngine === 'singbox') {
          if (isCancelled()) throw new Error('Connection cancelled');
          if (settings.tunnelMode === 'proxy') {
            await proxyManager.enableSystemProxy('127.0.0.1', singboxEngine.mixedPort);
            appendLog(`Windows System Proxy enabled at 127.0.0.1:${singboxEngine.mixedPort}`);
          } else {
            appendLog('Full-system TUN adapter (OmniGateTUN) active — all laptop apps routed through VPN.');
          }

          const activeProxy = await singboxEngine.getActiveProxyInfo();
          if (activeProxy && activeProxy.now) {
            const matched = activeBatch.find((n) => n.outbound?.tag === activeProxy.now);
            if (matched) {
              vpnState.activeNodeName = matched.name;
              vpnState.activeNodeId = matched.id;
            }
          }
        }
      }

      if (isCancelled()) throw new Error('Connection cancelled');
      await flushWindowsDns();

      vpnState.status = 'connected';
      vpnState.error = null;
      vpnState.connectedAt = Date.now();
      vpnState.exitIp = exitIpInfo;
      autoReconnectAttempts = 0;
      appendLog(`Connected! Exit IP: ${exitIpInfo.ip} (${exitIpInfo.countryName || exitIpInfo.countryCode})`);
      broadcastStatus();
      return { ok: true, state: { ...vpnState } };
    } catch (err) {
      if (myGen !== connectGeneration || userRequestedDisconnect || isQuitting) {
        await singboxEngine.stop().catch(() => {});
        await openvpnEngine.stop().catch(() => {});
        await proxyManager.disableSystemProxy().catch(() => {});
        return { ok: false, cancelled: true };
      }
      appendLog(`Connection failed: ${err.message}`);
      await cleanupConnection('error', err.message);
      return { ok: false, error: err.message };
    }
  });
}

async function disconnectFlow() {
  appendLog('Disconnecting VPN...');
  userRequestedDisconnect = true;
  connectGeneration += 1;
  return enqueueConnectionOp(async () => {
    await cleanupConnection('disconnected', null);
    await flushWindowsDns();
    vpnState.directIp = await fetchDirectIp().catch(() => vpnState.directIp);
    broadcastStatus();
    return { ok: true, state: { ...vpnState } };
  });
}

async function shutdownAll() {
  userRequestedDisconnect = true;
  await cleanupConnection('disconnected', null);
  await singboxEngine.shutdownHelper().catch(() => {});
}

function createWindow() {
  const windowIcon = fs.existsSync(ICON_PATH) ? ICON_PATH : createTrayIcon();
  mainWindow = new BrowserWindow({
    width: 940,
    height: 630,
    minWidth: 880,
    minHeight: 590,
    frame: false,
    resizable: true,
    backgroundColor: '#FFFFFF',
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(ROOT_DIR, 'src/renderer/index.html'));

  mainWindow.on('close', (e) => {
    if (!isQuitting && settings.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

app.whenReady().then(async () => {
  await proxyManager.recoverStaleProxyOnStartup();
  await singboxEngine.stop().catch(() => {});
  await openvpnEngine.stop().catch(() => {});

  tray = new Tray(createTrayIcon());
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  updateTrayMenu();
  createWindow();

  // Background initial lookups
  fetchDirectIp()
    .then((info) => {
      vpnState.directIp = info;
      broadcastStatus();
    })
    .catch(() => {});
});

app.on('before-quit', async (e) => {
  if (!isQuitting) {
    e.preventDefault();
    isQuitting = true;
    await shutdownAll();
    app.quit();
  }
});

app.on('window-all-closed', async () => {
  if (!settings.minimizeToTray || isQuitting) {
    isQuitting = true;
    await shutdownAll();
    app.quit();
  }
});

// IPC Handlers
ipcMain.handle('vpn:get-initial-state', async () => {
  const [countries, elevated, zeroUac] = await Promise.all([
    nodeManager.refreshCatalog(false).catch(() => []),
    isProcessElevated(),
    singboxEngine.elevatedClient.isScheduledTaskInstalled(),
  ]);
  if (!vpnState.directIp) {
    vpnState.directIp = await fetchDirectIp().catch(() => null);
  }
  return {
    state: { ...vpnState },
    settings: { ...settings },
    countries,
    customNodes: nodeManager.getCustomNodes(),
    logs: [...logsBuffer],
    capabilities: {
      isElevated: elevated,
      zeroUacReady: elevated || zeroUac,
      openVpnAvailable: openvpnEngine.isAvailable(),
      singboxAvailable: fs.existsSync(path.join(BIN_DIR, 'sing-box.exe')),
      wintunAvailable: fs.existsSync(path.join(BIN_DIR, 'wintun.dll')),
    },
  };
});

ipcMain.handle('vpn:refresh-countries', async () => {
  const countries = await nodeManager.refreshCatalog(true);
  appendLog(`Refreshed free VPN catalog: ${countries.length} countries available.`);
  return { countries };
});

ipcMain.handle('vpn:get-country-nodes', async (_evt, code, engineFilter = 'all') => {
  const nodes = await nodeManager.getNodesForCountry(code, { engineFilter });
  return { nodes: nodes.slice(0, 120) };
});

ipcMain.handle('vpn:connect', async (_evt, opts) => {
  return await connectFlow(opts || {});
});

ipcMain.handle('vpn:disconnect', async () => {
  return await disconnectFlow();
});

ipcMain.handle('vpn:switch-node', async (_evt, nodeId) => {
  if (vpnState.status !== 'connected' || vpnState.activeEngine !== 'singbox') {
    return await connectFlow({ countryCode: settings.selectedCountry, nodeId });
  }
  const nodes = await nodeManager.getNodesForCountry(vpnState.activeCountry);
  const target = nodes.find((n) => n.id === nodeId);
  if (!target || !target.outbound?.tag) {
    return await connectFlow({ countryCode: vpnState.activeCountry, nodeId });
  }
  try {
    await singboxEngine.selectNode(target.outbound.tag);
    await flushWindowsDns();
    const ipInfo = await fetchIpViaHttpProxy('127.0.0.1', singboxEngine.mixedPort, 5500);
    vpnState.activeNodeName = target.name;
    vpnState.activeNodeId = target.id;
    vpnState.exitIp = ipInfo;
    appendLog(`Switched node to ${target.name} -> ${ipInfo.ip} (${ipInfo.countryName || ipInfo.countryCode})`);
    broadcastStatus();
    return { ok: true, state: { ...vpnState } };
  } catch {
    return await connectFlow({ countryCode: vpnState.activeCountry, nodeId });
  }
});

ipcMain.handle('vpn:check-ip', async () => {
  if (vpnState.status === 'connected' && vpnState.activeEngine === 'singbox') {
    const exitIp = await fetchIpViaHttpProxy('127.0.0.1', singboxEngine.mixedPort, 6000);
    vpnState.exitIp = exitIp;
    broadcastStatus();
    return { ipInfo: exitIp };
  }
  const ipInfo = await fetchDirectIp();
  if (vpnState.status === 'connected') vpnState.exitIp = ipInfo;
  else vpnState.directIp = ipInfo;
  broadcastStatus();
  return { ipInfo };
});

ipcMain.handle('vpn:import-custom', async (_evt, rawText, countryCode) => {
  const added = await nodeManager.importCustomText(rawText, countryCode);
  const countries = nodeManager.getCountrySummaryList();
  appendLog(`Imported ${added.length} custom node(s) into ${countryCode}.`);
  return { added, customNodes: nodeManager.getCustomNodes(), countries };
});

ipcMain.handle('vpn:remove-custom', async (_evt, nodeId) => {
  nodeManager.removeCustomNode(nodeId);
  return {
    customNodes: nodeManager.getCustomNodes(),
    countries: nodeManager.getCountrySummaryList(),
  };
});

ipcMain.handle('vpn:update-settings', async (_evt, partial) => {
  settings = { ...settings, ...partial };
  saveSettings(settings);
  return { settings };
});

ipcMain.handle('vpn:clear-logs', async () => {
  logsBuffer.length = 0;
  return { ok: true };
});

ipcMain.handle('win:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle('win:close', () => {
  if (mainWindow) mainWindow.close();
});
