'use strict';
// Starts the Electron app reliably from any terminal:
//  - clears ELECTRON_RUN_AS_NODE, which VS Code (and other Electron hosts) set for child
//    processes and which would make Electron behave like plain Node;
//  - fetches the Electron binary if npm skipped its install script (npm 11 blocks them by default),
//    and unpacks the downloaded zip with the system tar if Electron's own unpacking fails.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const root = path.join(__dirname, '..');
const pkgDir = path.join(root, 'node_modules', 'electron');

function binary() {
  try {
    const rel = fs.readFileSync(path.join(pkgDir, 'path.txt'), 'utf8').trim();
    const full = path.join(pkgDir, 'dist', rel);
    return fs.existsSync(full) ? full : null;
  } catch { return null; }
}

function findZip() {
  const base = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || '', 'electron', 'Cache')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches', 'electron')
    : path.join(os.homedir(), '.cache', 'electron');
  const version = require(path.join(pkgDir, 'package.json')).version;
  const want = `electron-v${version}-${process.platform}-${process.arch}.zip`;
  const walk = d => { for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) { const p = path.join(d, f); if (f === want) return p; if (fs.statSync(p).isDirectory()) { const r = walk(p); if (r) return r; } } return null; };
  return walk(base);
}

function ensureBinary() {
  if (binary()) return;
  if (!fs.existsSync(pkgDir)) { console.error('Run `npm install` first.'); process.exit(1); }
  console.log('Fetching the Electron binary...');
  spawnSync(process.execPath, [path.join(pkgDir, 'install.js')], { stdio: 'inherit', env: strip(process.env) });
  if (binary()) return;
  const zip = findZip();
  if (!zip) { console.error('Electron download not found; check your network and run `npm install` again.'); process.exit(1); }
  const dist = path.join(pkgDir, 'dist');
  fs.rmSync(dist, { recursive: true, force: true });
  fs.mkdirSync(dist, { recursive: true });
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = process.platform === 'darwin'
    ? spawnSync('ditto', ['-x', '-k', zip, dist], { stdio: 'inherit' })
    : spawnSync(tar, ['-xf', zip, '-C', dist], { stdio: 'inherit' });
  if (r.status !== 0) { console.error('Could not unpack ' + zip); process.exit(1); }
  const rel = { win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron' }[process.platform] || 'electron';
  fs.writeFileSync(path.join(pkgDir, 'path.txt'), rel);
}

function strip(env) { const e = { ...env }; delete e.ELECTRON_RUN_AS_NODE; return e; }

ensureBinary();
const child = spawn(binary(), [root, ...process.argv.slice(2)], { stdio: 'inherit', env: strip(process.env), windowsHide: false });
child.on('exit', code => process.exit(code || 0));
