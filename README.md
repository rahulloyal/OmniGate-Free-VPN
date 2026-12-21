<div align="center">
  <img src="assets/icon.png" alt="OmniGate VPN Logo" width="110" />
  <h1>OmniGate VPN</h1>
  <p><strong>Unlimited Free Multi-Country Windows Desktop VPN powered by sing-box &amp; OpenVPN</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20(x64)-0078D6?style=for-the-badge&logo=windows" alt="Platform Windows" />
    <img src="https://img.shields.io/badge/Electron-45.6-47848F?style=for-the-badge&logo=electron&logoColor=white" alt="Electron" />
    <img src="https://img.shields.io/badge/Core-sing--box%201.14.8-185ADB?style=for-the-badge" alt="sing-box" />
    <img src="https://img.shields.io/badge/Fallback-OpenVPN%202.6-EA7E20?style=for-the-badge&logo=openvpn&logoColor=white" alt="OpenVPN" />
    <img src="https://img.shields.io/badge/License-MIT-22C55E?style=for-the-badge" alt="MIT License" />
  </p>
</div>

---

## Overview

**OmniGate VPN** is an open-source, zero-cap desktop VPN client for Windows built with **Electron**, **sing-box**, **Wintun**, and **OpenVPN**. It aggregates live free VPN nodes across dozens of countries, probes them for low latency, verifies actual exit IP geolocation before marking a tunnel as connected, and routes either your entire Windows network (**Full TUN Mode**) or proxy-aware apps (**System Proxy Mode**) with no login, subscription, or bandwidth limit.

---

## Key Features

- **Dual Routing Modes**
  - **Full VPN (TUN Mode)**: Creates a system-wide `OmniGateTUN` virtual adapter via **Wintun** (`gvisor` stack, MTU `1420`, `auto_route`) so every Windows app, terminal, and game routes through the tunnel.
  - **System Proxy Mode (Zero UAC)**: Exposes a local `mixed` HTTP/SOCKS5 inbound on `127.0.0.1:10808` and configures Windows `WinINet` proxy settings with automatic backup and crash recovery.
- **Zero-UAC Background Helper (`OmniGateHelper.cs`)**
  - On first TUN connection, registers a highest-privilege Windows Scheduled Task (`OmniGateVPNCore`) once.
  - Subsequent connections run silently with **zero UAC prompts**, authenticated via a local 48-character hex `X-Auth-Token` (`helper-token.txt`) and strict orphan process cleanup.
- **Multi-Protocol Core & Custom Imports**
  - Supports **VLESS** (Reality, TLS, WS, gRPC, HTTP, HTTPUpgrade), **VMess**, **Trojan**, **Shadowsocks**, **Hysteria2** (`hy2://`), **TUIC**, and **OpenVPN** (`.ovpn`).
  - Paste individual share links, Base64 subscriptions, `.ovpn` profiles, or `https://` subscription URLs directly in the **Control Center**.
- **Automatic Node Probing & Country Verification**
  - Probes candidate servers in parallel via TCP latency checks and `sing-box` Clash API delay tests (`127.0.0.1:19090`).
  - Verifies the live exit IP and country code through the tunnel before reporting **Connected**, skipping mismatched relays automatically.
  - Falls back from `sing-box` to **OpenVPN** (VPNGate) in `Auto` mode and auto-reconnects (up to 4 attempts) if a tunnel drops unexpectedly.
- **DNS & Leak Protection**
  - Routes DNS inside the tunnel (`hijack-dns`) using **Cloudflare (`1.1.1.1`)**, **Google (`8.8.8.8`)**, or **Quad9 (`9.9.9.9`)**, while keeping local suffixes (`.local`, `.lan`, `.home.arpa`, `.internal`) on local DNS.
  - Includes IPv6 leak guard (`ipv4_only` DNS strategy + TUN IPv6 ULA address) and optional **LAN Bypass** & **Strict Tunnel Routing (Kill Switch)**.
- **Clean 3-Tab Desktop UI & System Tray**
  - **VPN**: Animated shield status, session timer, live download/upload speed & byte counter, exit IP + country flag, and searchable country drawer.
  - **Control Center**: Inspect country servers, hot-switch active `sing-box` nodes without dropping the tunnel, manage custom configs, and view live engine logs.
  - **Settings**: Switch TUN/Proxy mode, engine preference, DNS provider, LAN bypass, Kill Switch, Minimize-to-Tray, and check system diagnostics.

