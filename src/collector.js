'use strict';
// Reads Claude Code's own files and turns them into a live picture of what is running.
// No hooks, no cooperation from the workflows: everything below is already on disk,
// in the same layout on Windows, macOS and Linux.
//
//   <root>/sessions/<pid>.json                      one file per open Claude session (status busy/idle)
//   <root>/projects/<slug>/<sessionId>.jsonl        the session transcript (stages come from here)
//   <root>/projects/<slug>/<sessionId>/subagents/   agent-<id>.meta.json + agent-<id>.jsonl per agent

const fs = require('fs');
const path = require('path');
const os = require('os');
const { UsageMeter } = require('./usage');
const { PipelineCatalog } = require('./pipelines');

const ROOT = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

const CFG = {
  recentHours: 6,            // sessions that ended this recently stay visible
  initialTailBytes: 4 << 20, // how much of an existing transcript to read on first sight
  maxReadPerTick: 8 << 20,
  staleMinutes: 30,          // an unfinished agent silent this long in an idle session is treated as interrupted
  keepDoneSeconds: 600,      // finished agents stay in the list this long
};

// Built-in commands that are not a "stage" of anything.
const NOT_A_STAGE = new Set([
  'compact', 'clear', 'model', 'config', 'cost', 'help', 'status', 'context', 'fast', 'resume',
  'mcp', 'login', 'logout', 'memory', 'permissions', 'doctor', 'init', 'export', 'agents', 'hooks',
  'ide', 'theme', 'vim', 'usage', 'rewind', 'add-dir', 'bug', 'review', 'artifacts', 'workflows',
  'plugin', 'plugins', 'effort', 'statusline', 'terminal-setup', 'upgrade', 'exit', 'quit',
]);

// ---------- "is it waiting for me?" ----------
// A tool call without a result is either still running or waiting for the user.
// Questions and plan approvals always wait for the user. Quick tools (Read, Edit...) that
// stay unanswered for several seconds are almost always held by a permission prompt.
// Shell commands can legitimately run long, so they only count as "maybe" after a while.
const ASKS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const QUICK = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Skill']);
const SHELL = new Set(['Bash', 'PowerShell']);
const LONG_OK = new Set(['Agent', 'Task', 'Workflow', 'Monitor', 'TaskOutput', 'ScheduleWakeup']);

function trackTools(pending, o, t) {
  const msg = o.message;
  if (!msg || !Array.isArray(msg.content)) return;
  for (const c of msg.content) {
    if (o.type === 'assistant' && c.type === 'tool_use') {
      // Calls made together come back together: a quick call batched with a slow one
      // (an agent, a long command) has no result until the slow one ends. Keep the batch
      // id, and keep slow calls too, marked, so quick ones in their batch are not misread.
      const slow = LONG_OK.has(c.name) || !!(c.input && c.input.run_in_background);
      pending.set(c.id, { name: c.name, at: t || Date.now(), batch: msg.id || null, slow });
    } else if (o.type === 'user' && c.type === 'tool_result') {
      pending.delete(c.tool_use_id);
    }
  }
}

function waitingFrom(pending, now, busy) {
  let best = null;
  const slowBatches = new Set();
  for (const p of pending.values()) if (p.batch && (p.slow || SHELL.has(p.name))) slowBatches.add(p.batch);
  for (const p of pending.values()) {
    if (p.slow) continue;
    const age = now - p.at;
    let kind = null;
    if (ASKS.has(p.name)) kind = 'question';
    else if (!busy) continue;
    else if ((QUICK.has(p.name) || p.name.startsWith('mcp__')) && age > 8000 && !slowBatches.has(p.batch)) kind = 'permission';
    else if (SHELL.has(p.name) && age > 25000) kind = 'maybe';
    if (!kind) continue;
    const rank = { question: 3, permission: 2, maybe: 1 }[kind];
    if (!best || rank > best.rank) best = { kind, tool: p.name, since: p.at, rank };
  }
  return best;
}

