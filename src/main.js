'use strict';
const { app, BrowserWindow, ipcMain, screen, globalShortcut, shell, clipboard, Notification, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');
const { Collector } = require('./collector');
const { Demo } = require('./demo');
const { PlanUsage } = require('./plan');
const { Remote } = require('./remote');
const { UsageHistory } = require('./history');

const args = process.argv.slice(1);
const flag = name => args.includes('--' + name);
const opt = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : null; };

const DEMO = flag('demo');
const SNAP_DIR = opt('snapshots');
// Snapshots are rendered in English, whatever the system language, so they read the same everywhere.
if (SNAP_DIR) app.commandLine.appendSwitch('lang', 'en-US');
const THEMES = ['atom'];

const FULL = { width: 360, height: 520 };
const COMPACT = { width: 260, height: 64 };
const ICON = path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

if (process.platform === 'win32') app.setAppUserModelId('Vigie');

// ---------- settings ----------
// The settings the panel shows, and that `--set key=value` can give at launch.
const OPTIONS = {
  plan: { values: ['auto', 'weekly'], def: 'auto' },   // weekly: only the weekly limit is shown and warned about
  modelLimits: { def: true },   // the thin line of a model's own weekly limit, and its warnings
  onTop: { def: true },
  compact: { def: false },
  startAtLogin: { def: true },
  notifyDone: { def: true },    // desktop notification when a workflow finishes
  notifyNeeds: { def: true },   // ... when one waits for an answer or a permission
  planAlerts: { def: true },    // ... when plan usage passes 80% and 95%
};
function parseOption(key, raw) {
  const o = Object.prototype.hasOwnProperty.call(OPTIONS, key) ? OPTIONS[key] : null;
  if (!o) return undefined;
  if (o.values) return o.values.includes(raw) ? raw : undefined;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).toLowerCase();
  return ['true', '1', 'on', 'yes'].includes(s) ? true : ['false', '0', 'off', 'no'].includes(s) ? false : undefined;
}
// `--set key=value`, repeatable: holds for this launch only and is never written to settings.json.
function setsFrom(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] !== '--set') continue;
    const [k, ...rest] = String(argv[i + 1]).split('=');
    const v = parseOption(k, rest.join('='));
    if (v === undefined) console.warn('[vigie] ignored --set ' + argv[i + 1]);
    else out[k] = v;
  }
  return out;
}
const overrides = setsFrom(args);

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { theme: 'atom', bounds: null, ...Object.fromEntries(Object.entries(OPTIONS).map(([k, o]) => [k, o.def])) };
let saved = {};   // what settings.json holds, for the keys a --set hides
function loadSettings() {
  // The app was called Murmur before: carry its settings over once.
  const old = path.join(app.getPath('appData'), 'Murmur', 'settings.json');
  if (!SNAP_DIR && !fs.existsSync(settingsFile()) && fs.existsSync(old)) try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.copyFileSync(old, settingsFile()); } catch {}
  // Snapshots always start from the defaults, whatever the user's window looks like.
  if (!SNAP_DIR) try { saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) || {}; } catch {}
  settings = { ...settings, ...saved, ...overrides };
  if (opt('theme')) settings.theme = opt('theme');
  if (!THEMES.includes(settings.theme)) settings.theme = THEMES[0];
}
let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // A value given by --set is not saved: the file keeps what it had for that key.
    const out = { ...settings };
    for (const k of Object.keys(overrides)) { if (k in saved) out[k] = saved[k]; else delete out[k]; }
    saved = out;
    try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(out, null, 2)); } catch {}
  }, 400);
}
const prefsView = () => ({
  values: Object.fromEntries(Object.keys(OPTIONS).map(k => [k, settings[k]])),
  overrides: { ...overrides },
  platform: process.platform,
});
// One setting changed, from the panel (saved) or from a --set (this launch only).
function applySetting(key, raw, { override = false } = {}) {
  const v = parseOption(key, raw);
  if (v === undefined) return false;
  if (override) overrides[key] = v; else delete overrides[key];
  if (key === 'compact') { setCompactMain(v); if (win) win.webContents.send('force-compact', v); }
  else settings[key] = v;
  if (key === 'onTop' && win) { win.setAlwaysOnTop(v, 'floating'); win.webContents.send('on-top', v); }
  if (key === 'startAtLogin') applyLoginItem();
  saveSettings();
  if (win) win.webContents.send('prefs', prefsView());
  return true;
}