---

## How It Works (Architecture)

```mermaid
flowchart TD
    UI["Electron Renderer UI (src/renderer)"] -->|IPC via preload.js| Main["Electron Main Process (src/main/main.js)"]
    Main --> NM["NodeManager (src/main/nodeManager.js)"]
    NM -->|Fetch & Cache| Feeds["Au1rxx / SoliSpirit / VPNGate / Custom URIs"]
    NM --> Parser["URI Parser (src/shared/uriParser.js)"]

    Main --> SB["SingboxEngine (src/main/singboxEngine.js)"]
    Main --> OV["OpenVpnEngine (src/main/openvpnEngine.js)"]
    Main --> Proxy["WindowsProxyManager (src/main/windowsProxy.js)"]

    SB -->|"TUN Mode (Non-Elevated)"| Helper["omnigate-helper.exe (Scheduled Task: OmniGateVPNCore)"]
    OV -->|"Elevated Spawn"| Helper
    Helper -->|X-Auth-Token over 127.0.0.1| Core["sing-box.exe + wintun.dll / openvpn.exe"]

    SB -->|"Clash API (127.0.0.1:19090)"| Traffic["Live Speed WebSocket & Delay Probe"]
    SB -->|"Mixed Proxy (127.0.0.1:10808)"| IPCheck["Exit IP & Country Verification (ipChecker.js)"]
```

### Connection Lifecycle
1. **Catalog Sync**: On launch, `NodeManager` loads country counts from `Au1rxx` (`manifest.json`), `VPNGate` CSV (`vpngate.net/api/iphone/`), `SoliSpirit` fallback lists, and any user-imported nodes, caching feeds under `%LOCALAPPDATA%\OmniGateVPN\cache`.
2. **Pre-Flight Probe**: When you click **Connect**, `NodeManager.probeBestNodes()` deduplicates endpoints and runs parallel TCP latency probes to shortlist the fastest live relays.
3. **Config Generation & Validation**: `buildSingboxConfig()` builds a validated `singbox-active.json` (with `tun-in` and/or `mixed-in`, DNS hijack, LAN bypass, and `urltest`/`selector` outbounds) and runs `sing-box.exe check` before starting.
4. **Privilege Handling**:
   - In **System Proxy** mode, `sing-box.exe` spawns directly as a standard user process and `WindowsProxyManager` updates `HKCU\...\Internet Settings` (backing up your prior proxy config to `proxy-backup.json`).
   - In **Full VPN (TUN)** mode, `ElevatedClient` starts `omnigate-helper.exe` via the `OmniGateVPNCore` Scheduled Task (registering it via a one-time UAC prompt if not yet installed) to create the `OmniGateTUN` interface via `wintun.dll`.
5. **Exit IP Verification**: `verifyAndSelectWorkingNode()` tests candidate delays via the local Clash API, routes IP checks through the tunnel, verifies that the exit IP matches your selected country, flushes Windows DNS (`ipconfig /flushdns`), and streams live traffic stats over WebSocket.

---

## Project Structure