// ---------- small file helpers ----------

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function statOrNull(file) {
  try { return fs.statSync(file); } catch { return null; }
}
function listDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function readHead(file, bytes = 16384) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Follows a growing JSONL file and returns only the complete new lines, decoded safely
// across chunk boundaries.
class Tail {
  constructor(file, initialBytes) {
    this.file = file;
    this.initialBytes = initialBytes;
    this.pos = null;
    this.rest = Buffer.alloc(0);
    this.skipPartial = false;
  }
  read() {
    const st = statOrNull(this.file);
    if (!st) return [];
    if (this.pos === null) {
      this.pos = Math.max(0, st.size - this.initialBytes);
      this.skipPartial = this.pos > 0;
    }
    if (st.size < this.pos) { this.pos = 0; this.rest = Buffer.alloc(0); } // file was rewritten
    if (st.size === this.pos) return [];
    const len = Math.min(st.size - this.pos, CFG.maxReadPerTick);
    const buf = Buffer.alloc(len);
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      fs.readSync(fd, buf, 0, len, this.pos);
    } catch { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
    this.pos += len;
    let data = Buffer.concat([this.rest, buf]);
    const out = [];
    let start = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] !== 0x0a) continue;
      if (this.skipPartial) { this.skipPartial = false; start = i + 1; continue; }
      const line = data.subarray(start, i).toString('utf8').trim();
      start = i + 1;
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* torn or foreign line */ }
    }
    this.rest = data.subarray(start);
    return out;
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (c && c.type === 'text' ? c.text : '')).join('\n');
  return '';
}
function ts(obj) {
  const t = obj && obj.timestamp ? Date.parse(obj.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
}
function prettyStage(raw) {
  const s = raw.replace(/^\//, '').trim();
  const i = s.indexOf(':');
  return i > 0 ? { pipeline: s.slice(0, i), step: s.slice(i + 1), raw: s } : { pipeline: null, step: s, raw: s };
}

// ---------- per-session state ----------

class SessionTracker {
  constructor(sessionId, transcript, catalog) {
    this.id = sessionId;
    this.catalog = catalog;
    this.transcript = transcript;
    this.tail = new Tail(transcript, CFG.initialTailBytes);
    this.stages = [];          // [{raw, pipeline, step, at}]
    this.lastActivity = null;
    this.lastTool = null;
    this.title = null;
    this.cwd = null;
    this.entrypoint = null;
    this.interruptedAt = null;
    this.aiTitle = null;
    this.pending = new Map();  // tool_use id -> { name, at }
    this.agents = new Map();   // agentId -> AgentTracker
    this.subDir = transcript.replace(/\.jsonl$/, '') + path.sep + 'subagents';
  }

  pushStage(raw, at, kind) {
    const p = prettyStage(raw);
    const last = this.stages[this.stages.length - 1];
    if (last && last.raw === p.raw && at - last.at < 5000) return;
    this.stages.push({ ...p, kind, at });
    if (this.stages.length > 40) this.stages.shift();
  }

  // On first sight only the end of a long transcript is read, so a pipeline started earlier
  // would be lost (a restart of Vigie in the middle of a long run). The part before the tail
  // is skimmed once, for the stage markers only: commands, Skill and Workflow calls, stage
  // files read by an orchestrator, titles. Nothing else from it is used (no pending tools,
  // no prompt times), so old unanswered calls cannot pass for something waiting now.
  skimHistory(end) {
    const KEY = /command-name>|"name":"(Skill|Workflow)"|commands[\\/]+[\w-]+[\\/]+[\w-]+\.md|"type":"(custom-title|summary)"/;
    const CHUNK = 4 << 20;
    let fd, pos = 0, rest = '';
    try {
      fd = fs.openSync(this.transcript, 'r');
      while (pos < end) {
        const len = Math.min(CHUNK, end - pos);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, pos);
        pos += len;
        const lines = (rest + buf.toString('utf8')).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (!KEY.test(line)) continue;
          let o; try { o = JSON.parse(line); } catch { continue; }
          this.ingest(o, true);
        }
      }
    } catch { /* unreadable: the tail alone will do */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  update() {
    if (!this.skimmed) {
      this.skimmed = true;
      const st = statOrNull(this.transcript);
      const start = st ? Math.max(0, st.size - CFG.initialTailBytes) : 0;
      // The tail starts exactly where the skim stops, so no line is read twice or skipped.
      this.tail.pos = start;
      this.tail.skipPartial = start > 0;
      if (start > 0) this.skimHistory(start);
    }
    for (const o of this.tail.read()) this.ingest(o, false);
    this.updateAgents();
  }

  ingest(o, history) {
    {
      const t = ts(o);
      if (t) this.lastActivity = Math.max(this.lastActivity || 0, t);
      if (o.cwd && !this.cwd) this.cwd = o.cwd;
      if (o.entrypoint) this.entrypoint = o.entrypoint;
      if (o.type === 'custom-title' && o.customTitle) this.title = o.customTitle;
      if (o.type === 'summary' && o.summary && !this.title) this.title = o.summary;
      if (o.type === 'ai-title' && o.aiTitle) this.aiTitle = o.aiTitle;
      const msg = o.message;
      if (!msg) return;
      if (!history) trackTools(this.pending, o, t);
      if (o.type === 'user') {
        const txt = textOf(msg.content);
        const m = txt.match(/<command-name>\/?([^<]+)<\/command-name>/);
        if (m && !NOT_A_STAGE.has(m[1].trim())) this.pushStage(m[1], t || Date.now(), 'command');
        if (history) return;
        if (txt.includes('[Request interrupted by user')) { this.interruptedAt = t || Date.now(); this.pending.clear(); }
        // A message typed by the user (not a tool result, not an injected meta message) starts a turn.
        const typed = typeof msg.content === 'string' || (Array.isArray(msg.content) && msg.content.some(c => c.type === 'text') && !msg.content.some(c => c.type === 'tool_result'));
        if (typed && !o.isMeta && !o.isSidechain && txt.trim()) this.lastPromptAt = t || Date.now();
      } else if (o.type === 'assistant' && Array.isArray(msg.content)) {
        for (const c of msg.content) {
          if (c.type !== 'tool_use') continue;
          if (!history) this.lastTool = { name: c.name, at: t };
          const inp = c.input || {};
          if (c.name === 'Skill' && inp.skill) this.pushStage(inp.skill, t || Date.now(), 'skill');
          // Orchestrators (e.g. audit:run) read each stage's command file and follow it:
          // reading a stage file of the pipeline in progress means entering that stage.
          // They read it with Read or with `cat` in a shell, sometimes two files ahead at once:
          // only the first stage file of a call counts as the stage being entered.
          const where = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.command === 'string' ? inp.command : '';
          const last = this.stages[this.stages.length - 1];
          if (where && last && this.catalog && /commands/.test(where)) {
            const m = where.match(/commands[\\/]+([\w-]+)[\\/]+([\w-]+)\.md/);
            if (m && last.pipeline === m[1] && last.step !== m[2] && this.catalog.isStage(m[1], m[2])) {
              this.pushStage(`${m[1]}:${m[2]}`, t || Date.now(), 'chained');
            }
          }
          if (c.name === 'Workflow') {
            const nm = inp.name || ((inp.script || '').match(/name:\s*['"]([^'"]+)['"]/) || [])[1] || 'workflow';
            this.pushStage('workflow:' + nm, t || Date.now(), 'workflow');
          }
        }
      }
    }
  }

  updateAgents() {
    const files = listDir(this.subDir);
    for (const f of files) {
      const m = f.match(/^agent-(.+)\.meta\.json$/);
      if (!m || this.agents.has(m[1])) continue;
      this.agents.set(m[1], new AgentTracker(m[1], path.join(this.subDir, f), path.join(this.subDir, 'agent-' + m[1] + '.jsonl')));
    }
    for (const a of this.agents.values()) a.update();
  }
}

class AgentTracker {
  constructor(id, metaFile, logFile) {
    this.id = id;
    this.metaFile = metaFile;
    this.logFile = logFile;
    this.meta = {};
    this.finished = false;
    this.startedAt = null;
    this.endedAt = null;
    this.mtime = null;
    this.tools = 0;
    this.lastTool = null;
    this.interrupted = false;
    this.tail = null;
    this.model = null;
    this.prompt = '';
    this.pending = new Map();
  }
  update() {
    if (this.finished) return; // terminal: nothing more to learn
    this.meta = readJson(this.metaFile) || this.meta;
    const st = statOrNull(this.logFile);
    if (st) this.mtime = st.mtimeMs;
    if (this.startedAt === null) {
      const head = readHead(this.logFile);
      const first = head.split('\n')[0];
      try {
        const o = JSON.parse(first);
        this.startedAt = ts(o);
        this.prompt = textOf(o.message && o.message.content).slice(0, 400);
      } catch { this.startedAt = st ? st.birthtimeMs || st.mtimeMs : Date.now(); }
    }
    if (this.meta.finished === true) {
      this.finished = true;
      this.endedAt = this.mtime || Date.now();
    }
    // Agents already finished when we first see them: no need to read their log.
    if (this.finished && this.tail === null) return;
    if (!this.tail) this.tail = new Tail(this.logFile, 2 << 20);
    for (const o of this.tail.read()) {
      const msg = o.message;
      if (!msg) continue;
      trackTools(this.pending, o, ts(o));
      if (o.type === 'assistant') {
        if (msg.model && !this.model) this.model = msg.model;
        if (Array.isArray(msg.content)) {
          for (const c of msg.content) {
            if (c.type !== 'tool_use') continue;
            this.tools++;
            this.lastTool = c.name;
            this.interrupted = false;
          }
        }
      } else if (o.type === 'user') {
        if (textOf(msg.content).includes('[Request interrupted by user')) { this.interrupted = true; this.pending.clear(); }
      }
    }
  }
}

// ---------- workflows ----------
// A workflow is a run of consecutive stages of the same pipeline in one session
// (audit:run -> audit:scan -> audit:triage ...). Agents belong to the
// stage that was current when they started; agents started before any stage, or by a
// conversation that ran no pipeline, form an ad hoc "conversation" workflow.
const WORKFLOW_GAP = 45 * 60e3;

function latestAgentType(agents) {
  let best = null;
  for (const a of agents) if (!best || (a.startedAt || 0) > (best.startedAt || 0)) best = a;
  return best ? best.type : null;
}

function buildWorkflows(session, stages, agents, now, catalog) {
  const wfs = [];
  let cur = null;
  for (const st of stages) {
    const same = cur && st.pipeline && st.pipeline === cur.pipeline && st.at - cur.lastStageAt < WORKFLOW_GAP;
    if (!same) {
      cur = { pipeline: st.pipeline, title: st.pipeline || st.step, stages: [], startedAt: st.at, lastStageAt: st.at, agents: [] };
      wfs.push(cur);
    }
    if (!cur.stages.length || cur.stages[cur.stages.length - 1].step !== st.step) cur.stages.push({ step: st.step, raw: st.raw, at: st.at });
    cur.lastStageAt = st.at;
  }
  const adhoc = { pipeline: null, title: 'conversation', adhoc: true, stages: [], startedAt: null, lastStageAt: 0, agents: [] };
  for (const a of agents) {
    const t = (a.startedAt || 0) + 2000;
    let home = null;
    for (const w of wfs) if (w.startedAt <= t) home = w;
    // Agents started long after a pipeline's last stage belong to the conversation, not the pipeline.
    if (home && t - home.lastStageAt > WORKFLOW_GAP && !home.stages.some(s => s.at <= t && t - s.at < WORKFLOW_GAP)) home = null;
    (home || adhoc).agents.push(a);
  }
  if (adhoc.agents.length) {
    adhoc.startedAt = Math.min(...adhoc.agents.map(a => a.startedAt || now));
    wfs.push(adhoc);
  }

  const lastOf = w => Math.max(w.lastStageAt || 0, ...w.agents.map(a => a.endedAt || a.lastWrite || a.startedAt || 0));
  // The session's latest workflow is the one a busy session is working on, and the one
  // that is waiting for the user when the session stops.
  let latest = null;
  for (const w of wfs) if (!latest || lastOf(w) >= lastOf(latest)) latest = w;
  // The conversation itself is the latest thing when the user wrote after the last workflow
  // (or there is none): it gets a row while it works, waits, or for a while after it answered,
  // with or without agents.
  const promptAt = session.lastPromptAt || 0;
  const recent = now - (session.lastActivity || 0) < 10 * 60e3;
  if (session.status !== 'stopped' && (!latest || promptAt > lastOf(latest) + 60e3) &&
      (session.status === 'busy' || session.waiting || recent)) {
    if (!wfs.includes(adhoc)) {
      adhoc.startedAt = promptAt || (session.waiting && session.waiting.since) || session.lastActivity || now;
      adhoc.lastStageAt = adhoc.startedAt;
      wfs.push(adhoc);
    }
    latest = adhoc;
  }

  return wfs.map(w => {
    const ag = w.agents;
    const running = ag.filter(a => a.state === 'running').length;
    // A conversation's activity is the session's, agents or not.
    const last = w.adhoc ? Math.max(lastOf(w), session.lastActivity || 0) : lastOf(w);
    const curStage = w.stages[w.stages.length - 1] || null;
    const inStage = curStage ? ag.filter(a => (a.startedAt || 0) + 2000 >= curStage.at) : ag;
    const isLatest = w === latest;
    const live = session.status !== 'stopped' && (running > 0 || (session.status === 'busy' && isLatest));
    return {
      waiting: isLatest && session.status !== 'stopped' ? session.waiting || null : null,
      // Finished, and the session is now idle on it: Claude is waiting for the user's next message.
      yourTurn: !live && isLatest && session.status === 'idle',
      title: w.adhoc ? (session.aiTitle || 'Conversation') : w.title,
      key: session.id + ':' + (w.adhoc ? 'adhoc' : w.startedAt),
      sessionId: session.id,
      project: session.project,
      sessionName: session.title || session.name || '',
      sessionStatus: session.status,
      lastPromptAt: session.lastPromptAt || null,
      entrypoint: session.entrypoint || null,
      cwd: session.cwd,
      _agentIds: ag.map(a => a.id),
      adhoc: !!w.adhoc,
      state: live ? 'live' : (session.status === 'stopped' && ag.some(a => a.state === 'interrupted') ? 'interrupted' : 'ended'),
      stages: w.stages.map((s, i) => ({ step: s.step, at: s.at, current: i === w.stages.length - 1 })),
      stage: curStage ? curStage.step : null,
      // "stage 2/6": position of the current stage in the pipeline (or in the orchestrator's chain).
      progress: catalog && w.pipeline ? catalog.progress(w.pipeline, w.stages.map(s => s.step), latestAgentType(ag)) : null,
      startedAt: w.startedAt,
      lastActivity: last || w.startedAt,
      counts: {
        running,
        done: ag.filter(a => a.state === 'done').length,
        interrupted: ag.filter(a => a.state === 'interrupted').length,
        total: ag.length,
        stageDone: inStage.filter(a => a.state === 'done').length,
        stageTotal: inStage.length,
      },
      agents: ag
        .filter(a => a.state === 'running' || (a.endedAt && now - a.endedAt < 30 * 60e3))
        .sort((x, y) => (y.state === 'running') - (x.state === 'running') || (y.startedAt || 0) - (x.startedAt || 0))
        .slice(0, 40),
    };
  });
}

// What stays on screen: anything live or waiting for the user; finished work for 10 minutes;
// stopped work for 30 minutes (long enough to resume it). Waiting first, then live, then recent.
const SHOW_DONE_MS = 10 * 60e3;
const SHOW_STOPPED_MS = 30 * 60e3;
function rankWorkflows(list, now) {
  const age = w => now - (w.lastActivity || 0);
  const rank = w => (w.waiting && w.waiting.kind !== 'maybe' ? 0 : w.state === 'live' ? 1 : 2);
  return list
    .filter(w => w.waiting || w.state === 'live' ||
      (w.state === 'ended' && age(w) < SHOW_DONE_MS) ||
      (w.state === 'interrupted' && age(w) < SHOW_STOPPED_MS))
    // An older conversation row without agents, superseded by something newer, is noise.
    .filter(w => !(w.adhoc && w.counts.total === 0 && !w.waiting && w.state !== 'live' && !w.yourTurn))
    .sort((a, b) => rank(a) - rank(b) || (b.lastActivity || 0) - (a.lastActivity || 0))
    .slice(0, 24);
}

// One row per session: what the window lists. A session's pipeline run and its own
// conversation are one thing to the user (one window), so the workflows on screen are merged
// by session: the pipeline it runs (the live one, else the latest), every agent, one state.
function sessionRows(ranked) {
  const by = new Map();
  for (const w of ranked) { let l = by.get(w.sessionId); if (!l) by.set(w.sessionId, (l = [])); l.push(w); }
  const rows = [];
  for (const list of by.values()) {
    const first = list[0];
    const pipes = list.filter(w => !w.adhoc);
    const pipe = pipes.find(w => w.state === 'live') || pipes[0] || null;
    const seen = new Set(), agents = [];
    for (const w of list) for (const a of w.agents) if (!seen.has(a.id)) { seen.add(a.id); agents.push(a); }
    agents.sort((x, y) => (y.state === 'running') - (x.state === 'running') || (y.startedAt || 0) - (x.startedAt || 0));
    const live = list.some(w => w.state === 'live');
    const waiting = (list.find(w => w.waiting) || {}).waiting || null;
    const conv = list.find(w => w.adhoc);
    const sum = k => list.reduce((n, w) => n + (w.counts[k] || 0), 0);
    rows.push({
      key: first.sessionId,
      sessionId: first.sessionId,
      // The session's own name when it has one, else the project.
      title: (conv && conv.title !== 'Conversation' && conv.title) || first.sessionName || first.project,
      project: first.project,
      sessionName: first.sessionName,
      sessionStatus: first.sessionStatus,
      entrypoint: first.entrypoint,
      cwd: first.cwd,
      waiting,
      yourTurn: !live && !waiting && list.some(w => w.yourTurn),
      state: live ? 'live' : list.some(w => w.state === 'interrupted') ? 'interrupted' : 'ended',
      pipeline: pipe ? { title: pipe.title, stage: pipe.stage, progress: pipe.progress, stages: pipe.stages, state: pipe.state } : null,
      tokensToday: first.tokensToday || 0,
      // While it works: since your last message, or since the current stage began if later;
      // not since the first agent of the day.
      startedAt: live ? Math.max(first.lastPromptAt || 0, ...list.filter(w => !w.adhoc && w.state === 'live')
        .map(w => ((w.stages || []).find(st => st.current) || {}).at || w.startedAt || 0)) || first.startedAt
        : Math.min(...list.map(w => w.startedAt || Infinity)),
      lastActivity: Math.max(...list.map(w => w.lastActivity || 0)),
      counts: { running: sum('running'), done: sum('done'), interrupted: sum('interrupted'), total: sum('total'),
        stageDone: pipe ? pipe.counts.stageDone : 0, stageTotal: pipe ? pipe.counts.stageTotal : 0 },
      agents: agents.slice(0, 40),
    });
  }
  return rows;
}

// ---------- the collector ----------

class Collector {
  constructor(root = ROOT) {
    this.root = root;
    this.trackers = new Map();     // sessionId -> SessionTracker
    this.transcriptIndex = new Map(); // sessionId -> path
    this.lastIndexScan = 0;
    this.usage = new UsageMeter(path.join(root, 'projects'));
    this.catalog = new PipelineCatalog([path.join(root, 'commands'), path.join(root, 'skills')]);
  }

  // Finds transcripts touched recently, so sessions that were closed or killed stay visible.
  scanTranscripts(now) {
    if (now - this.lastIndexScan < 15000) return;
    this.lastIndexScan = now;
    const cutoff = now - CFG.recentHours * 3600e3;
    for (const proj of listDir(path.join(this.root, 'projects'))) {
      const dir = path.join(this.root, 'projects', proj);
      for (const f of listDir(dir)) {
        if (!f.endsWith('.jsonl')) continue;
        const full = path.join(dir, f);
        const st = statOrNull(full);
        if (!st) continue;
        const id = f.slice(0, -6);
        this.transcriptIndex.set(id, { file: full, mtime: st.mtimeMs, project: proj });
        if (st.mtimeMs < cutoff) this.transcriptIndex.get(id).old = true;
      }
    }
  }

  findTranscript(sessionId) {
    const hit = this.transcriptIndex.get(sessionId);
    if (hit) return hit.file;
    for (const proj of listDir(path.join(this.root, 'projects'))) {
      const full = path.join(this.root, 'projects', proj, sessionId + '.jsonl');
      if (statOrNull(full)) return full;
    }
    return null;
  }

  tracker(sessionId) {
    let t = this.trackers.get(sessionId);
    if (t) return t;
    const file = this.findTranscript(sessionId);
    if (!file) return null;
    t = new SessionTracker(sessionId, file, this.catalog);
    this.trackers.set(sessionId, t);
    return t;
  }

  snapshot() {
    const now = Date.now();
    this.scanTranscripts(now);

    // 1. Live sessions, from the registry Claude Code keeps.
    const live = new Map();
    for (const f of listDir(path.join(this.root, 'sessions'))) {
      if (!f.endsWith('.json')) continue;
      const s = readJson(path.join(this.root, 'sessions', f));
      if (!s || !s.sessionId) continue;
      const alive = pidAlive(s.pid);
      const prev = live.get(s.sessionId);
      if (prev && prev.alive && !alive) continue;
      live.set(s.sessionId, { ...s, alive });
    }

    // 2. Plus anything that wrote to its transcript recently (closed, crashed or killed sessions).
    const ids = new Set(live.keys());
    for (const [id, info] of this.transcriptIndex) if (!info.old && now - info.mtime < CFG.recentHours * 3600e3) ids.add(id);

    const sessions = [];
    const workflows = [];
    for (const id of ids) {
      const t = this.tracker(id);
      if (!t) continue;
      t.update();
      const reg = live.get(id);
      const alive = !!(reg && reg.alive);
      const status = !alive ? 'stopped' : (reg.status === 'busy' ? 'busy' : 'idle');

      const agents = [];
      for (const a of t.agents.values()) {
        let state;
        if (a.finished) state = 'done';
        else if (!alive || a.interrupted) state = 'interrupted';
        else if (status === 'idle' && a.meta.requestShape !== 'background' && t.interruptedAt && t.interruptedAt >= (a.startedAt || 0)) state = 'interrupted';
        else if (status === 'idle' && a.mtime && now - a.mtime > CFG.staleMinutes * 60e3) state = 'interrupted';
        // In a busy session too: an agent silent that long while its session went on working
        // well after it (its process lost, its end never recorded) is no longer running.
        else if (a.mtime && now - a.mtime > CFG.staleMinutes * 60e3 && (t.lastActivity || 0) - a.mtime > CFG.staleMinutes * 60e3) state = 'interrupted';
        else state = 'running';
        const end = state === 'done' ? a.endedAt : (state === 'interrupted' ? a.mtime : null);
        agents.push({
          id: a.id,
          type: a.meta.agentType || 'agent',
          description: a.meta.description || '',
          model: a.model || a.meta.model || a.meta.pickedEffortModel || null,
          depth: a.meta.spawnDepth || 1,
          background: a.meta.requestShape === 'background',
          state,
          startedAt: a.startedAt,
          endedAt: end,
          lastWrite: a.mtime,
          tools: a.tools,
          lastTool: a.lastTool,
        });
      }

      const stage = t.stages[t.stages.length - 1] || null;
      const sinceStage = stage ? agents.filter(a => (a.startedAt || 0) >= stage.at - 2000) : agents;
      const running = agents.filter(a => a.state === 'running').length;
      const lastActivity = Math.max(t.lastActivity || 0, ...agents.map(a => a.lastWrite || 0));

      // Drop sessions that are simply old and quiet.
      if (!alive && now - lastActivity > CFG.recentHours * 3600e3) continue;

      const cwd = (reg && reg.cwd) || t.cwd || '';
      this.catalog.addProject(cwd);

      // Waiting on the user: the session itself, or one of its running agents (whose
      // permission prompts surface in the same window).
      let waiting = alive ? waitingFrom(t.pending, now, status === 'busy') : null;
      if (alive) {
        for (const a of t.agents.values()) {
          if (a.finished || a.interrupted) continue;
          const w = waitingFrom(a.pending, now, true);
          if (w && (!waiting || w.rank > waiting.rank)) waiting = { ...w, agent: a.meta.agentType || 'agent' };
        }
      }

      const sessionObj = {
        id,
        name: (reg && reg.name) || null,
        title: t.title,
        aiTitle: t.aiTitle,
        lastPromptAt: t.lastPromptAt || null,
        waiting,
        project: cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) : (this.transcriptIndex.get(id) || {}).project || '?',
        cwd,
        pid: reg ? reg.pid : null,
        entrypoint: (reg && reg.entrypoint) || t.entrypoint || null,
        status,
        startedAt: (reg && reg.startedAt) || null,
        lastActivity: lastActivity || null,
        lastTool: t.lastTool,
        stage,
        stages: t.stages.slice(-8),
        counts: {
          running,
          done: agents.filter(a => a.state === 'done').length,
          interrupted: agents.filter(a => a.state === 'interrupted').length,
          total: agents.length,
          stageRunning: sinceStage.filter(a => a.state === 'running').length,
          stageDone: sinceStage.filter(a => a.state === 'done').length,
          stageTotal: sinceStage.length,
        },
        // Only what is worth showing: running agents, and the ones that ended a moment ago.
        agents: agents
          .filter(a => a.state === 'running' || (a.endedAt && now - a.endedAt < CFG.keepDoneSeconds * 1000))
          .sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0))
          .slice(0, 60),
      };
      sessions.push(sessionObj);
      for (const w of buildWorkflows(sessionObj, t.stages, agents, now, this.catalog)) workflows.push(w);
    }

    const rank = s => (s.status === 'busy' || s.counts.running ? 0 : s.status === 'idle' ? 1 : 2);
    sessions.sort((a, b) => rank(a) - rank(b) || (b.lastActivity || 0) - (a.lastActivity || 0));

    const usage = this.usage.snapshot(now);
    for (const s of sessions) s.tokensToday = usage.bySession[s.id] || 0;
    for (const w of workflows) {
      w.tokensToday = usage.bySession[w.sessionId] || 0;
      const end = w.state === 'live' ? now : (w.lastActivity || now) + 60e3;
      w.tokens = this.usage.workflowTokens(w.sessionId, w._agentIds, (w.startedAt || now) - 5000, end);
      delete w._agentIds;
    }
    const ranked = rankWorkflows(workflows, now);
    return {
      now,
      root: this.root,
      sessions,
      workflows: ranked,
      rows: sessionRows(ranked),
      usage,
      totals: {
        running: sessions.reduce((n, s) => n + s.counts.running, 0),
        busy: sessions.filter(s => s.status === 'busy').length,
        live: sessions.filter(s => s.status !== 'stopped').length,
      },
    };
  }
}