// ---------- window ----------
let win = null;
function placeDefault(size) {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - size.width - 24, y: wa.y + 24, ...size };
}
function boundsVisible(b) {
  return b && screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x + 60 > a.x && b.x < a.x + a.width - 60 && b.y + 20 > a.y && b.y < a.y + a.height - 20;
  });
}

function createWindow() {
  let b = settings.bounds && boundsVisible(settings.bounds) ? settings.bounds : placeDefault(FULL);
  // Compact keeps the width; only the height changes.
  if (settings.compact) b = { ...b, height: COMPACT.height };
  if (SNAP_DIR) b = placeDefault(FULL);

  win = new BrowserWindow({
    ...b,
    minWidth: 240,
    minHeight: 96,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    resizable: true,
    maximizable: false,   // a double-click on the title bar must not blow the widget up to full screen
    fullscreenable: false,
    alwaysOnTop: settings.onTop,
    skipTaskbar: false,
    show: false,
    title: 'Vigie',
    icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // Snapshots render off screen, so nothing pops up on the desktop while they run.
      offscreen: !!SNAP_DIR,
    },
  });
  if (SNAP_DIR) {
    win.webContents.setFrameRate(60);
    win.webContents.on('console-message', (e, lvl, msg, line, src) => {
      const m = (e && e.message) || msg || '';
      const level = (e && e.level) != null ? e.level : lvl;
      if (flag('verbose') || level === 'error' || level === 3 || /error/i.test(m)) console.log('[renderer]', m, (e && e.lineNumber) || line || '', (e && e.sourceId) || src || '');
    });
    win.webContents.on('preload-error', (_e, p, err) => console.log('[preload]', p, err && err.message));
  }
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (settings.onTop) win.setAlwaysOnTop(true, 'floating');

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Snapshots need a visible window too: Chromium barely animates hidden ones.
  win.once('ready-to-show', () => { if (!SNAP_DIR) win.showInactive(); });

  const remember = () => {
    if (!win || SNAP_DIR) return;
    const cur = win.getBounds();
    // In compact mode the height is the strip's; keep the full height, follow the rest.
    settings.bounds = settings.compact ? { ...(settings.bounds || cur), x: cur.x, y: cur.y, width: cur.width } : cur;
    saveSettings();
  };
  win.on('moved', remember);
  win.on('resized', remember);
  win.on('closed', () => { win = null; });
}

// ---------- state pump ----------
const source = DEMO ? new Demo() : new Collector();
// Plan usage, its last values kept in the settings folder. Created once the app is ready.
let plan = null;
const demoPlan = () => ({ status: 'ok', plan: 'max', session: { pct: 38, resetsAt: Date.now() + 83 * 60e3 }, week: { pct: 19, resetsAt: Date.now() + 40 * 3600e3 }, models: [{ name: 'Opus', pct: 31, resetsAt: Date.now() + 40 * 3600e3 }] });
// Phone: summary over Tailscale and ntfy pushes, off unless remote.json enables it.
let remote = null;
let history = null;
let lastSent = '';
function pump() {
  if (!win) return;
  let state;
  try { state = source.snapshot(); } catch (e) { state = { now: Date.now(), error: String(e && e.message || e), sessions: [], totals: { running: 0, busy: 0, live: 0 } }; }
  state.demo = DEMO;
  state.plan = DEMO ? demoPlan() : plan ? plan.snapshot() : { status: 'pending' };
  state.prefs = { plan: settings.plan, modelLimits: settings.modelLimits !== false };
  if (remote) remote.update(state);
  notifyFinished(state);
  const s = JSON.stringify(state);
  if (s === lastSent) return;
  lastSent = s;
  win.webContents.send('state', state);
}

// ---------- notifications, focusing a session, start at login ----------
const keepToasts = new Set(); // Electron drops click handlers of garbage-collected notifications
function toast(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: ICON });
  if (onClick) n.on('click', onClick);
  keepToasts.add(n);
  n.on('close', () => keepToasts.delete(n));
  setTimeout(() => keepToasts.delete(n), 10 * 60e3);
  n.show();
}
const tokFmt = n => n >= 1e6 ? (n / 1e6).toFixed(n < 1e7 ? 2 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);

