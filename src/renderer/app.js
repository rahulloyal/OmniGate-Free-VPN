'use strict';

const flagPath = (code) => {
  const c = (code || '').toLowerCase();
  if (!c || c === 'un' || c === 'cu') return '../../node_modules/flag-icons/flags/1x1/un.svg';
  return `../../node_modules/flag-icons/flags/1x1/${c}.svg`;
};

const appState = {
  vpn: {
    status: 'disconnected',
    error: null,
    connectedAt: null,
    activeEngine: null,
    activeCountry: 'US',
    activeNodeName: null,
    activeNodeId: null,
    directIp: null,
    exitIp: null,
    totalUpBytes: 0,
    totalDownBytes: 0,
    upBps: 0,
    downBps: 0,
  },
  settings: {
    selectedCountry: 'US',
    tunnelMode: 'tun',
    enginePreference: 'auto',
    dnsServer: '1.1.1.1',
    bypassLan: true,
    killSwitch: false,
    minimizeToTray: false,
  },
  countries: [],
  customNodes: [],
  capabilities: {},
  filterMode: 'all', // 'all' | 'singbox' | 'openvpn'
  searchQuery: '',
};

let timerInterval = null;

// Elements
const els = {
  navItems: document.querySelectorAll('.nav-item'),
  tabPanels: document.querySelectorAll('.tab-panel'),
  navStatusDot: document.getElementById('nav-status-dot'),
  shieldContainer: document.getElementById('shield-container'),
  connectBtn: document.getElementById('connect-btn'),
  timerDisplay: document.getElementById('timer-display'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  ipRow: document.getElementById('ip-row'),
  ipFlag: document.getElementById('ip-flag'),
  ipAddress: document.getElementById('ip-address'),
  liveStatsPill: document.getElementById('live-stats-pill'),
  statDown: document.getElementById('stat-down'),
  statUp: document.getElementById('stat-up'),
  statTotal: document.getElementById('stat-total'),
  selectedCountryPill: document.getElementById('selected-country-pill'),
  pillFlag: document.getElementById('pill-flag'),
  pillName: document.getElementById('pill-name'),
  pillModeBadge: document.getElementById('pill-mode-badge'),
  errorBanner: document.getElementById('error-banner'),
  countrySearch: document.getElementById('country-search'),
  filterChips: document.querySelectorAll('.filter-chip'),
  locationsList: document.getElementById('locations-list'),
  btnRefreshCatalog: document.getElementById('btn-refresh-catalog'),
  btnMin: document.getElementById('btn-min'),
  btnClose: document.getElementById('btn-close'),

  // Control tab
  ctrlEngine: document.getElementById('ctrl-engine'),
  ctrlNode: document.getElementById('ctrl-node'),
  ctrlDownTotal: document.getElementById('ctrl-down-total'),
  ctrlDownSpeed: document.getElementById('ctrl-down-speed'),
  ctrlUpTotal: document.getElementById('ctrl-up-total'),
  ctrlUpSpeed: document.getElementById('ctrl-up-speed'),
  ctrlCountryTitle: document.getElementById('ctrl-country-title'),
  ctrlNodeList: document.getElementById('ctrl-node-list'),
  btnReloadNodes: document.getElementById('btn-reload-nodes'),
  importTextarea: document.getElementById('import-textarea'),
  importCountrySelect: document.getElementById('import-country-select'),
  btnImportCustom: document.getElementById('btn-import-custom'),
  customNodesList: document.getElementById('custom-nodes-list'),
  logConsole: document.getElementById('log-console'),
  btnClearLogs: document.getElementById('btn-clear-logs'),

  // Settings tab
  setTunnelMode: document.getElementById('set-tunnel-mode'),
  setEnginePref: document.getElementById('set-engine-pref'),
  setDns: document.getElementById('set-dns'),
  setBypassLan: document.getElementById('set-bypass-lan'),
  setKillSwitch: document.getElementById('set-kill-switch'),
  setTray: document.getElementById('set-tray'),
  diagGrid: document.getElementById('diag-grid'),
};

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatRate(bps) {
  if (!bps || bps < 1024) return `${Math.round(bps || 0)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatBytesMB(bytes) {
  const mb = (bytes || 0) / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function getSelectedCountryObj() {
  const code = appState.settings.selectedCountry || 'US';
  return appState.countries.find((c) => c.code === code) || { code, name: code };
}

function renderStatus() {
  const { status, error, connectedAt, directIp, exitIp, activeEngine, activeNodeName, activeCountry } = appState.vpn;

  els.shieldContainer.classList.remove('disconnected', 'connecting', 'connected');
  els.shieldContainer.classList.add(status === 'error' ? 'disconnected' : status);

  els.navStatusDot.className = `nav-status-dot ${status === 'error' ? 'disconnected' : status}`;
  els.statusDot.className = `status-dot ${status === 'error' ? 'disconnected' : status}`;

  const selCountry = getSelectedCountryObj();
  const activeCountryObj = appState.countries.find((c) => c.code === activeCountry) || selCountry;
  if (status === 'connected') {
    els.statusText.textContent = 'Connected';
    els.timerDisplay.classList.add('active');
    els.liveStatsPill.classList.add('visible');
  } else if (status === 'connecting') {
    els.statusText.textContent = `Connecting to ${activeCountryObj.name}...`;
    els.timerDisplay.classList.remove('active');
    els.liveStatsPill.classList.remove('visible');
  } else {
    els.statusText.textContent = 'Not connected';
    els.timerDisplay.classList.remove('active');
    els.timerDisplay.textContent = '00:00:00';
    els.liveStatsPill.classList.remove('visible');
  }

  // Timer loop
  clearInterval(timerInterval);
  if (status === 'connected' && connectedAt) {
    const updateClock = () => {
      els.timerDisplay.textContent = formatDuration(Date.now() - connectedAt);
    };
    updateClock();
    timerInterval = setInterval(updateClock, 1000);
  }

  // IP display
  if (status === 'connecting') {
    els.ipAddress.textContent = `Verifying ${activeCountryObj.name} server...`;
    els.ipFlag.src = flagPath(activeCountryObj.code);
    els.ipFlag.classList.add('visible');
  } else {
    const ipToShow = status === 'connected' && exitIp ? exitIp : directIp;
    if (ipToShow && ipToShow.ip) {
      const countryLabel = ipToShow.countryName && ipToShow.countryName !== 'Unknown'
        ? ` • ${ipToShow.countryName}`
        : '';
      els.ipAddress.textContent = `${ipToShow.ip}${countryLabel}`;
      const cc = ipToShow.countryCode && ipToShow.countryCode !== 'UN'
        ? ipToShow.countryCode
        : (status === 'connected' ? activeCountry : 'UN');
      els.ipFlag.src = flagPath(cc);
      els.ipFlag.classList.add('visible');
    } else {
      els.ipAddress.textContent = 'Detecting IP...';
      els.ipFlag.classList.remove('visible');
    }
  }

  // Selected Country Pill
  const pillCountryCode = (status === 'connected' || status === 'connecting') ? activeCountry : selCountry.code;
  const pillCountry = appState.countries.find((c) => c.code === pillCountryCode) || selCountry;
  els.pillFlag.src = flagPath(pillCountry.code);
  els.pillName.textContent = pillCountry.name;
  els.pillModeBadge.textContent = appState.settings.tunnelMode === 'tun' ? 'TUN' : 'PROXY';

  // Error banner
  if (error) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = error;
  } else {
    els.errorBanner.hidden = true;
    els.errorBanner.textContent = '';
  }

  // Control Center cards
  els.ctrlEngine.textContent = activeEngine ? activeEngine.toUpperCase() : 'Standby';
  els.ctrlNode.textContent = activeNodeName || 'No active node';
  els.ctrlCountryTitle.textContent = selCountry.name;
}

function renderTraffic(t) {
  const upBps = t?.upBps ?? appState.vpn.upBps ?? 0;
  const downBps = t?.downBps ?? appState.vpn.downBps ?? 0;
  const totalUp = t?.totalUpBytes ?? appState.vpn.totalUpBytes ?? 0;
  const totalDown = t?.totalDownBytes ?? appState.vpn.totalDownBytes ?? 0;

  els.statDown.textContent = `↓ ${formatRate(downBps)}`;
  els.statUp.textContent = `↑ ${formatRate(upBps)}`;
  els.statTotal.textContent = `${formatBytesMB(totalUp + totalDown)} / ∞`;

  els.ctrlDownTotal.textContent = formatBytesMB(totalDown);
  els.ctrlDownSpeed.textContent = formatRate(downBps);
  els.ctrlUpTotal.textContent = formatBytesMB(totalUp);
  els.ctrlUpSpeed.textContent = formatRate(upBps);
}

function renderCountries() {
  const query = appState.searchQuery.trim().toLowerCase();
  const filter = appState.filterMode;
  const selectedCode = appState.settings.selectedCountry;

  const filtered = appState.countries.filter((c) => {
    if (filter === 'singbox' && c.singboxCount === 0 && c.customCount === 0) return false;
    if (filter === 'openvpn' && c.openvpnCount === 0) return false;
    if (!query) return true;
    return c.name.toLowerCase().includes(query) || c.code.toLowerCase().includes(query);
  });

  if (filtered.length === 0) {
    els.locationsList.innerHTML = '<div class="empty-msg">No matching countries found.</div>';
    return;
  }

  const topList = filtered
    .filter((c) => c.isTop)
    .sort((a, b) => a.topOrder - b.topOrder);
  const allList = filtered;

  const makeRow = (c) => {
    const isSelected = c.code === selectedCode;
    const protoText = c.protocols.join(' • ');
    return `
      <button class="country-row ${isSelected ? 'selected' : ''}" data-code="${c.code}">
        <img class="country-flag" src="${flagPath(c.code)}" alt="${c.code}" loading="lazy" />
        <div class="country-meta">
          <span class="country-name">${c.name}</span>
          <span class="country-sub">${c.totalNodes} free servers • ${protoText}</span>
        </div>
        ${isSelected ? `
          <span class="country-check" title="Selected">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </span>` : ''}
      </button>
    `;
  };

  let html = '';
  if (topList.length > 0 && !query) {
    html += `<div class="location-section-title">Top Locations</div>`;
    html += topList.map(makeRow).join('');
  }
  html += `<div class="location-section-title">${query ? 'Search Results' : 'All Locations'}</div>`;
  html += allList.map(makeRow).join('');

  els.locationsList.innerHTML = html;

  // Populate custom import country dropdown
  const currentImportVal = els.importCountrySelect.value || selectedCode || 'US';
  els.importCountrySelect.innerHTML = appState.countries
    .map((c) => `<option value="${c.code}" ${c.code === currentImportVal ? 'selected' : ''}>${c.name} (${c.code})</option>`)
    .join('') + `<option value="CU">Custom / Imported (CU)</option>`;
}

async function loadCountryNodesForControl() {
  const code = appState.settings.selectedCountry || 'US';
  els.ctrlNodeList.innerHTML = '<div class="empty-msg">Loading nodes...</div>';
  try {
    const { nodes } = await window.vpnApi.getCountryNodes(code, 'all');
    if (!nodes || nodes.length === 0) {
      els.ctrlNodeList.innerHTML = '<div class="empty-msg">No nodes cached for this country.</div>';
      return;
    }
    els.ctrlNodeList.innerHTML = nodes
      .slice(0, 60)
      .map((n) => {
        const isActive = appState.vpn.activeNodeId === n.id && appState.vpn.status === 'connected';
        return `
          <div class="node-item ${isActive ? 'active' : ''}">
            <div class="node-info">
              <div class="node-title">${n.name}</div>
              <div class="node-sub">${n.engine.toUpperCase()} • ${n.protocol.toUpperCase()} • Source: ${n.source}</div>
            </div>
            <button class="btn-secondary btn-sm btn-use-node" data-node-id="${n.id}">
              ${isActive ? 'Active' : 'Use'}
            </button>
          </div>
        `;
      })
      .join('');
  } catch (err) {
    els.ctrlNodeList.innerHTML = `<div class="empty-msg">Error loading nodes: ${err.message}</div>`;
  }
}

function renderCustomNodes() {
  if (!appState.customNodes || appState.customNodes.length === 0) {
    els.customNodesList.innerHTML = '';
    return;
  }
  els.customNodesList.innerHTML = appState.customNodes
    .map(
      (n) => `
      <div class="node-item">
        <div class="node-info">
          <div class="node-title">[${n.countryCode}] ${n.name}</div>
          <div class="node-sub">${n.protocol.toUpperCase()} • ${n.server}:${n.server_port}</div>
        </div>
        <button class="btn-secondary btn-sm btn-del-custom" data-id="${n.id}">Remove</button>
      </div>
    `
    )
    .join('');
}

function renderSettingsAndDiag() {
  els.setTunnelMode.value = appState.settings.tunnelMode;
  els.setEnginePref.value = appState.settings.enginePreference;
  els.setDns.value = appState.settings.dnsServer;
  els.setBypassLan.checked = !!appState.settings.bypassLan;
  els.setKillSwitch.checked = !!appState.settings.killSwitch;
  els.setTray.checked = !!appState.settings.minimizeToTray;

  const caps = appState.capabilities || {};
  const chip = (label, ok) => `
    <div class="diag-chip">
      <span>${label}</span>
      <span class="${ok ? 'diag-ok' : 'diag-no'}">${ok ? 'Ready' : 'Standard'}</span>
    </div>
  `;
  els.diagGrid.innerHTML =
    chip('sing-box Engine', caps.singboxAvailable) +
    chip('Wintun TUN Driver', caps.wintunAvailable) +
    chip('OpenVPN 2.6', caps.openVpnAvailable) +
    chip('Zero-UAC Service', caps.zeroUacReady);
}

function appendLogLine(line) {
  els.logConsole.textContent += (els.logConsole.textContent ? '\n' : '') + line;
  els.logConsole.scrollTop = els.logConsole.scrollHeight;
}

// Event Wiring
els.navItems.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    els.navItems.forEach((b) => b.classList.toggle('active', b === btn));
    els.tabPanels.forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    if (tab === 'control') loadCountryNodesForControl();
  });
});

els.connectBtn.addEventListener('click', async () => {
  if (appState.vpn.status === 'connected' || appState.vpn.status === 'connecting') {
    await window.vpnApi.disconnect();
  } else {
    await window.vpnApi.connect({ countryCode: appState.settings.selectedCountry });
  }
});

els.locationsList.addEventListener('click', async (e) => {
  const row = e.target.closest('.country-row');
  if (!row) return;
  const code = row.dataset.code;
  appState.settings.selectedCountry = code;
  await window.vpnApi.updateSettings({ selectedCountry: code });
  renderCountries();
  renderStatus();

  if (document.getElementById('tab-control').classList.contains('active')) {
    loadCountryNodesForControl();
  }
  if ((appState.vpn.status === 'connected' || appState.vpn.status === 'connecting') && appState.vpn.activeCountry !== code) {
    await window.vpnApi.connect({ countryCode: code });
  }
});

els.selectedCountryPill.addEventListener('click', () => {
  els.countrySearch.focus();
});

els.countrySearch.addEventListener('input', (e) => {
  appState.searchQuery = e.target.value;
  renderCountries();
});

els.filterChips.forEach((chip) => {
  chip.addEventListener('click', () => {
    appState.filterMode = chip.dataset.filter;
    els.filterChips.forEach((c) => c.classList.toggle('active', c === chip));
    renderCountries();
  });
});

els.btnRefreshCatalog.addEventListener('click', async () => {
  els.btnRefreshCatalog.disabled = true;
  els.btnRefreshCatalog.textContent = 'Refreshing...';
  try {
    const { countries } = await window.vpnApi.refreshCountries();
    appState.countries = countries;
    renderCountries();
  } finally {
    els.btnRefreshCatalog.disabled = false;
    els.btnRefreshCatalog.textContent = 'Refresh Free Nodes';
  }
});

els.ipRow.addEventListener('click', async () => {
  els.ipAddress.textContent = 'Checking IP...';
  await window.vpnApi.checkIpNow().catch(() => {});
});

els.btnReloadNodes.addEventListener('click', loadCountryNodesForControl);

els.ctrlNodeList.addEventListener('click', async (e) => {
  const btn = e.target.closest('.btn-use-node');
  if (!btn) return;
  const nodeId = btn.dataset.nodeId;
  await window.vpnApi.switchNode(nodeId);
  loadCountryNodesForControl();
});

els.btnImportCustom.addEventListener('click', async () => {
  const raw = els.importTextarea.value.trim();
  if (!raw) return;
  els.btnImportCustom.disabled = true;
  try {
    const res = await window.vpnApi.importCustom(raw, els.importCountrySelect.value || 'CU');
    appState.customNodes = res.customNodes;
    appState.countries = res.countries;
    els.importTextarea.value = '';
    renderCustomNodes();
    renderCountries();
    loadCountryNodesForControl();
  } catch (err) {
    alert(`Import failed: ${err.message}`);
  } finally {
    els.btnImportCustom.disabled = false;
  }
});

els.customNodesList.addEventListener('click', async (e) => {
  const btn = e.target.closest('.btn-del-custom');
  if (!btn) return;
  const res = await window.vpnApi.removeCustomNode(btn.dataset.id);
  appState.customNodes = res.customNodes;
  appState.countries = res.countries;
  renderCustomNodes();
  renderCountries();
});

els.btnClearLogs.addEventListener('click', async () => {
  await window.vpnApi.clearLogs();
  els.logConsole.textContent = '';
});

// Settings updates
const bindSetting = (el, key, isCheckbox = false) => {
  el.addEventListener('change', async () => {
    const val = isCheckbox ? el.checked : el.value;
    appState.settings[key] = val;
    await window.vpnApi.updateSettings({ [key]: val });
    renderStatus();
  });
};
bindSetting(els.setTunnelMode, 'tunnelMode');
bindSetting(els.setEnginePref, 'enginePreference');
bindSetting(els.setDns, 'dnsServer');
bindSetting(els.setBypassLan, 'bypassLan', true);
bindSetting(els.setKillSwitch, 'killSwitch', true);
bindSetting(els.setTray, 'minimizeToTray', true);

els.btnMin.addEventListener('click', () => window.vpnApi.windowMinimize());
els.btnClose.addEventListener('click', () => window.vpnApi.windowClose());

// Subscribe to main process events
window.vpnApi.onStatus((newStatus) => {
  appState.vpn = newStatus;
  renderStatus();
});

window.vpnApi.onTraffic((t) => {
  renderTraffic(t);
});

window.vpnApi.onLog((line) => {
  appendLogLine(line);
});

// Bootstrap
(async () => {
  const init = await window.vpnApi.getInitialState();
  appState.vpn = init.state;
  appState.settings = init.settings;
  appState.countries = init.countries || [];
  appState.customNodes = init.customNodes || [];
  appState.capabilities = init.capabilities || {};

  renderCountries();
  renderStatus();
  renderTraffic();
  renderCustomNodes();
  renderSettingsAndDiag();
  (init.logs || []).forEach(appendLogLine);
})();
