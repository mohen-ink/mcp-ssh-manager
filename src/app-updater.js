/**
 * Self-contained desktop application updater for Tauri builds.
 *
 * - Reads OS system proxy (Windows Internet Settings registry, macOS scutil,
 *   or standard proxy environment variables) with an explicit "direct" mode.
 * - Checks GitHub Releases for newer semver tags, downloads the matching
 *   platform installer with progress events, verifies SHA-256 against
 *   SHA256SUMS, and launches the installer before quitting the host app.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync, spawn } from 'node:child_process';

const PREF_KEY = 'ssh-manager.update-network-mode';
const DEFAULT_OWNER = 'mohen-ink';
const DEFAULT_REPO = 'mcp-ssh-manager';
const MAX_REDIRECTS = 6;
const REQUEST_TIMEOUT_MS = 20000;

/**
 * @typedef {'system'|'direct'} UpdateNetworkMode
 * @typedef {{
 *   currentVersion: string,
 *   status: 'idle'|'checking'|'available'|'downloading'|'ready'|'error',
 *   version?: string,
 *   percent?: number,
 *   checkedAt?: string,
 *   error?: string,
 *   channel: 'stable'|'preview',
 *   networkMode: UpdateNetworkMode,
 *   detectedProxy: string|null,
 * }} UpdateSnapshot
 */

/**
 * Normalize a proxy string into a URL (e.g. "127.0.0.1:7897" -> "http://127.0.0.1:7897").
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
export function normalizeProxyUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  // Windows ProxyServer can be "http=127.0.0.1:7890;https=127.0.0.1:7890" or "socks=127.0.0.1:7891"
  if (candidate.includes('=')) {
    const entries = new Map();
    for (const part of candidate.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (val) entries.set(key, val);
    }
    if (entries.has('https')) candidate = entries.get('https');
    else if (entries.has('http')) candidate = entries.get('http');
    else if (entries.has('socks')) candidate = `socks5://${entries.get('socks').replace(/^socks5?:\/\//i, '')}`;
    else return null;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    if (!['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return null;
    return parsed.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}

/**
 * Detect system proxy on Windows, macOS, or via environment variables.
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {string|null}
 */