```text
OmniGate-Free-VPN/
├── assets/
│   ├── icon.ico                  # Windows app & installer icon
│   └── icon.png                  # App logo & tray icon
├── bin/
│   ├── .gitkeep                  # Runtime binaries placed here via `npm run setup`
│   ├── sing-box.exe              # (Fetched) sing-box core v1.14.8
│   ├── wintun.dll                # (Fetched) Wintun 0.14.1 TUN driver
│   └── omnigate-helper.exe       # (Compiled) Elevated daemon from OmniGateHelper.cs
├── scripts/
│   └── setup-bins.ps1            # Auto-downloads sing-box + wintun and compiles helper
├── src/
│   ├── helper/
│   │   └── OmniGateHelper.cs     # C# localhost HTTP daemon for Zero-UAC TUN/OpenVPN
│   ├── main/
│   │   ├── main.js               # Electron lifecycle, tray, IPC, auto-reconnect
│   │   ├── nodeManager.js        # Feed fetching, VPNGate CSV parser, caching, probing
│   │   ├── singboxEngine.js      # Config builder, Clash API control, ElevatedClient
│   │   ├── openvpnEngine.js      # .ovpn sanitizer, OpenVPN 2.6 management interface
│   │   ├── windowsProxy.js       # WinINet registry proxy manager & crash recovery
│   │   ├── ipChecker.js          # Direct & proxied public IP/country verification
│   │   ├── elevatedRunner.js     # Standalone Node elevated runner helper
│   │   └── preload.js            # Secure contextBridge IPC API (window.vpnApi)
│   ├── renderer/
│   │   ├── index.html            # 3-tab app shell & locations drawer
│   │   ├── styles.css            # Light modern UI styles
│   │   └── app.js                # Renderer state, events, live charts/logs
│   └── shared/
│       ├── countries.js          # ISO country metadata & alias normalizer
│       └── uriParser.js          # VLESS/VMess/Trojan/SS/Hy2/TUIC & Base64 parser
├── tests/
│   ├── configBuilder.test.js     # sing-box config check, IPv6 guard, country verification
│   ├── helper.test.js            # omnigate-helper.exe lifecycle & orphan cleanup
│   ├── nodeManager.test.js       # Country aliases & VPNGate CSV parser tests
│   └── uriParser.test.js         # Protocol URI & Base64 subscription tests
├── LaunchVPN.bat                 # Quick Windows launcher script
├── package.json
├── package-lock.json
└── LICENSE
```

> **Note on excluded folders**: `node_modules/`, `dist/`, and large third-party binaries (`bin/*.exe`, `bin/*.dll`) are intentionally excluded via `.gitignore` to keep the repository lightweight and clean.

---

## Getting Started (For Developers & Contributors)

### Prerequisites
- **OS**: Windows 10 or Windows 11 (64-bit)
- **Node.js**: v20+ (developed with Node v24)
- **Optional**: [OpenVPN 2.6+](https://openvpn.net/community-downloads/) installed at `C:\Program Files\OpenVPN\bin\openvpn.exe` if you want to use VPNGate / `.ovpn` OpenVPN fallback relays.

### 1. Clone & Install Dependencies

```powershell
git clone https://github.com/rahulloyal/OmniGate-Free-VPN.git
cd OmniGate-Free-VPN
npm install
```

### 2. Fetch Runtime Binaries (`sing-box`, `wintun`, `omnigate-helper`)

Run the included setup script to automatically download official `sing-box` (`v1.14.8`), `wintun.dll` (`0.14.1`), and compile `src/helper/OmniGateHelper.cs` using Windows' built-in `.NET Framework` compiler (`csc.exe`):

```powershell
npm run setup
```

*(Prefer manual setup? Place `sing-box.exe` and `wintun.dll` inside `bin/`, and run `npm run build:helper`.)*

### 3. Run the App

```powershell
npm start
```

Or double-click `LaunchVPN.bat` from Explorer.

---

## Running Tests

OmniGate VPN includes unit & integration tests using Node's built-in test runner (`node --test`). These tests validate URI parsing, country normalization, `sing-box` config generation, and the helper daemon without opening a live VPN tunnel:

```powershell
npm test
```

---

## Building Windows Installer / Portable `.exe`

Package the app into an NSIS installer and standalone portable executable using `electron-builder`:

```powershell
npm run build
```

Build artifacts are generated inside `dist/`:
- `OmniGate VPN Setup <version>.exe` (NSIS Installer)
- `OmniGate VPN <version>.exe` (Portable executable)

---

## End-User Usage Notes

- **First-Time Full TUN Mode**: Windows will prompt once for Administrator approval to register the `OmniGateVPNCore` Scheduled Task. Every connection afterward works with zero UAC popups.
- **No-Admin Alternative**: Switch **System Routing Mode** to **System Proxy (No UAC)** in **Settings** to route browsers and proxy-aware apps without Administrator privileges.
- **App Data Location**: Settings, cached server lists, custom nodes, and helper auth tokens are stored locally in `%LOCALAPPDATA%\OmniGateVPN`.

---

## Disclaimer

OmniGate VPN aggregates publicly available community VPN/proxy relays (such as VPNGate and public V2Ray/sing-box feeds) for privacy testing, educational use, and bypassing basic network restrictions. Public free nodes are operated by third-party volunteers; do not transmit unencrypted sensitive credentials over untrusted public relays, and always comply with your local laws.

---

## License

Licensed under the [MIT License](LICENSE).
