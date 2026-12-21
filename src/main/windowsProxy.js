'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const INET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function isProcessElevated() {
  try {
    await execFileAsync('net', ['session']);
    return true;
  } catch {
    return false;
  }
}

async function regQueryValue(valueName) {
  try {
    const { stdout } = await execFileAsync('reg', ['query', INET_SETTINGS_KEY, '/v', valueName]);
    const match = stdout.match(new RegExp(`${valueName}\\s+REG_\\w+\\s+(.*)`));
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

async function notifyWinInetProxyChange() {
  // Refresh WinINet proxy settings so browsers (Edge, Chrome) pick up changes immediately
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinInet {
  [DllImport("wininet.dll", SetLastError = true)]
  public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
}
"@
[WinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
[WinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
`;
  await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript]).catch(() => {});
}

class WindowsProxyManager {
  constructor(stateDir) {
    this.backupFile = path.join(stateDir, 'proxy-backup.json');
  }

  async enableSystemProxy(host = '127.0.0.1', port = 10808) {
    if (!fs.existsSync(this.backupFile)) {
      const prevEnable = await regQueryValue('ProxyEnable');
      const prevServer = await regQueryValue('ProxyServer');
      const prevOverride = await regQueryValue('ProxyOverride');
      fs.writeFileSync(
        this.backupFile,
        JSON.stringify({ prevEnable, prevServer, prevOverride }),
        'utf8'
      );
    }

    const proxyAddr = `${host}:${port}`;
    const bypass = 'localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>';

    await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f']);
    await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', proxyAddr, '/f']);
    await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', bypass, '/f']);
    await notifyWinInetProxyChange();
  }

  async disableSystemProxy() {
    let backup = null;
    try {
      if (fs.existsSync(this.backupFile)) {
        backup = JSON.parse(fs.readFileSync(this.backupFile, 'utf8'));
      }
    } catch {
      backup = null;
    }

    if (backup) {
      const enableVal = backup.prevEnable === '0x1' ? '1' : '0';
      await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', enableVal, '/f']).catch(() => {});
      if (backup.prevServer) {
        await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', backup.prevServer, '/f']).catch(() => {});
      }
      if (backup.prevOverride) {
        await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', backup.prevOverride, '/f']).catch(() => {});
      }
      try {
        fs.unlinkSync(this.backupFile);
      } catch {
        // ignore
      }
    } else {
      const curServer = await regQueryValue('ProxyServer');
      if (curServer && curServer.startsWith('127.0.0.1:10808')) {
        await execFileAsync('reg', ['add', INET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f']).catch(() => {});
      }
    }

    await notifyWinInetProxyChange();
  }

  async recoverStaleProxyOnStartup() {
    const curServer = await regQueryValue('ProxyServer');
    if (fs.existsSync(this.backupFile) || (curServer && curServer.startsWith('127.0.0.1:10808'))) {
      await this.disableSystemProxy();
    }
  }
}

module.exports = {
  WindowsProxyManager,
  isProcessElevated,
  execFileAsync,
};