// Brings up the VS Code window of a session's project: `code <folder>` focuses the window
// that already has the folder open. Sessions started from a terminal cannot be focused this way.
function vscodeCli() {
  if (process.platform !== 'win32') return 'code';
  for (const p of [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'bin', 'code.cmd'),
  ]) if (fs.existsSync(p)) return p;
  return 'code';
}
function focusSession(cwd, entrypoint) {
  if (typeof cwd !== 'string' || !cwd || !fs.existsSync(cwd)) return false;
  if (entrypoint && !/vscode/i.test(entrypoint)) return false;
  const { spawn, execFile } = require('child_process');
  if (process.platform === 'darwin') { execFile('open', ['-a', 'Visual Studio Code', cwd], () => {}); return true; }
  if (process.platform === 'win32') {
    // code.cmd needs a shell; refuse paths that a shell could misread.
    if (/["%&|<>^]/.test(cwd)) return false;
    const child = spawn(`"${vscodeCli()}"`, [`"${cwd}"`], { shell: true, windowsHide: true, detached: true, stdio: 'ignore', env: (({ ELECTRON_RUN_AS_NODE, ...e }) => e)(process.env) });
    child.on('error', () => {});
    child.unref();
    return true;
  }
  execFile('code', [cwd], () => {});
  return true;
}

// Start at login (on unless settings.startAtLogin is false). Outside an installed build,
// Windows starts Electron with this app's folder; on macOS that only works once installed.
function applyLoginItem() {
  if (DEMO || SNAP_DIR) return;
  const on = settings.startAtLogin !== false;
  if (process.platform === 'win32') {
    // Drop the start-at-login entry left by the old name.
    app.setLoginItemSettings({ openAtLogin: false, name: 'Murmur', path: process.execPath, args: [app.getAppPath()] });
    app.setLoginItemSettings(app.isPackaged ? { openAtLogin: on } : { openAtLogin: on, path: process.execPath, args: [app.getAppPath()] });
  } else if (process.platform === 'darwin' && app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: on });
  }
}

// Shortcuts on the Desktop and in the Start menu (Windows). `extra` are launch options such as
// `--set plan=weekly`; they apply each time Vigie is started from that shortcut.
function makeShortcuts(extra) {
  if (process.platform !== 'win32') return { made: [], error: 'Shortcuts are only made on Windows.' };
  const argv = (app.isPackaged ? [] : [`"${app.getAppPath()}"`]).concat(extra);
  const where = [
    path.join(app.getPath('desktop'), 'Vigie.lnk'),
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Vigie.lnk'),
  ];
  const made = [];
  for (const p of where) {
    try {
      if (shell.writeShortcutLink(p, 'create', { target: process.execPath, args: argv.join(' '), cwd: app.getAppPath(), icon: ICON, iconIndex: 0, appUserModelId: 'Vigie', description: 'Vigie' })) made.push(p);
    } catch {}
  }
  return made.length ? { made } : { made, error: 'The shortcut could not be written.' };
}

