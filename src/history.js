'use strict';
// Usage history: what every session and agent consumed, day by day, kept in CSV files so it
// outlives the transcripts (Claude Code deletes them after `cleanupPeriodDays`, 30 by default).
//
// One file per month, <dir>/YYYY-MM.csv, one row per
//   date, project, model, origin (session | agent), pipeline, stage, agent type
// with the number of responses, the tokens (input, output, cache writes, cache reads) and the
// cost at API list prices.
//
// Every transcript on the machine is read once at start, then only the new bytes. A day is
// rewritten from the transcripts when they hold at least as much as the file says for that
// day; when they hold less (older transcripts deleted), the file's rows are kept. So the files
// keep growing back in time, and a day seen only in part is completed on the next run.
//
// The stage of a response is the slash command, Skill or Workflow last started in its session,
// until another one starts or the session is quiet for 45 minutes. An agent's responses take
// the stage that was current in its session when the agent started; an agent started outside
// any stage gets the pipeline its definition is filed under (agents/<pipeline>/<type>.md).

const fs = require('fs');
const path = require('path');
const { cost } = require('./prices');
const { NOT_A_STAGE } = require('./collector');

const BUDGET_PER_TICK = 16 << 20;   // bytes read per tick during the first pass
const QUIET = 45 * 60e3;            // a stage ends after this long without activity
const FLUSH_EVERY = 5 * 60e3;

const re = {
  id: /"message":\{[^{}]*?"id":"(msg_[^"]+)"/,
  model: /"model":"(claude-[^"]+)"/,
  ts: /"timestamp":"([^"]+)"/g,
  inp: /"input_tokens":(\d+)/,
  out: /"output_tokens":(\d+)/,
  cw: /"cache_creation_input_tokens":(\d+)/,
  cr: /"cache_read_input_tokens":(\d+)/,
  cw5: /"ephemeral_5m_input_tokens":(\d+)/,
  cw1h: /"ephemeral_1h_input_tokens":(\d+)/,
  speed: /"speed":"(\w+)"/,
  cwd: /"cwd":"((?:[^"\\]|\\.)*)"/,
  command: /<command-name>\/?([^<]+)<\/command-name>/,
  skill: /"name":"Skill","input":\{"skill":"([^"]+)"/,
  workflow: /"name":"Workflow","input":\{(?:[^{}]*?"name":"([^"]+)")?/,
};

const COLUMNS = ['date', 'project', 'model', 'origin', 'pipeline', 'stage', 'agent_type', 'responses',
  'input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens', 'cost_usd'];
const NUMS = ['n', 'inp', 'out', 'cw', 'cr', 'usd'];

const pad = n => String(n).padStart(2, '0');
const dayOf = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const csvCell = v => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

class UsageHistory {
  constructor(projectsDir, outDir) {
    this.dir = projectsDir;
    this.out = outDir;
    this.files = new Map();      // transcript path -> reading state
    this.agg = new Map();        // key -> { day, proj, model, origin, sid, agent, stage, n, inp, out, cw, cr, usd }
    this.timeline = new Map();   // session id -> [[t, stage or ''], ...] in time order
    this.agentStart = new Map(); // agent id -> first timestamp
    this.agentType = new Map();  // agent id -> type, from its meta file
    this.commands = new Map();   // skill name + cwd -> is one of the user's commands
    this.agentDirs = new Map();  // agents root -> (agent type -> pipeline folder), read once per flush
    this.lastList = 0;
    this.lastFlush = 0;
    this.ready = false;          // first pass done
    this.flushedOnce = false;
    this.error = null;
  }

