'use strict';
// Token usage across every session and agent on the machine, from the transcripts.
// Each assistant response records its usage; a response streamed over several lines repeats
// the same message id, so responses are deduplicated by id.
// Claude Code does not store plan limits locally, so this reports tokens, not a % of quota.

const fs = require('fs');
const path = require('path');

const WEEK = 7 * 24 * 3600e3;
const BUCKET = 10 * 60e3;          // 10-minute buckets for the 5-hour curve
const BUDGET_PER_TICK = 24 << 20;  // bytes read per tick during the first pass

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
};
const { cost } = require('./prices');

function family(model) {
  const m = /claude-(opus|sonnet|haiku|fable)/.exec(model || '');
  return m ? m[1] : 'other';
}

class UsageMeter {
  constructor(projectsDir) {
    this.dir = projectsDir;
    this.files = new Map();   // path -> { pos, rest, size }
    this.msgs = new Map();    // message id -> { t, fam, tok, out, cr }
    this.lastList = 0;
    this.weekStart = null;    // start of the plan's weekly window (reset - 7 days), when known
    this.pendingBytes = 0;
    this.totalBytes = 0;
  }

  listFiles(now) {
    const out = [];
    const cutoff = now - WEEK;
    const walk = (d, depth) => {
      let names;
      try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (depth < 3 && e.name !== 'tool-results' && e.name !== 'memory') walk(p, depth + 1); continue; }
        if (!e.name.endsWith('.jsonl')) continue;
        let st; try { st = fs.statSync(p); } catch { continue; }
        if (st.mtimeMs >= cutoff) out.push({ p, size: st.size, mtime: st.mtimeMs });
      }
    };
    walk(this.dir, 0);
    // Newest first, so the recent window is right within the first seconds.
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  // Session a transcript belongs to: <session>.jsonl, or <session>/subagents/agent-*.jsonl.
  static sessionOf(file) {
    const parts = file.split(/[\\/]/);
    const i = parts.lastIndexOf('subagents');
    return i > 0 ? parts[i - 1] : parts[parts.length - 1].replace(/\.jsonl$/, '');
  }

  static agentOf(file) {
    const m = /agent-([^\\/]+)\.jsonl$/.exec(file);
    return m ? m[1] : null;
  }

  // Project of a transcript: the last folder of the working directory its records carry,
  // else the encoded project folder it sits in.
  static projectOf(f, line) {
    if (!f.cwd) {
      const m = re.cwd.exec(line);
      if (m) { try { f.cwd = JSON.parse('"' + m[1] + '"'); } catch { f.cwd = m[1]; } }
    }
    if (f.cwd) return f.cwd.split(/[\\/]+/).filter(Boolean).pop() || f.cwd;
    const parts = f.p.split(/[\\/]/);
    const i = parts.lastIndexOf('projects');
    return i >= 0 && parts[i + 1] ? parts[i + 1] : '?';
  }

  ingest(line, f) {
    const sid = f.sid, agent = f.agent;
    const proj = UsageMeter.projectOf(f, line);
    if (line.indexOf('"usage"') < 0 || line.indexOf('"assistant"') < 0) return;
    const id = re.id.exec(line);
    if (!id) return;
    // The record's own timestamp is the last one on the line.
    let t = null, m;
    re.ts.lastIndex = 0;
    while ((m = re.ts.exec(line))) t = m[1];
    t = t ? Date.parse(t) : NaN;
    if (!isFinite(t)) return;
    const n = r => { const x = r.exec(line); return x ? Number(x[1]) : 0; };
    const inp = n(re.inp), out = n(re.out), cw = n(re.cw), cr = n(re.cr);
    const model = (re.model.exec(line) || [])[1];
    const usd = cost(model, { inp, out, cw, cr, cw5: n(re.cw5), cw1h: n(re.cw1h) }, (re.speed.exec(line) || [])[1]);
    const rec = { t, sid, agent, proj, fam: family(model), tok: inp + out + cw, out, cr, usd };
    const prev = this.msgs.get(id[1]);
    if (!prev || rec.tok >= prev.tok) this.msgs.set(id[1], rec);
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
    if (now - this.lastList > 10000) {
      this.lastList = now;
      for (const x of this.listFiles(now)) {
        const f = this.files.get(x.p);
        if (!f) this.files.set(x.p, { p: x.p, sid: UsageMeter.sessionOf(x.p), agent: UsageMeter.agentOf(x.p), pos: 0, rest: Buffer.alloc(0), size: x.size, mtime: x.mtime });
        else { if (x.size < f.pos) { f.pos = 0; f.rest = Buffer.alloc(0); } f.size = x.size; }
      }
    } else {
      // Between listings, only re-stat files that are growing (recently written).
      for (const f of this.files.values()) {
        if (now - f.mtime > 3600e3) continue;
        try { const st = fs.statSync(f.p); f.size = st.size; f.mtime = st.mtimeMs; } catch {}
      }
    }
    let budget = BUDGET_PER_TICK;
    let pending = 0, total = 0;
    const order = [...this.files.values()].sort((a, b) => b.mtime - a.mtime);
    for (const f of order) {
      if (budget > 0 && f.pos < f.size) budget -= this.readSome(f, budget);
      pending += f.size - f.pos;
      total += f.size;
    }
    this.pendingBytes = pending;
    this.totalBytes = total;
    if (this.msgs.size > 5000) for (const [k, r] of this.msgs) if (now - r.t > WEEK) this.msgs.delete(k);
  }

  // Tokens of a workflow: its agents, plus the session itself while the workflow ran
  // (the orchestration). Valid after snapshot().
  workflowTokens(sid, agentIds, t0, t1) {
    let n = 0;
    for (const id of agentIds) n += (this.byAgent && this.byAgent.get(id)) || 0;
    const main = (this.mainBySession && this.mainBySession.get(sid)) || [];
    for (const r of main) if (r.t >= t0 && r.t <= t1) n += r.tok;
    return n;
  }

  snapshot(now) {
    this.update(now);
    const h5 = now - 5 * 3600e3;
    const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
    // The week is the plan's: since its last weekly reset. Until the plan has been read, or
    // without a weekly limit, the calendar week (Monday 00:00 local; setDate keeps local
    // midnight across DST). A reset that has just passed starts the next window.
    let weekStart, weekBasis = 'plan';
    if (this.weekStart) {
      weekStart = this.weekStart;
      while (weekStart + WEEK <= now) weekStart += WEEK;
    } else {
      const week0 = new Date(day0); week0.setDate(week0.getDate() - (week0.getDay() + 6) % 7);
      weekStart = week0.getTime(); weekBasis = 'calendar';
    }
    const nBuckets = 30;
    const series = new Array(nBuckets).fill(0);
    const days = new Array(7).fill(0);
    const sum = () => ({ tok: 0, out: 0, cr: 0, usd: 0, by: {}, usdBy: {}, models: {}, projects: {} });
    const usdDays = new Array(7).fill(0);
    const w5 = sum(), today = sum(), week = sum();
    let last10 = 0;
    const bySession = {};
    // For tokens per workflow: each agent's total, and the main session's responses over time.
    this.byAgent = new Map();
    this.mainBySession = new Map();
    const add = (s, r) => {
      s.tok += r.tok; s.out += r.out; s.cr += r.cr; s.usd += r.usd;
      s.by[r.fam] = (s.by[r.fam] || 0) + r.tok;
      s.usdBy[r.fam] = (s.usdBy[r.fam] || 0) + r.usd;
      // Per model, split between the sessions' own turns and their agents; per project.
      const m = s.models[r.fam] || (s.models[r.fam] = { tok: 0, usd: 0, main: 0, agents: 0 });
      m.tok += r.tok; m.usd += r.usd;
      if (r.agent) m.agents += r.usd; else m.main += r.usd;
      s.projects[r.proj] = (s.projects[r.proj] || 0) + r.usd;
    };
    for (const r of this.msgs.values()) {
      if (r.t < now - WEEK || r.t > now + 60e3) continue;
      if (r.agent) this.byAgent.set(r.agent, (this.byAgent.get(r.agent) || 0) + r.tok);
      else { let a = this.mainBySession.get(r.sid); if (!a) this.mainBySession.set(r.sid, (a = [])); a.push(r); }
      if (r.t >= weekStart) {
        add(week, r);
        const d = (new Date(r.t).getDay() + 6) % 7;   // 0 = Monday ... 6 = Sunday
        days[d] += r.tok; usdDays[d] += r.usd;
      }
      if (r.t >= day0.getTime()) { add(today, r); bySession[r.sid] = (bySession[r.sid] || 0) + r.tok; }
      if (r.t >= h5) {
        add(w5, r);
        const b = Math.min(nBuckets - 1, Math.floor((r.t - h5) / BUCKET));
        series[b] += r.tok;
      }
      if (r.t >= now - 10 * 60e3) last10 += r.tok;
    }
    return {
      ready: this.pendingBytes === 0,
      progress: this.totalBytes ? 1 - this.pendingBytes / this.totalBytes : 0,
      window5h: w5, today, week: { ...week, since: weekStart, basis: weekBasis }, series, days, usdDays, bySession,
      perMinute: Math.round(last10 / 10),
    };
  }
}

module.exports = { UsageMeter };
