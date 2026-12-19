#!/usr/bin/env node
/**
 * Unified desktop runtime hosted by the Tauri shell via bundled Node.js.
 *
 * One Node process runs the ControlPlane and supervises the local MCP HTTP
 * service (plus optional local shell PTY when node-pty is bundled beside the
 * engine). The Tauri shell reads a single ready line from stdout:
 *   SSH_MANAGER_DESKTOP_READY {"url":"...","mcpHttpUrl":"..."}
 * and stops everything cleanly by closing stdin or sending SIGTERM.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const engineRoot = path.resolve(__dirname, '..');

const homeDir = process.env.SSH_MANAGER_HOME || path.join(os.homedir(), '.ssh-manager');
fs.mkdirSync(homeDir, { recursive: true });
process.env.SSH_LOG_FILE ||= path.join(homeDir, 'ssh-manager.log');
process.env.SSH_HISTORY_FILE ||= path.join(homeDir, 'command-history.json');

const { ControlPlane } = await import('./control-plane.js');
const { defaultSocketPath } = await import('./approval.js');
const { createAppUpdater } = await import('./app-updater.js');

const require = createRequire(import.meta.url);

/** @returns {{ file: string, args: string[], env: NodeJS.ProcessEnv }} */
function localShellLaunch() {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  if (process.platform === 'win32') {
    const pwsh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(pwsh)) return { file: pwsh, args: ['-NoLogo'], env };
    return { file: process.env.COMSPEC || 'cmd.exe', args: [], env };
  }
  const file = process.env.SHELL && fs.existsSync(process.env.SHELL)
    ? process.env.SHELL
    : (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  return { file, args: ['-l'], env };
}

function localShellProvider() {
  let pty = null;
  const candidates = [
    path.join(engineRoot, '..', 'node-pty'),
    path.join(engineRoot, 'node_modules', 'node-pty'),
    'node-pty',
  ];
  for (const candidate of candidates) {
    try {
      pty = require(candidate);
      break;
    } catch { /* try next */ }
  }
  if (!pty) return null;

  return async ({ cols, rows, cwd }) => {
    const { file, args, env } = localShellLaunch();
    const term = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: cwd || os.homedir(),
      env,
    });
    const shell = path.basename(file);
    return {
      shell,
      onData: handler => term.onData(handler),
      onExit: handler => term.onExit(() => handler()),
      write: data => term.write(data.toString('utf8')),
      resize: (nextCols, nextRows) => term.resize(nextCols, nextRows),
      kill: () => term.kill(),
    };
  };
}

let mcpHttpProcess = null;
let mcpHttpUrl = null;

async function startMcpHttp() {
  const entry = path.join(engineRoot, 'src', 'index.js');
  const port = process.env.SSH_MANAGER_HTTP_PORT || '39173';
  const env = {
    ...process.env,
    SSH_MANAGER_TRANSPORT: 'http',
    SSH_MANAGER_HTTP_PORT: port,
  };
  const child = spawn(process.execPath, [entry], {
    cwd: engineRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  mcpHttpProcess = child;
  child.stderr.on('data', chunk => {
    process.stderr.write(chunk);
  });

  let pending = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP HTTP service did not start within 15 seconds')), 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      pending += chunk;
      const match = pending.match(/SSH_MANAGER_HTTP_READY (http:\/\/127\.0\.0\.1:\d+\/mcp)/);
      if (match) {
        clearTimeout(timer);
        mcpHttpUrl = match[1];
        resolve(mcpHttpUrl);
      }
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      if (!mcpHttpUrl) {
        clearTimeout(timer);
        reject(new Error(`MCP HTTP service exited during startup (${code})`));
      }
      mcpHttpUrl = null;
    });
  });
}

async function stopMcpHttp() {
  const child = mcpHttpProcess;
  mcpHttpProcess = null;
  mcpHttpUrl = null;
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    child.once('exit', resolve);
    child.kill();
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 2000).unref();
  });
}

let plane = null;
let shuttingDown = false;

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const current = plane;
  plane = null;
  await Promise.allSettled([current?.stop(), stopMcpHttp()]);
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGHUP', () => void shutdown(0));

if (process.env.SSH_MANAGER_PARENT_WATCH === '1') {
  process.stdin.resume();
  process.stdin.on('end', () => void shutdown(0));
  process.stdin.on('close', () => void shutdown(0));
}

/**
 * Report the running packaged Tauri desktop application to Options → AI tools,
 * mirroring Electron's `ownInstallation()`. Works even when installed in a
 * custom folder outside `/Applications` or `%LOCALAPPDATA%`.
 * @param {string} currentVersion
 */
function ownInstallation(currentVersion) {
  const appExe = process.env.SSH_MANAGER_APP_EXE || '';
  if (!appExe) return undefined;
  let installed = appExe;
  if (process.platform === 'darwin') {
    const marker = '.app/';
    const idx = appExe.indexOf(marker);
    if (idx < 0) return undefined;
    installed = appExe.slice(0, idx + 4);
  } else if (process.platform === 'linux' && process.env.APPIMAGE) {
    installed = process.env.APPIMAGE;
  }
  return {
    desktop: () => ({
      supported: true,
      installed: true,
      path: installed,
      version: currentVersion,
      method: null,
    }),
  };
}

try {
  await startMcpHttp();
  let currentVersion = '0.0.0';
  try {
    currentVersion = JSON.parse(fs.readFileSync(path.join(engineRoot, 'package.json'), 'utf8')).version || currentVersion;
  } catch { /* fallback */ }
  const appUpdates = createAppUpdater({
    currentVersion,
    homeDir,
    onBeforeInstall: () => {
      process.stdout.write('SSH_MANAGER_DESKTOP_QUIT\n');
      setTimeout(() => void shutdown(0), 250).unref();
    },
  });
  plane = new ControlPlane({
    socketPath: defaultSocketPath(),
    port: Number(process.env.SSH_MANAGER_CONTROL_PORT || 0),
    agents: ownInstallation(currentVersion),
    mcpHttpUrl,
    appUpdates,
    offerDesktop: false,
  });
  const localShell = localShellProvider();
  if (localShell) plane.setLocalShellProvider(localShell);
  const { url } = await plane.start();
  process.stdout.write(`SSH_MANAGER_DESKTOP_READY ${JSON.stringify({ url, mcpHttpUrl })}\n`);
  if (process.env.SSH_MANAGER_HTTP_PORT !== '0') {
    const backgroundCheck = () => appUpdates.check().catch(() => { /* shown in Options -> Updates */ });
    setTimeout(backgroundCheck, 8000).unref();
    setInterval(backgroundCheck, 6 * 60 * 60 * 1000).unref();
  }
} catch (error) {
  console.error('Desktop runtime failed to start:', error instanceof Error ? error.message : String(error));
  await shutdown(1);
}
