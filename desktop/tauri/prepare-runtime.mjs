/**
 * Assemble the self-contained Node.js runtime bundled into the Tauri app:
 *   src-tauri/runtime/bin/node(.exe)   - single-arch Node.js runtime binary
 *   src-tauri/runtime/engine/          - production JS engine + built dist/ui
 *   src-tauri/runtime/node-pty/        - optional single-arch PTY prebuild (no .pdb)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const runtimeDir = path.join(here, 'src-tauri', 'runtime');
const engineDir = path.join(runtimeDir, 'engine');
const binDir = path.join(runtimeDir, 'bin');

fs.rmSync(runtimeDir, { recursive: true, force: true });
fs.mkdirSync(engineDir, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });

// 1. Build the React UI fresh into dist/ui
execFileSync(process.execPath, [path.join(repo, 'scripts', 'build-interface.mjs')], {
  cwd: repo,
  stdio: 'inherit',
});
const uiIndex = path.join(repo, 'dist', 'ui', 'index.html');
if (!fs.existsSync(uiIndex)) {
  console.error('dist/ui/index.html is missing after UI build.');
  process.exit(1);
}

// 2. Copy engine sources and built UI
for (const entry of ['src', 'cli', 'skills']) {
  const from = path.join(repo, entry);
  if (fs.existsSync(from)) fs.cpSync(from, path.join(engineDir, entry), { recursive: true });
}
fs.cpSync(path.join(repo, 'dist', 'ui'), path.join(engineDir, 'dist', 'ui'), { recursive: true });

// 3. Install production-only engine dependencies (no native builds, pure JS ssh2)
const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
delete manifest.devDependencies;
delete manifest.scripts;
fs.writeFileSync(path.join(engineDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
fs.copyFileSync(path.join(repo, 'package-lock.json'), path.join(engineDir, 'package-lock.json'));

console.log('Installing engine production dependencies…');
const npmCli = process.env.npm_execpath;
const viaNpmCli = Boolean(npmCli && npmCli.endsWith('.js'));
const npmBin = viaNpmCli ? process.execPath : 'npm';
execFileSync(npmBin, [...(viaNpmCli ? [npmCli] : []), 'install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
  cwd: engineDir,
  stdio: 'inherit',
  shell: !viaNpmCli && process.platform === 'win32',
});

// Prune unneeded docs/tests/maps from engine/node_modules
const pruneDirs = new Set(['test', 'tests', '__tests__', 'example', 'examples', 'docs', 'doc', '.bin']);
const pruneTree = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (pruneDirs.has(entry.name)) fs.rmSync(full, { recursive: true, force: true });
      else pruneTree(full);
    } else if (/\.(?:md|map|ts|mts|cts)$/i.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      fs.rmSync(full, { force: true });
    }
  }
};
pruneTree(path.join(engineDir, 'node_modules'));

// 4. Bundle the single-arch Node.js runtime binary
const sourceNode = process.env.NODE_BINARY || process.execPath;
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
const targetNode = path.join(binDir, nodeName);
fs.copyFileSync(sourceNode, targetNode);
if (process.platform !== 'win32') fs.chmodSync(targetNode, 0o755);

// 5. Optionally copy single-arch node-pty (strictly stripping huge .pdb debug files)
const ptyCandidates = [
  path.join(here, 'node_modules', 'node-pty'),
  path.join(repo, 'desktop', 'electron', 'node_modules', 'node-pty'),
];
const ptySource = ptyCandidates.find(dir => fs.existsSync(dir)) || '';
const platformKey = `${process.platform}-${process.arch}`;
const ptyPrebuild = ptySource ? path.join(ptySource, 'prebuilds', platformKey) : '';
if (fs.existsSync(ptyPrebuild)) {
  const ptyTarget = path.join(runtimeDir, 'node-pty');
  fs.mkdirSync(path.join(ptyTarget, 'prebuilds', platformKey), { recursive: true });
  fs.copyFileSync(path.join(ptySource, 'package.json'), path.join(ptyTarget, 'package.json'));
  fs.cpSync(path.join(ptySource, 'lib'), path.join(ptyTarget, 'lib'), { recursive: true });
  for (const entry of fs.readdirSync(ptyPrebuild, { withFileTypes: true })) {
    if (entry.name.toLowerCase().endsWith('.pdb')) continue;
    const srcFile = path.join(ptyPrebuild, entry.name);
    const dstFile = path.join(ptyTarget, 'prebuilds', platformKey, entry.name);
    fs.cpSync(srcFile, dstFile, { recursive: true });
    if (process.platform !== 'win32' && entry.name === 'spawn-helper') {
      fs.chmodSync(dstFile, 0o755);
    }
  }
  console.log(`Bundled slim node-pty for ${platformKey} (PDB files excluded).`);
} else {
  console.log(`Skipping optional node-pty (no prebuild found for ${platformKey}).`);
}

// 6. Keep tray template icons in icons/ for compile-time embedding
const iconsDir = path.join(here, 'src-tauri', 'icons');
fs.mkdirSync(iconsDir, { recursive: true });
for (const glyph of ['trayTemplate.png', 'trayTemplate@2x.png']) {
  const from = path.join(repo, 'desktop', 'electron', 'resources', glyph);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(iconsDir, glyph));
}

const totalBytes = dir => fs.readdirSync(dir, { withFileTypes: true }).reduce(
  (sum, e) => sum + (e.isDirectory() ? totalBytes(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size),
  0,
);
console.log(`Tauri runtime ready: ${(totalBytes(runtimeDir) / 1e6).toFixed(1)} MB uncompressed in ${path.relative(repo, runtimeDir)}`);