module.exports = { Collector, CFG, ROOT, NOT_A_STAGE, buildWorkflows, rankWorkflows, sessionRows };

// `node src/collector.js` prints one snapshot: handy to check what the widget will see.
if (require.main === module) {
  const c = new Collector();
  const t0 = Date.now();
  let s = c.snapshot();
  console.log(`root ${s.root}  (first pass ${Date.now() - t0} ms)`);
  const t1 = Date.now();
  while (!s.usage.ready && Date.now() - t1 < 60000) s = c.snapshot();
  const M = n => (n / 1e6).toFixed(2) + 'M';
  const u = s.usage;
  console.log(`usage (${Date.now() - t1} ms to read the week): 5h ${M(u.window5h.tok)}  today ${M(u.today.tok)}  7d ${M(u.week.tok)}  ${u.perMinute}/min  by model 7d ${JSON.stringify(Object.fromEntries(Object.entries(u.week.by).map(([k, v]) => [k, M(v)])))}`);
  console.log('workflows:');
  for (const [name, p] of c.catalog.pipelines) if (p.stages.length) console.log(`  pipeline ${name}: ${p.stages.map(x => x.id + ' ' + x.step).join(', ')}${p.chains.size ? '  | chains: ' + [...p.chains].map(([k, v]) => k + ' -> ' + v.length).join(', ') : ''}`);
  for (const w of s.workflows) console.log(`  ${w.state.padEnd(11)} ${(w.waiting ? 'WAIT:' + w.waiting.kind : w.yourTurn ? 'your-turn' : '').padEnd(15)} ${w.title.slice(0, 28).padEnd(28)} ${String(w.stage || '').padEnd(16)} ${w.progress ? 'stage ' + w.progress.index + '/' + w.progress.total : ''}`.padEnd(10) + ` ${w.project}/${w.sessionName}  agents ${w.counts.done}/${w.counts.total} run=${w.counts.running} stages=${w.stages.map(x => x.step).join('>')}`);
  console.log(`running agents ${s.totals.running}  busy sessions ${s.totals.busy}  live ${s.totals.live}`);
  for (const x of s.sessions) {
    const st = x.stage ? x.stage.raw : '-';
    console.log(`${x.status.padEnd(8)} ${x.project.padEnd(28)} ${String(x.name || '').padEnd(28)} stage=${st.padEnd(28)} run=${x.counts.running} done=${x.counts.done} int=${x.counts.interrupted} (stage ${x.counts.stageDone}/${x.counts.stageTotal})`);
    for (const a of x.agents.filter(a => a.state === 'running').slice(0, 5)) console.log(`         - ${a.type}: ${a.description} [${a.model}] tools=${a.tools} last=${a.lastTool}`);
  }
}