  listFiles() {
    const out = [];
    const walk = (d, depth) => {
      let names;
      try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (depth < 3 && e.name !== 'tool-results' && e.name !== 'memory') walk(p, depth + 1); continue; }
        if (!e.name.endsWith('.jsonl')) continue;
        let st; try { st = fs.statSync(p); } catch { continue; }
        out.push({ p, size: st.size, mtime: st.mtimeMs });
      }
    };
    walk(this.dir, 0);
    // Sessions before their agents, so a stage is usually known before its agents are read.
    return out.sort((a, b) => (/[\\/]subagents[\\/]/.test(a.p) ? 1 : 0) - (/[\\/]subagents[\\/]/.test(b.p) ? 1 : 0));
  }

  newFile(x) {
    const parts = x.p.split(/[\\/]/);
    const i = parts.lastIndexOf('subagents');
    const agentM = /agent-([^\\/]+)\.jsonl$/.exec(x.p);
    const agent = i > 0 && agentM ? agentM[1] : null;
    const sid = i > 0 ? parts[i - 1] : parts[parts.length - 1].replace(/\.jsonl$/, '');
    const pi = parts.lastIndexOf('projects');
    if (agent && !this.agentType.has(agent)) {
      let type = '';
      try { type = JSON.parse(fs.readFileSync(x.p.replace(/\.jsonl$/, '.meta.json'), 'utf8')).agentType || ''; } catch {}
      this.agentType.set(agent, type);
    }
    return { p: x.p, sid, agent, folder: pi >= 0 ? parts[pi + 1] || '?' : '?', cwd: null, stage: '', lastT: 0,
      pos: 0, rest: Buffer.alloc(0), size: x.size, mtime: x.mtime, ids: new Map() };
  }

  // A Skill call starts a stage only when it is one of the user's own commands
  // (<pipeline>/<step>.md under commands/, in ~/.claude or in the project): the skills Claude
  // picks up by itself (a chart, a document format) are not stages.
  isCommand(name, cwd) {
    const i = name.indexOf(':');
    if (i <= 0) return false;
    const key = name + '\u0001' + (cwd || '');
    if (this.commands.has(key)) return this.commands.get(key);
    const rel = path.join('commands', name.slice(0, i), name.slice(i + 1) + '.md');
    const roots = [path.dirname(this.dir)];
    if (cwd) roots.push(path.join(cwd, '.claude'));
    const yes = roots.some(r => { try { return fs.statSync(path.join(r, rel)).isFile(); } catch { return false; } });
    this.commands.set(key, yes);
    return yes;
  }

  // Pipeline an agent type belongs to, from where its definition lives: agents/<pipeline>/<type>.md,
  // in ~/.claude or in the project. Used for agents started outside any stage.
  agentPipeline(type, cwd) {
    if (!type) return '';
    const roots = [path.join(path.dirname(this.dir), 'agents')];
    if (cwd) roots.push(path.join(cwd, '.claude', 'agents'));
    for (const r of roots) {
      let idx = this.agentDirs.get(r);
      if (!idx) {
        idx = new Map();
        for (const d of (() => { try { return fs.readdirSync(r, { withFileTypes: true }); } catch { return []; } })()) {
          if (!d.isDirectory() && !d.isSymbolicLink()) continue;   // pipeline folders may be links (junctions)
          for (const f of (() => { try { return fs.readdirSync(path.join(r, d.name)); } catch { return []; } })()) {
            if (f.endsWith('.md')) idx.set(f.slice(0, -3), d.name);
          }
        }
        this.agentDirs.set(r, idx);
      }
      if (idx.has(type)) return idx.get(type);
    }
    return '';
  }

  project(f) {
    return f.cwd ? f.cwd.split(/[\\/]+/).filter(Boolean).pop() || f.cwd : f.folder;
  }

  setStage(f, t, stage) {
    if (f.stage === stage) return;
    f.stage = stage;
    let tl = this.timeline.get(f.sid);
    if (!tl) this.timeline.set(f.sid, (tl = []));
    tl.push([t, stage]);
  }

  stageAt(sid, t) {
    const tl = this.timeline.get(sid);
    if (!tl) return '';
    let s = '';
    for (const [at, st] of tl) { if (at > t) break; s = st; }
    return s;
  }

  ingest(line, f) {
    if (!f.cwd) {
      const m = re.cwd.exec(line);
      if (m) { try { f.cwd = JSON.parse('"' + m[1] + '"'); } catch { f.cwd = m[1]; } }
    }
    let t = null, m;
    re.ts.lastIndex = 0;
    while ((m = re.ts.exec(line))) t = m[1];
    t = t ? Date.parse(t) : NaN;
    if (!isFinite(t)) return;

    if (f.agent) {
      const s = this.agentStart.get(f.agent);
      if (!s || t < s) this.agentStart.set(f.agent, t);
    } else {
      // Stage markers, in the session's own transcript only.
      if (f.lastT && t - f.lastT > QUIET && f.stage) this.setStage(f, t, '');
      f.lastT = Math.max(f.lastT, t);
      if (line.indexOf('"type":"user"') >= 0 && line.indexOf('"tool_result"') < 0) {
        const c = re.command.exec(line);
        if (c && !NOT_A_STAGE.has(c[1].trim())) this.setStage(f, t, c[1].trim().replace(/^\//, ''));
      } else if (line.indexOf('"type":"assistant"') >= 0) {
        const s = re.skill.exec(line);
        if (s) { if (this.isCommand(s[1], f.cwd)) this.setStage(f, t, s[1]); }
        else if (line.indexOf('"name":"Workflow"') >= 0) {
          const w = re.workflow.exec(line);
          this.setStage(f, t, 'workflow:' + ((w && w[1]) || 'workflow'));
        }
      }
    }

    if (line.indexOf('"usage"') < 0 || line.indexOf('"assistant"') < 0) return;
    const id = re.id.exec(line);
    if (!id) return;
    const model = (re.model.exec(line) || [])[1];
    if (!model) return;
    const n = r => { const x = r.exec(line); return x ? Number(x[1]) : 0; };
    const u = { inp: n(re.inp), out: n(re.out), cw: n(re.cw), cr: n(re.cr), cw5: n(re.cw5), cw1h: n(re.cw1h) };
    const vals = { n: 1, inp: u.inp, out: u.out, cw: u.cw, cr: u.cr, usd: cost(model, u, (re.speed.exec(line) || [])[1]) };
    if (!vals.inp && !vals.out && !vals.cw && !vals.cr) return;
    const day = dayOf(t), proj = this.project(f);
    // An agent's stage is settled when the history is written; a session's is the current one.
    const key = f.agent ? [day, proj, model, 'agent', f.agent].join('\u0001') : [day, proj, model, 'session', f.stage].join('\u0001');
    // A response streamed over several lines repeats its id: keep the fullest one.
    const prev = f.ids.get(id[1]);
    if (prev) {
      if (vals.inp + vals.out + vals.cw < prev.vals.inp + prev.vals.out + prev.vals.cw) return;
      this.add(prev.key, prev.vals, -1);
    }
    f.ids.set(id[1], { key, vals });
    if (!this.agg.has(key)) this.agg.set(key, { day, proj, model, origin: f.agent ? 'agent' : 'session', sid: f.sid, agent: f.agent, cwd: f.cwd, stage: f.agent ? null : f.stage, n: 0, inp: 0, out: 0, cw: 0, cr: 0, usd: 0 });
    this.add(key, vals, 1);
  }

  add(key, vals, sign) {
    const a = this.agg.get(key);
    if (!a) return;
    for (const k of NUMS) a[k] += sign * vals[k];
  }

  readSome(f, budget) {
    const len = Math.min(f.size - f.pos, budget);
    if (len <= 0) return 0;
    const buf = Buffer.alloc(len);
    let fd;
    try { fd = fs.openSync(f.p, 'r'); fs.readSync(fd, buf, 0, len, f.pos); } catch { return 0; } finally { if (fd !== undefined) fs.closeSync(fd); }
    f.pos += len;
    const data = f.rest.length ? Buffer.concat([f.rest, buf]) : buf;
    let start = 0;
    for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, start)) {
      this.ingest(data.toString('utf8', start, i), f);
      start = i + 1;
    }
    f.rest = data.subarray(start);
    return len;
  }

  update(now) {
    try {
      if (now - this.lastList > 30000 || !this.lastList) {
        this.lastList = now;
        for (const x of this.listFiles()) {
          const f = this.files.get(x.p);
          if (!f) this.files.set(x.p, this.newFile(x));
          else { f.size = x.size; f.mtime = x.mtime; }
        }
      } else {
        for (const f of this.files.values()) {
          if (now - f.mtime > 3600e3) continue;
          try { const st = fs.statSync(f.p); f.size = st.size; f.mtime = st.mtimeMs; } catch {}
        }
      }
      let budget = BUDGET_PER_TICK, pending = 0;
      for (const f of this.files.values()) {
        if (budget > 0 && f.pos < f.size) budget -= this.readSome(f, budget);
        pending += f.size - f.pos;
        // A transcript read to the end and quiet for an hour will not repeat a response id.
        if (f.pos >= f.size && now - f.mtime > 3600e3 && f.ids.size) f.ids = new Map();
      }
      if (!pending && !this.ready) this.ready = true;
      if (this.ready && (!this.flushedOnce || now - this.lastFlush > FLUSH_EVERY)) this.flush(now);
    } catch (e) {
      this.error = String(e && e.message || e);
    }
  }

  // Rows per day, agents given the stage their session was at when they started.
  rows() {
    this.agentDirs = new Map();   // agent definitions may have been added since the last flush
    const byKey = new Map();
    for (const a of this.agg.values()) {
      if (!a.n) continue;
      const stage = a.origin === 'agent' ? this.stageAt(a.sid, this.agentStart.get(a.agent) || 0) : a.stage;
      const type = a.origin === 'agent' ? this.agentType.get(a.agent) || '' : '';
      const i = stage.indexOf(':');
      const row = { date: a.day, project: a.proj, model: a.model, origin: a.origin, pipeline: i > 0 ? stage.slice(0, i) : a.origin === 'agent' && !stage ? this.agentPipeline(type, a.cwd) : '', stage, agent_type: type };
      const key = COLUMNS.slice(0, 7).map(c => row[c]).join('\u0001');
      let r = byKey.get(key);
      if (!r) byKey.set(key, (r = { ...row, n: 0, inp: 0, out: 0, cw: 0, cr: 0, usd: 0 }));
      for (const k of NUMS) r[k] += a[k];
    }
    const days = new Map();
    for (const r of byKey.values()) { let d = days.get(r.date); if (!d) days.set(r.date, (d = [])); d.push(r); }
    return days;
  }

  readMonth(file) {
    const days = new Map();
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return days; }
    const lines = text.split(/\r?\n/).filter(Boolean);
    const head = parseCsvLine(lines.shift() || '');
    for (const line of lines) {
      const v = parseCsvLine(line);
      const o = {}; head.forEach((h, i) => (o[h] = v[i]));
      if (!o.date) continue;
      let d = days.get(o.date); if (!d) days.set(o.date, (d = { line: [], tok: 0 }));
      d.line.push(line);
      d.tok += Number(o.input_tokens || 0) + Number(o.output_tokens || 0) + Number(o.cache_write_tokens || 0);
    }
    return days;
  }

  flush(now) {
    this.lastFlush = now;
    this.flushedOnce = true;
    fs.mkdirSync(this.out, { recursive: true });
    const computed = this.rows();
    const months = new Map();
    for (const day of computed.keys()) { const m = day.slice(0, 7); if (!months.has(m)) months.set(m, []); months.get(m).push(day); }
    for (const [month] of months) {
      const file = path.join(this.out, month + '.csv');
      const old = this.readMonth(file);
      const allDays = [...new Set([...old.keys(), ...months.get(month)])].sort();
      const out = [COLUMNS.join(',')];
      for (const day of allDays) {
        const rows = computed.get(day);
        const tok = rows ? rows.reduce((s, r) => s + r.inp + r.out + r.cw, 0) : 0;
        const prev = old.get(day);
        // The transcripts win unless they hold less than the file (some were deleted since).
        if (rows && (!prev || tok >= prev.tok)) {
          rows.sort((a, b) => b.usd - a.usd);
          for (const r of rows) out.push([r.date, r.project, r.model, r.origin, r.pipeline, r.stage, r.agent_type, r.n, r.inp, r.out, r.cw, r.cr, r.usd.toFixed(4)].map(csvCell).join(','));
        } else if (prev) out.push(...prev.line);
      }
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, out.join('\n') + '\n');
      fs.renameSync(tmp, file);
    }
  }
}

module.exports = { UsageHistory, COLUMNS };
