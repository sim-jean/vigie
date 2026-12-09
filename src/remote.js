'use strict';
// Phone access: a small summary of the state, served over Tailscale only, and push
// notifications through ntfy. Off unless remote.json (in the app's settings folder) enables it;
// `npm run phone` creates that file and prints what to set up on the phone.
//
// The server binds to the Tailscale address only (100.64.0.0/10), never to the LAN or to
// every interface, and every request must carry the key from remote.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const DEFAULTS = {
  enabled: false,
  port: 7841,
  key: null,             // required on every request (?k=...)
  ntfyTopic: null,       // push off when null
  ntfyServer: 'https://ntfy.sh',
  pushDetail: false,     // false: generic text only ("A workflow needs your answer"); true: titles too
  pushWhenIdleSec: 120,  // push only when the PC has been idle that long (0: always)
};

function userDataDir() {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Vigie');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Vigie');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Vigie');
}
const configFile = dir => path.join(dir || userDataDir(), 'remote.json');

function loadConfig(dir) {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(configFile(dir), 'utf8')) }; } catch { return { ...DEFAULTS }; }
}
const newKey = () => crypto.randomBytes(18).toString('base64url');
const newTopic = () => 'vigie-' + crypto.randomBytes(12).toString('hex');

// Tailscale hands out addresses in 100.64.0.0/10.
function tailscaleAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      const [p, q] = a.address.split('.').map(Number);
      if (p === 100 && q >= 64 && q <= 127) return a.address;
    }
  }
  return null;
}

// ---------- the summary the phone sees ----------
function summarize(state) {
  const flows = (state.workflows || []).slice(0, 8).map(w => ({
    title: w.title,
    stage: w.stage && w.stage !== w.title ? w.stage : null,
    progress: w.progress ? `${w.progress.index}/${w.progress.total}` : null,
    project: w.project,
    state: w.waiting && w.waiting.kind !== 'maybe' ? 'needs-you'
      : w.state === 'live' ? 'live'
      : w.yourTurn ? 'your-turn'
      : w.state,                                  // ended | interrupted
    need: w.waiting && w.waiting.kind !== 'maybe' ? w.waiting.kind : null,
    agents: { running: w.counts.running, done: w.counts.done, total: w.counts.total },
    stageAgents: { done: w.counts.stageDone, total: w.counts.stageTotal },
    startedAt: w.startedAt || null,
    lastActivity: w.lastActivity || null,
    tokens: w.tokens || 0,
  }));
  const p = state.plan || {};
  return {
    at: state.now || Date.now(),
    demo: !!state.demo,
    counts: {
      live: flows.filter(f => f.state === 'live' || f.state === 'needs-you').length,
      needsYou: flows.filter(f => f.state === 'needs-you').length,
      yourTurn: flows.filter(f => f.state === 'your-turn').length,
      agents: (state.totals && state.totals.running) || 0,
    },
    tokensToday: Math.round((state.usage && state.usage.today && state.usage.today.tok) || 0),
    // At API list prices (prices.js), cache reads included: a yardstick, not what the plan costs.
    usd: state.usage && state.usage.week ? {
      today: Math.round(((state.usage.today && state.usage.today.usd) || 0) * 100) / 100,
      week: Math.round((state.usage.week.usd || 0) * 100) / 100,   // since the plan's weekly reset (calendar week until known)
    } : null,
    plan: p.session || p.week ? { session: p.session || null, week: p.week || null, models: state.prefs && state.prefs.modelLimits === false ? [] : p.models || [] } : null,
    workflows: flows,
  };
}