export function detectSystemProxy({ platform = process.platform, env = process.env } = {}) {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const found = normalizeProxyUrl(env[key]);
    if (found) return found;
  }

  if (platform === 'win32') {
    try {
      const out = execFileSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true },
      );
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
      if (!enabled) return null;
      const match = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      return match ? normalizeProxyUrl(match[1]) : null;
    } catch {
      return null;
    }
  }

  if (platform === 'darwin') {
    try {
      const out = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      });
      const read = key => {
        const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
        return m ? m[1].trim() : '';
      };
      if (read('HTTPSEnable') === '1' && read('HTTPSProxy') && read('HTTPSPort')) {
        return normalizeProxyUrl(`http://${read('HTTPSProxy')}:${read('HTTPSPort')}`);
      }
      if (read('HTTPEnable') === '1' && read('HTTPProxy') && read('HTTPPort')) {
        return normalizeProxyUrl(`http://${read('HTTPProxy')}:${read('HTTPPort')}`);
      }
      if (read('SOCKSEnable') === '1' && read('SOCKSProxy') && read('SOCKSPort')) {
        return normalizeProxyUrl(`socks5://${read('SOCKSProxy')}:${read('SOCKSPort')}`);
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Open a TCP tunnel to targetHost:targetPort through an HTTP CONNECT proxy.
 * @param {URL} proxyUrl
 * @param {string} targetHost
 * @param {number} targetPort
 * @returns {Promise<net.Socket>}
 */
function openHttpConnectTunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
    }
    const client = proxyUrl.protocol === 'https:' ? https : http;
    const req = client.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: REQUEST_TIMEOUT_MS,
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed (${res.statusCode})`));
        return;
      }
      resolve(socket);
    });
    req.once('timeout', () => {
      req.destroy(new Error('Proxy connection timed out'));
    });
    req.once('error', reject);
    req.end();
  });
}

/**
 * Open a TCP tunnel to targetHost:targetPort through a SOCKS5 proxy (no-auth or user/pass).
 * @param {URL} proxyUrl
 * @param {string} targetHost
 * @param {number} targetPort
 * @returns {Promise<net.Socket>}
 */
function openSocks5Tunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxyUrl.port) || 1080;
    const socket = net.connect({ host: proxyUrl.hostname, port: proxyPort });
    socket.setTimeout(REQUEST_TIMEOUT_MS);

    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);

    const fail = err => {
      socket.destroy();
      reject(err);
    };

    const sendConnect = () => {
      stage = 'connect';
      const hostBuf = Buffer.from(targetHost, 'utf8');
      const packet = Buffer.alloc(7 + hostBuf.length);
      packet[0] = 0x05; // VER
      packet[1] = 0x01; // CMD = CONNECT
      packet[2] = 0x00; // RSV
      packet[3] = 0x03; // ATYP = DOMAINNAME
      packet[4] = hostBuf.length;
      hostBuf.copy(packet, 5);
      packet.writeUInt16BE(targetPort, 5 + hostBuf.length);
      socket.write(packet);
    };

    socket.once('timeout', () => fail(new Error('SOCKS5 proxy timed out')));
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });

    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const [ver, method] = [buf[0], buf[1]];
        buf = buf.subarray(2);
        if (ver !== 0x05 || method === 0xff) return fail(new Error('SOCKS5 proxy rejected authentication'));
        if (method === 0x02) {
          stage = 'auth';
          const u = Buffer.from(decodeURIComponent(proxyUrl.username), 'utf8');
          const p = Buffer.from(decodeURIComponent(proxyUrl.password), 'utf8');
          const authPacket = Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
          socket.write(authPacket);
        } else {
          sendConnect();
        }
      } else if (stage === 'auth') {
        if (buf.length < 2) return;
        const status = buf[1];
        buf = buf.subarray(2);
        if (status !== 0x00) return fail(new Error('SOCKS5 authentication failed'));
        sendConnect();
      } else if (stage === 'connect') {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error(`SOCKS5 connect failed (code ${buf[1]})`));
        const atyp = buf[3];
        let needed = 4;
        if (atyp === 0x01) needed += 4 + 2;
        else if (atyp === 0x04) needed += 16 + 2;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          needed += 1 + buf[4] + 2;
        } else {
          return fail(new Error('SOCKS5 unknown address type'));
        }
        if (buf.length < needed) return;
        socket.removeListener('data', onData);
        socket.removeListener('error', fail);
        socket.setTimeout(0);
        resolve(socket);
      }
    };
    socket.on('data', onData);
  });
}

/**
 * Perform an HTTP/HTTPS GET request supporting direct, HTTP proxy, or SOCKS5 proxy.
 * Follows redirects up to MAX_REDIRECTS.
 * @param {string} urlString
 * @param {{ proxyUrl?: string|null, headers?: Record<string, string>, redirects?: number }} [options]
 * @returns {Promise<http.IncomingMessage>}
 */
export async function requestGet(urlString, { proxyUrl = null, headers = {}, redirects = 0 } = {}) {
  const target = new URL(urlString);
  const reqHeaders = {
    'User-Agent': 'ssh-manager-desktop-updater',
    Accept: '*/*',
    ...headers,
  };

  /** @type {http.IncomingMessage} */
  const res = await new Promise((resolve, reject) => {
    const start = async () => {
      const isHttps = target.protocol === 'https:';
      const targetPort = Number(target.port) || (isHttps ? 443 : 80);

      if (!proxyUrl) {
        const mod = isHttps ? https : http;
        const req = mod.request(target, { method: 'GET', headers: reqHeaders, timeout: REQUEST_TIMEOUT_MS }, resolve);
        req.once('timeout', () => req.destroy(new Error('Request timed out')));
        req.once('error', reject);
        req.end();
        return;
      }

      const parsedProxy = new URL(proxyUrl);
      const isSocks = parsedProxy.protocol.startsWith('socks');

      if (!isHttps && !isSocks) {
        const proxyPort = Number(parsedProxy.port) || (parsedProxy.protocol === 'https:' ? 443 : 80);
        const pHeaders = { ...reqHeaders, Host: target.host };
        if (parsedProxy.username || parsedProxy.password) {
          const creds = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
          pHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
        }
        const mod = parsedProxy.protocol === 'https:' ? https : http;
        const req = mod.request({
          host: parsedProxy.hostname,
          port: proxyPort,
          method: 'GET',
          path: target.href,
          headers: pHeaders,
          timeout: REQUEST_TIMEOUT_MS,
        }, resolve);
        req.once('timeout', () => req.destroy(new Error('Proxy request timed out')));
        req.once('error', reject);
        req.end();
        return;
      }

      const tunnel = isSocks
        ? await openSocks5Tunnel(parsedProxy, target.hostname, targetPort)
        : await openHttpConnectTunnel(parsedProxy, target.hostname, targetPort);

      if (isHttps) {
        const tlsSocket = tls.connect({ socket: tunnel, servername: target.hostname });
        const req = https.request({
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: reqHeaders,
          createConnection: () => tlsSocket,
          timeout: REQUEST_TIMEOUT_MS,
        }, resolve);
        req.once('timeout', () => req.destroy(new Error('Request timed out')));
        req.once('error', err => { tlsSocket.destroy(); reject(err); });
        req.end();
      } else {
        const req = http.request({
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: reqHeaders,
          createConnection: () => tunnel,
          timeout: REQUEST_TIMEOUT_MS,
        }, resolve);
        req.once('timeout', () => req.destroy(new Error('Request timed out')));
        req.once('error', err => { tunnel.destroy(); reject(err); });
        req.end();
      }
    };

    start().catch(reject);
  });

  if ([301, 302, 303, 307, 308].includes(res.statusCode || 0) && res.headers.location) {
    res.resume();
    if (redirects >= MAX_REDIRECTS) throw new Error('Too many redirects');
    const nextUrl = new URL(res.headers.location, target).href;
    // Strip Authorization/Accept-specific headers across origins on download redirects
    const nextHeaders = new URL(nextUrl).origin === target.origin ? headers : {};
    return requestGet(nextUrl, { proxyUrl, headers: nextHeaders, redirects: redirects + 1 });
  }

  return res;
}

/**
 * @param {string} urlString
 * @param {{ proxyUrl?: string|null, headers?: Record<string, string> }} [options]
 * @returns {Promise<string>}
 */
async function fetchText(urlString, options = {}) {
  const res = await requestGet(urlString, options);
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');
  if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
    throw new Error(`HTTP ${res.statusCode} fetching ${new URL(urlString).pathname}`);
  }
  return body;
}

/**
 * Compare two bare semver strings ("4.4.15" > "4.4.14" -> 1).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const parse = v => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map(n => Number(n) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

/**
 * Pick the right installer asset for this platform and arch.
 * @param {Array<{ name: string, browser_download_url: string, size?: number }>} assets
 * @param {string} platform
 * @param {string} arch
 */
export function pickReleaseAsset(assets, platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    return assets.find(a => new RegExp(`${arch}.*setup\\.exe$`, 'i').test(a.name))
      || assets.find(a => /setup\.exe$/i.test(a.name))
      || null;
  }
  if (platform === 'darwin') {
    return assets.find(a => new RegExp(`${arch}\\.dmg$`, 'i').test(a.name))
      || assets.find(a => /\.dmg$/i.test(a.name))
      || null;
  }
  return null;
}

/**
 * Parse a SHA256SUMS file into a Map<filename, hexDigest>.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (match) map.set(path.basename(match[2].trim()), match[1].toLowerCase());
  }
  return map;
}

/**
 * Create the AppUpdates controller compatible with ControlPlane.
 *
 * @param {{
 *   currentVersion: string,
 *   homeDir?: string,
 *   owner?: string,
 *   repo?: string,
 *   platform?: string,
 *   arch?: string,
 *   apiBaseUrl?: string,
 *   onBeforeInstall?: () => void,
 * }} options
 */
export function createAppUpdater({
  currentVersion,
  homeDir = process.env.SSH_MANAGER_HOME || path.join(os.homedir(), '.ssh-manager'),
  owner = DEFAULT_OWNER,
  repo = DEFAULT_REPO,
  platform = process.platform,
  arch = process.arch,
  apiBaseUrl = 'https://api.github.com',
  onBeforeInstall = () => {},
}) {
  const prefsPath = path.join(homeDir, 'preferences.json');

  /** @returns {UpdateNetworkMode} */
  const loadNetworkMode = () => {
    try {
      const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (prefs?.[PREF_KEY] === 'direct') return 'direct';
    } catch { /* default to system */ }
    return 'system';
  };

  /** @param {UpdateNetworkMode} mode */
  const saveNetworkMode = mode => {
    let prefs = {};
    try {
      const raw = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) prefs = raw;
    } catch { /* start fresh */ }
    prefs[PREF_KEY] = mode;
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    fs.writeFileSync(prefsPath, `${JSON.stringify(prefs, null, 2)}\n`);
  };

  /** @type {Set<(s: UpdateSnapshot) => void>} */
  const listeners = new Set();

  /** @type {{ status: UpdateSnapshot['status'], version: string|null, percent: number, checkedAt: string|null, error: string|null, networkMode: UpdateNetworkMode, detectedProxy: string|null }} */
  let state = {
    status: 'idle',
    version: null,
    percent: 0,
    checkedAt: null,
    error: null,
    networkMode: loadNetworkMode(),
    detectedProxy: detectSystemProxy({ platform }),
  };

  /** @type {{ version: string, asset: { name: string, browser_download_url: string, size?: number }, expectedSha256: string|null } | null} */
  let candidate = null;
  /** @type {string|null} */
  let downloadedFile = null;

  /** @returns {UpdateSnapshot} */
  const snapshot = () => ({
    currentVersion,
    status: state.status,
    ...(state.version ? { version: state.version } : {}),
    ...(state.status === 'downloading' || state.status === 'ready' ? { percent: state.percent } : {}),
    ...(state.checkedAt ? { checkedAt: state.checkedAt } : {}),
    ...(state.error ? { error: state.error } : {}),
    channel: currentVersion.includes('-') ? 'preview' : 'stable',
    networkMode: state.networkMode,
    detectedProxy: state.detectedProxy,
  });

  /** @param {Partial<typeof state>} patch */
  const emit = patch => {
    state = { ...state, ...patch };
    const snap = snapshot();
    for (const listener of listeners) listener(snap);
  };

  const activeProxy = () => {
    const detected = detectSystemProxy({ platform });
    if (detected !== state.detectedProxy) state.detectedProxy = detected;
    return state.networkMode === 'direct' ? null : detected;
  };

  const check = async () => {
    const proxyUrl = activeProxy();
    emit({ status: 'checking', error: null, detectedProxy: state.detectedProxy });
    try {
      const text = await fetchText(`${apiBaseUrl}/repos/${owner}/${repo}/releases/latest`, {
        proxyUrl,
        headers: { Accept: 'application/vnd.github+json' },
      });
      const release = JSON.parse(text);
      const latestVersion = String(release.tag_name || '').replace(/^v/i, '');
      const now = new Date().toISOString();
      if (!latestVersion || compareVersions(latestVersion, currentVersion) <= 0) {
        candidate = null;
        downloadedFile = null;
        emit({ status: 'idle', version: null, percent: 0, checkedAt: now, error: null });
        return;
      }

      const assets = Array.isArray(release.assets) ? release.assets : [];
      const asset = pickReleaseAsset(assets, platform, arch);
      if (!asset) {
        throw new Error(`No installer found in v${latestVersion} for ${platform}-${arch}`);
      }

      let expectedSha256 = null;
      const sumsAsset = assets.find(a => a.name === 'SHA256SUMS');
      if (sumsAsset?.browser_download_url) {
        try {
          const sumsText = await fetchText(sumsAsset.browser_download_url, { proxyUrl });
          expectedSha256 = parseSha256Sums(sumsText).get(asset.name) || null;
        } catch { /* best effort */ }
      }

      candidate = { version: latestVersion, asset, expectedSha256 };
      downloadedFile = null;
      emit({ status: 'available', version: latestVersion, percent: 0, checkedAt: now, error: null });
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 240);
      emit({ status: 'idle', checkedAt: new Date().toISOString(), error: message });
      throw error;
    }
  };

  const download = async () => {
    if (!candidate) throw new Error('No update is available to download');
    const proxyUrl = activeProxy();
    const targetDir = path.join(os.tmpdir(), 'ssh-manager-updates');
    fs.mkdirSync(targetDir, { recursive: true });
    const dest = path.join(targetDir, candidate.asset.name);
    const tmp = `${dest}.part`;

    emit({ status: 'downloading', version: candidate.version, percent: 0, error: null });
    try {
      const res = await requestGet(candidate.asset.browser_download_url, { proxyUrl });
      if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
        res.resume();
        throw new Error(`Download failed with HTTP ${res.statusCode}`);
      }
      const total = Number(res.headers['content-length']) || candidate.asset.size || 0;
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(tmp);
      let received = 0;
      let lastPercent = 0;

      await new Promise((resolve, reject) => {
        res.on('data', chunk => {
          received += chunk.length;
          hash.update(chunk);
          if (total > 0) {
            const pct = Math.min(99, Math.round((received / total) * 100));
            if (pct !== lastPercent) {
              lastPercent = pct;
              emit({ percent: pct });
            }
          }
        });
        res.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        res.pipe(out);
      });

      const actualSha = hash.digest('hex').toLowerCase();
      if (candidate.expectedSha256 && actualSha !== candidate.expectedSha256) {
        fs.rmSync(tmp, { force: true });
        throw new Error('Downloaded installer SHA-256 checksum mismatch');
      }

      fs.rmSync(dest, { force: true });
      fs.renameSync(tmp, dest);
      downloadedFile = dest;
      emit({ status: 'ready', version: candidate.version, percent: 100, error: null });
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      const message = String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 240);
      emit({ status: 'available', percent: 0, error: message });
      throw error;
    }
  };

  const install = () => {
    if (!downloadedFile || !fs.existsSync(downloadedFile)) {
      throw new Error('Downloaded installer file is missing');
    }
    const installer = downloadedFile;
    const hostPid = Number(process.env.SSH_MANAGER_APP_PID) || 0;
    const appExe = process.env.SSH_MANAGER_APP_EXE || '';

    if (platform === 'win32') {
      const installDir = appExe ? path.dirname(appExe) : '';
      const relaunchExe = appExe || path.join(process.env.LOCALAPPDATA || '', 'SSH Manager', 'ssh-manager-desktop.exe');
      const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
      const scriptPath = path.join(os.tmpdir(), `ssh-manager-update-${Date.now()}.ps1`);
      const script = [
        '$ErrorActionPreference = "SilentlyContinue"',
        `$hostPid = ${hostPid}`,
        `$installer = ${psQuote(installer)}`,
        `$installDir = ${psQuote(installDir)}`,
        `$relaunchExe = ${psQuote(relaunchExe)}`,
        'if ($hostPid -gt 0) {',
        '  for ($i = 0; $i -lt 75; $i++) {',
        '    if (-not (Get-Process -Id $hostPid -ErrorAction SilentlyContinue)) { break }',
        '    Start-Sleep -Milliseconds 200',
        '  }',
        '} else {',
        '  Start-Sleep -Seconds 2',
        '}',
        '$argLine = if ($installDir) { "/S /D=$installDir" } else { "/S" }',
        'Start-Process -FilePath $installer -ArgumentList $argLine -Wait -WindowStyle Hidden',
        'Start-Sleep -Milliseconds 500',
        'if (Test-Path $relaunchExe) { Start-Process -FilePath $relaunchExe }',
        'Remove-Item -Force $installer -ErrorAction SilentlyContinue',
        'Remove-Item -Force $MyInvocation.MyCommand.Path -ErrorAction SilentlyContinue',
      ].join('\r\n');
      fs.writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8');
      const pwsh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const child = spawn(
        fs.existsSync(pwsh) ? pwsh : 'powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { detached: true, windowsHide: true, stdio: 'ignore' },
      );
      child.unref();
    } else if (platform === 'darwin') {
      const bundleFromExe = appExe.includes('.app/') ? appExe.slice(0, appExe.indexOf('.app/') + 4) : '';
      const targetApp = bundleFromExe || '/Applications/SSH Manager.app';
      const shQuote = s => `'${String(s).replace(/'/g, "'\\''")}'`;
      const scriptPath = path.join(os.tmpdir(), `ssh-manager-update-${Date.now()}.sh`);
      const script = [
        '#!/bin/sh',
        `HOST_PID=${hostPid}`,
        `DMG=${shQuote(installer)}`,
        `TARGET=${shQuote(targetApp)}`,
        'MOUNT="$(mktemp -d /tmp/ssh-manager-dmg.XXXXXX)"',
        'cleanup() {',
        '  hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true',
        '  rmdir "$MOUNT" >/dev/null 2>&1 || true',
        '  rm -f "$0"',
        '}',
        'if [ "$HOST_PID" -gt 0 ] 2>/dev/null; then',
        '  i=0',
        '  while [ "$i" -lt 75 ]; do',
        '    kill -0 "$HOST_PID" >/dev/null 2>&1 || break',
        '    sleep 0.2',
        '    i=$((i + 1))',
        '  done',
        'else',
        '  sleep 2',
        'fi',
        'if hdiutil attach "$DMG" -nobrowse -quiet -mountpoint "$MOUNT"; then',
        '  SRC_APP="$MOUNT/SSH Manager.app"',
        '  PARENT="$(dirname "$TARGET")"',
        '  if [ -d "$SRC_APP" ] && [ -w "$PARENT" ]; then',
        '    STAGE="${TARGET}.new.$$"',
        '    rm -rf "$STAGE"',
        '    if ditto "$SRC_APP" "$STAGE"; then',
        '      rm -rf "$TARGET" && mv "$STAGE" "$TARGET"',
        '      xattr -cr "$TARGET" >/dev/null 2>&1 || true',
        '      hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true',
        '      rm -f "$DMG"',
        '      open "$TARGET"',
        '      rmdir "$MOUNT" >/dev/null 2>&1 || true',
        '      rm -f "$0"',
        '      exit 0',
        '    fi',
        '    rm -rf "$STAGE"',
        '  fi',
        'fi',
        'cleanup',
        'open "$DMG"',
      ].join('\n');
      fs.writeFileSync(scriptPath, `${script}\n`, { mode: 0o700 });
      const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' });
      child.unref();
    }
    onBeforeInstall();
  };

  /** @param {UpdateNetworkMode} mode */
  const setNetworkMode = mode => {
    if (mode !== 'system' && mode !== 'direct') {
      throw new Error('Network mode must be "system" or "direct"');
    }
    saveNetworkMode(mode);
    const detected = detectSystemProxy({ platform });
    emit({ networkMode: mode, detectedProxy: detected, error: null });
    return snapshot();
  };

  return {
    snapshot,
    check,
    download,
    install,
    setNetworkMode,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