// ---------- plan limit warnings ----------
// At 80% and 95% of the 5-hour session and of the week, once per window, and when a session
// window resets after a warning (time to relaunch what the limit stopped). With plan=weekly,
// the week only. The same for each model that has a weekly limit of its own. planAlerts=false silences the desktop notifications, not the phone pushes.
function checkPlan() {
  const v = plan && plan.value;
  if (!v) return;
  settings.planAlert = settings.planAlert || {};
  const warn = (...a) => { if (settings.planAlerts !== false) toast(...a); };
  const windows = (settings.plan === 'weekly' ? [['week', 'Weekly']] : [['session', 'Session'], ['week', 'Weekly']]).map(([key, label]) => [key, label, v[key]]);
  // A model's own weekly limit, unless modelLimits is off (then neither desktop nor phone).
  if (settings.modelLimits !== false) for (const m of v.models || []) windows.push(['model:' + m.name, m.name + ' weekly', m]);
  for (const [key, label, w] of windows) {
    if (!w) continue;
    const prev = settings.planAlert[key] || { resetsAt: w.resetsAt, level: 0 };
    let cur = prev;
    if (w.resetsAt && prev.resetsAt && w.resetsAt > prev.resetsAt + 60e3) {
      if (prev.level > 0) warn(`${label} usage has reset`, `Now at ${Math.round(w.pct)}%. Anything the limit stopped can be relaunched.`);
      cur = { resetsAt: w.resetsAt, level: 0 };
    }
    const level = w.pct >= 95 ? 2 : w.pct >= 80 ? 1 : 0;
    if (level > cur.level) {
      const at = w.resetsAt ? new Date(w.resetsAt).toLocaleString([], key === 'session' ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      warn(`${label} usage at ${Math.round(w.pct)}%`, at ? `Resets at ${at}.` : '');
      if (remote) remote.push({ generic: `${label} usage at ${Math.round(w.pct)}%${at ? ', resets at ' + at : ''}`, title: `${label} usage at ${Math.round(w.pct)}%`, body: at ? `Resets at ${at}.` : '', priority: level === 2 ? 4 : 3, tags: ['warning'] });
      cur = { ...cur, level };
    }
    if (cur !== prev || !settings.planAlert[key]) { settings.planAlert[key] = cur; saveSettings(); }
  }
}

// ---------- "done" notifications ----------
// A workflow that was live and is no longer live has finished (or was stopped).
// Conversations only notify if they had agents running, so ordinary replies stay silent.
const seen = new Map();   // workflow key -> { live, hadAgents }
const bootAt = Date.now();
function notifyFinished(state) {
  if (DEMO || SNAP_DIR) return;
  const fmt = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  const name = w => w.adhoc ? w.title : `${w.title}${w.stage && w.stage !== w.title ? ' › ' + w.stage : ''}`;
  // Clicking a workflow's notification brings up the window where its session runs.
  // notifyNeeds / notifyDone silence the desktop notifications; phone pushes follow remote.json.
  const notify = (title, body, w, key) => { if (settings[key] !== false) toast(title, body, w ? () => focusSession(w.cwd, w.entrypoint) : null); };
  for (const w of state.workflows || []) {
    const prev = seen.get(w.key);
    const live = w.state === 'live';
    const hadAgents = (prev && prev.hadAgents) || w.counts.running > 0;
    const need = w.waiting && w.waiting.kind !== 'maybe' ? w.waiting.kind : null;
    seen.set(w.key, { live, hadAgents, need });
    if (!prev || Date.now() - bootAt < 5000) continue;
    // Waiting on the user: a question, a plan to approve, or a permission prompt.
    if (need && prev.need !== need) {
      const title = need === 'question' ? `${name(w)} needs your answer` : `${name(w)} needs your permission`;
      notify(title, `${w.project}${w.waiting.agent ? ' · agent ' + w.waiting.agent : ''} · ${w.waiting.tool} · click to open`, w, 'notifyNeeds');
      if (remote) remote.push({ generic: need === 'question' ? 'A workflow needs your answer' : 'A workflow needs your permission', title, body: `${w.project}${w.waiting.agent ? ' · agent ' + w.waiting.agent : ''} · ${w.waiting.tool}`, priority: 4, tags: ['raised_hand'] });
      continue;
    }
    if (!prev.live || live) continue;
    if (w.adhoc && !hadAgents) continue;
    const title = `${name(w)} finished${w.yourTurn ? ', your turn' : ''}`;
    const bits = [];
    if (w.counts.total) bits.push(`${w.counts.done} agent${w.counts.done === 1 ? '' : 's'} done`);
    if (w.counts.interrupted) bits.push(`${w.counts.interrupted} interrupted`);
    bits.push(fmt((w.lastActivity || Date.now()) - (w.startedAt || Date.now())));
    if (w.tokens) bits.push(tokFmt(w.tokens) + ' tokens');
    if (w.state === 'interrupted') bits.unshift('stopped');
    notify(title, `${w.project} · ${bits.join(' · ')}`, w, 'notifyDone');
    if (remote) remote.push({ generic: w.state === 'interrupted' ? 'A workflow stopped' : w.yourTurn ? 'A workflow finished, your turn' : 'A workflow finished', title, body: `${w.project} · ${bits.join(' · ')}`, tags: [w.state === 'interrupted' ? 'stop_sign' : 'white_check_mark'] });
    if (win) win.webContents.send('finished', w.key);
  }
}

// ---------- renderer requests ----------
ipcMain.handle('init', () => ({ theme: settings.theme, compact: settings.compact, themes: THEMES, onTop: settings.onTop, platform: process.platform, snapshot: !!SNAP_DIR }));
ipcMain.on('set-theme', (_e, t) => { if (THEMES.includes(t)) { settings.theme = t; saveSettings(); } });
function setCompactMain(on) {
  on = !!on;
  if (!win) { settings.compact = on; return; }
  const cur = win.getBounds();
  if (on && !settings.compact) settings.fullHeight = cur.height;
  settings.compact = on;
  // Same width in both modes, same top-left corner: only the height changes.
  const height = on ? COMPACT.height : (settings.fullHeight || FULL.height);
  win.setBounds({ x: cur.x, y: cur.y, width: cur.width, height }, true);
  settings.bounds = { x: cur.x, y: cur.y, width: cur.width, height: on ? (settings.fullHeight || FULL.height) : height };
  saveSettings();
}
ipcMain.on('set-compact', (_e, on) => { delete overrides.compact; setCompactMain(on); });
ipcMain.on('toggle-on-top', () => applySetting('onTop', !settings.onTop));
ipcMain.handle('get-prefs', () => prefsView());
ipcMain.handle('set-pref', (_e, key, value) => (applySetting(key, value) ? prefsView() : null));
ipcMain.handle('make-shortcut', () => makeShortcuts([]));
ipcMain.on('open-settings-folder', () => shell.openPath(app.getPath('userData')));
ipcMain.on('open-usage-folder', () => { const d = path.join(app.getPath('userData'), 'usage'); fs.mkdirSync(d, { recursive: true }); shell.openPath(d); });
ipcMain.on('minimize', () => win && win.minimize());
// Moving the compact strip by hand (it has no OS drag region, so double-click stays free).
let dragFrom = null;
ipcMain.on('drag-start', () => { if (win) dragFrom = win.getBounds(); });
ipcMain.on('drag-move', (_e, dx, dy) => {
  if (!win || !dragFrom || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  win.setBounds({ x: Math.round(dragFrom.x + dx), y: Math.round(dragFrom.y + dy), width: dragFrom.width, height: dragFrom.height });
});
ipcMain.on('drag-end', () => {
  if (!win || !dragFrom) return;
  dragFrom = null;
  const b = win.getBounds();
  settings.bounds = { ...(settings.bounds || b), x: b.x, y: b.y };
  saveSettings();
});
ipcMain.on('close', () => app.quit());
ipcMain.on('open-folder', (_e, p) => { if (typeof p === 'string' && p && fs.existsSync(p)) shell.openPath(p); });
ipcMain.on('copy', (_e, text) => { if (typeof text === 'string') clipboard.writeText(text); });
ipcMain.on('focus-session', (_e, cwd, entrypoint) => focusSession(cwd, entrypoint));

// ---------- snapshots (renders every theme to a PNG, then quits) ----------
async function runSnapshots() {
  const dir = path.resolve(SNAP_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await wait(1500);
  // Off-screen windows can hand back a stale first frame until the page is touched once;
  // the probe does that, and with --verbose it also reports what the page loaded.
  const probe = await win.webContents.executeJavaScript(`JSON.stringify({ c0: document.body.style.getPropertyValue('--c0'), api: typeof window.vigie, flows: document.querySelectorAll('.flow').length, errors: window.__errors || [] })`).catch(e => 'probe failed: ' + e.message);
  if (flag('verbose')) console.log('[probe]', probe);
  win.webContents.invalidate();
  const only = opt('theme');
  for (const t of only ? [only] : THEMES) {
    win.webContents.send('force-theme', t);
    await wait(Number(opt('delay')) || 4000);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `${t}.png`), img.toPNG());
    if (flag('prefs-too')) {
      await win.webContents.executeJavaScript(`document.getElementById('btnPrefs').click()`);
      await wait(800);
      fs.writeFileSync(path.join(dir, `${t}-prefs.png`), (await win.webContents.capturePage()).toPNG());
      await win.webContents.executeJavaScript(`document.getElementById('btnPrefs').click()`);
      await wait(300);
    }
    if (flag('models-too')) {
      await win.webContents.executeJavaScript(`document.getElementById('btnModels').click()`);
      await wait(800);
      fs.writeFileSync(path.join(dir, `${t}-models.png`), (await win.webContents.capturePage()).toPNG());
      await win.webContents.executeJavaScript(`document.getElementById('btnModels').click()`);
      await wait(300);
    }
    if (flag('compact-too')) {
      win.webContents.send('force-compact', true);
      win.setBounds({ ...win.getBounds(), height: COMPACT.height });
      await wait(2500);
      fs.writeFileSync(path.join(dir, `${t}-compact.png`), (await win.webContents.capturePage()).toPNG());
      win.webContents.send('force-compact', false);
      win.setBounds({ ...win.getBounds(), ...FULL });
      await wait(800);
    }
  }
  app.quit();
}

// ---------- lifecycle ----------
// `npm run shortcut -- --set plan=weekly`: writes the shortcuts with those options, then quits.
if (flag('make-shortcut')) {
  app.whenReady().then(() => {
    const r = makeShortcuts(Object.entries(overrides).map(([k, v]) => `--set ${k}=${v}`));
    for (const p of r.made) console.log('[vigie] shortcut: ' + p);
    if (r.error) console.error('[vigie] ' + r.error);
    app.quit();
  });
} else {
if (!SNAP_DIR && !app.requestSingleInstanceLock()) app.quit();
// Launching Vigie again (a shortcut, the Start menu) brings it up, with that launch's --set applied.
app.on('second-instance', (_e, argv) => {
  for (const [k, v] of Object.entries(setsFrom(argv))) applySetting(k, v, { override: true });
  if (win) { win.show(); win.restore(); win.focus(); }
});

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock) try { app.dock.setIcon(ICON); } catch {}
  if (opt('scheme')) require('electron').nativeTheme.themeSource = opt('scheme');
  loadSettings();
  createWindow();
  if (!SNAP_DIR) {
    remote = new Remote({ dir: app.getPath('userData'), log: m => console.log('[vigie]', m), idleSeconds: () => powerMonitor.getSystemIdleTime() });
    remote.start();
  }
  // Usage history: day-by-day CSV files in the settings folder (usage/YYYY-MM.csv), kept
  // after Claude Code deletes old transcripts. Not in demo or snapshot runs.
  if (!DEMO && !SNAP_DIR) {
    history = new UsageHistory(path.join(source.root, 'projects'), path.join(app.getPath('userData'), 'usage'));
    setInterval(() => history.update(Date.now()), 2000);
  }
  pump();
  setInterval(pump, 1000);
  // Plan usage: once a minute, so the session % stays within a minute of the usage page.
  // Snapshots show the last known values and do not ask the endpoint.
  if (!DEMO) plan = new PlanUsage(undefined, path.join(app.getPath('userData'), 'plan.json'));
  // The week Vigie counts in is the plan's: from its last weekly reset (known from the cache
  // until the first check answers).
  const weekFromPlan = () => {
    const w = plan && plan.value && plan.value.week;
    if (w && w.resetsAt && source.usage) source.usage.weekStart = w.resetsAt - 7 * 24 * 3600e3;
  };
  weekFromPlan();
  if (plan && !SNAP_DIR) {
    const tick = () => plan.refresh().then(() => { weekFromPlan(); checkPlan(); });
    tick();
    setInterval(tick, 60e3);
  }
  applyLoginItem();
  win.webContents.on('did-finish-load', () => { lastSent = ''; pump(); });
  globalShortcut.register('CommandOrControl+Shift+M', () => {
    if (!win) return;
    if (win.isVisible() && !win.isMinimized()) win.hide(); else { win.show(); win.restore(); }
  });
  if (SNAP_DIR) runSnapshots();
});
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (remote) remote.stop();
  if (history && history.ready) try { history.flush(Date.now()); } catch {}
});
app.on('window-all-closed', () => app.quit());
}