// ---------- the live page (opened from the widget, or added to the home screen) ----------
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Vigie">
<title>Vigie</title><style>
:root{--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--mute:#7a7a75;--line:#e4e4df;--live:#2f8f5b;--need:#d9731a;--turn:#3b6fd1;--off:#a3a39e}
@media (prefers-color-scheme:dark){:root{--bg:#111112;--card:#1b1b1d;--fg:#ececea;--mute:#8d8d88;--line:#2a2a2d;--live:#4fc184;--need:#f0913a;--turn:#6f9bf0;--off:#66666a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.35 -apple-system,system-ui,sans-serif;padding:max(16px,env(safe-area-inset-top)) 16px 32px}
h1{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--mute);margin:0 0 12px;display:flex;justify-content:space-between}
html,body{overflow-x:hidden}.top{display:flex;gap:8px;margin-bottom:12px}.k{flex:1 1 0;min-width:0;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px}
.k b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.k span{font-size:12px;color:var(--mute)}
.bar{height:6px;border-radius:3px;background:var(--line);overflow:hidden;margin-top:6px}.bar i{display:block;height:100%;background:var(--fg)}.bar.m{height:2px;margin-top:4px}.bar.m i{background:#9b2218}
.f{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:8px;border-left:4px solid var(--off)}
.f.live{border-left-color:var(--live)}.f.needs-you{border-left-color:var(--need)}.f.your-turn{border-left-color:var(--turn)}
.f{min-width:0;overflow:hidden}.t{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.s{color:var(--mute);font-size:13px;margin-top:2px;overflow-wrap:anywhere}
.tag{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em}.needs-you .tag{color:var(--need)}.live .tag{color:var(--live)}.your-turn .tag{color:var(--turn)}
.cost{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px;margin-bottom:12px;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
.cost span{display:block;font-size:12px;font-weight:400;color:var(--mute)}
.empty,.err{color:var(--mute);text-align:center;padding:40px 0}
</style></head><body><h1><span>Vigie</span><span id="ago"></span></h1><div id="app"><div class="empty">Loading</div></div>
<script>
const key=new URLSearchParams(location.search).get('k')||'';
const usd=v=>'$'+(v>=100?Math.round(v).toLocaleString('en-US'):v.toFixed(v>=10?0:2));
const fmt=n=>n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?Math.round(n/1e3)+'k':String(n);
const dur=ms=>{const m=Math.max(0,Math.round(ms/6e4));return m<60?m+' min':Math.floor(m/60)+' h '+(m%60)+' min'};
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const label={'needs-you':'Needs you','live':'Running','your-turn':'Your turn','ended':'Done','interrupted':'Stopped'};
let last=0;
function draw(d){last=d.at;const p=d.plan&&d.plan.session;
let h='<div class="top"><div class="k"><b>'+d.counts.live+'</b><span>active</span></div><div class="k"><b>'+d.counts.agents+'</b><span>agents</span></div>'
+'<div class="k"><b>'+(p?Math.round(p.pct)+'%':fmt(d.tokensToday))+'</b><span>'+(p?'session':'tokens')+'</span>'+(p?'<div class="bar"><i style="width:'+Math.min(100,p.pct)+'%"></i></div>':'')+((d.plan&&d.plan.models)||[]).map(m=>'<div class="bar m"><i style="width:'+Math.min(100,m.pct)+'%"></i></div>').join('')+'</div></div>';
if(d.usd)h+='<div class="cost">'+usd(d.usd.week)+' <span>this week ·'+usd(d.usd.today)+' today · at API prices, not your plan</span></div>';
if(!d.workflows.length)h+='<div class="empty">Nothing running</div>';
for(const w of d.workflows){const bits=[];if(w.stage)bits.push(esc(w.stage));if(w.progress)bits.push('stage '+w.progress);
if(w.agents.total)bits.push(w.agents.running?w.agents.running+' running, '+w.agents.done+'/'+w.agents.total+' done':w.agents.done+'/'+w.agents.total+' agents');
if(w.startedAt)bits.push(dur((w.state==='live'||w.state==='needs-you'?d.at:w.lastActivity)-w.startedAt));
h+='<div class="f '+w.state+'"><div class="tag">'+(w.need==='question'?'Needs your answer':w.need?'Needs permission':label[w.state]||w.state)+'</div><div class="t">'+esc(w.title)+'</div><div class="s">'+esc(w.project)+(bits.length?' · '+bits.join(' · '):'')+'</div></div>'}
document.getElementById('app').innerHTML=h}
async function tick(){try{const r=await fetch('state?k='+encodeURIComponent(key),{cache:'no-store'});if(!r.ok)throw 0;draw(await r.json())}catch(e){if(!last)document.getElementById('app').innerHTML='<div class="err">PC unreachable</div>'}
document.getElementById('ago').textContent=last?Date.now()-last<60e3?'live':dur(Date.now()-last)+' ago':''}
tick();setInterval(tick,3000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)tick()});
</script></body></html>`;

// ---------- server + push ----------
class Remote {
  constructor({ dir, log = () => {}, idleSeconds = () => 0 } = {}) {
    this.cfg = loadConfig(dir);
    this.log = log;
    this.idleSeconds = idleSeconds;
    this.summary = null;
    this.server = null;
    this.address = null;
    this.timer = null;
  }
  get enabled() { return !!(this.cfg.enabled && this.cfg.key); }

  start() {
    if (!this.enabled) return;
    this.bind();
    // Tailscale may come up after Vigie, or change address: check twice a minute.
    this.timer = setInterval(() => this.bind(), 30e3);
  }
  stop() { clearInterval(this.timer); if (this.server) this.server.close(); this.server = null; }

  bind() {
    const addr = tailscaleAddress();
    if (addr === this.address && this.server) return;
    if (this.server) { this.server.close(); this.server = null; }
    this.address = null;
    if (!addr) return;
    const srv = http.createServer((req, res) => this.handle(req, res));
    srv.on('error', e => { this.log('phone server: ' + e.message); if (this.server === srv) { this.server = null; this.address = null; } });
    srv.listen(this.cfg.port, addr, () => { this.server = srv; this.address = addr; this.log(`phone server on http://${addr}:${this.cfg.port}`); });
  }

  handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const k = u.searchParams.get('k') || '';
    const ok = k.length === this.cfg.key.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(this.cfg.key));
    const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body); };
    if (req.method !== 'GET') return send(405, 'text/plain', 'method not allowed');
    if (!ok) return send(403, 'text/plain', 'forbidden');
    if (u.pathname === '/state') return send(200, 'application/json', JSON.stringify(this.summary || { at: Date.now(), counts: { live: 0, needsYou: 0, yourTurn: 0, agents: 0 }, tokensToday: 0, plan: null, workflows: [] }));
    if (u.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (u.pathname === '/widget.js') {
      const file = path.join(__dirname, '..', 'phone', 'vigie-widget.js');
      let src = fs.readFileSync(file, 'utf8');
      const base = `http://${this.address}:${this.cfg.port}`;
      src = src.replace(/^const BASE = .*$/m, `const BASE = ${JSON.stringify(base)};`)
               .replace(/^const KEY = .*$/m, `const KEY = ${JSON.stringify(this.cfg.key)};`);
      return send(200, 'text/plain; charset=utf-8', src);
    }
    send(404, 'text/plain', 'not found');
  }

  update(state) { if (this.enabled) this.summary = summarize(state); }

  // generic: text without any title or project; detailed: what the desktop toast says.
  push({ generic, title, body, priority = 3, tags = [] }) {
    const c = this.cfg;
    if (!c.enabled || !c.ntfyTopic || typeof fetch !== 'function') return;
    if (c.pushWhenIdleSec > 0 && this.idleSeconds() < c.pushWhenIdleSec) return;
    const msg = c.pushDetail ? { title, message: body || generic } : { title: 'Vigie', message: generic };
    fetch(c.ntfyServer.replace(/\/$/, '') + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: c.ntfyTopic, priority, tags, ...msg }),
    }).catch(e => this.log('ntfy: ' + e.message));
  }
}

module.exports = { Remote, summarize, loadConfig, configFile, userDataDir, tailscaleAddress, newKey, newTopic, DEFAULTS };
