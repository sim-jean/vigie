'use strict';
const { buildWorkflows, rankWorkflows, sessionRows } = require('./collector');
// Synthetic but realistic activity, same shape as Collector.snapshot().
// Used by `npm run demo`, for screenshots, and to try themes when nothing is running.

const SCRIPTS = [
  {
    project: 'shop-api', name: 'audit', entrypoint: 'claude-vscode',
    stages: ['audit:scan', 'audit:triage', 'audit:fix', 'audit:verify', 'audit:report'],
    types: ['scan-module', 'triage-findings', 'fix-issue', 'verify-fix', 'write-report'],
    wave: [6, 10], dur: [14, 40], model: 'claude-opus-5-5',
    items: ['auth', 'cart', 'checkout', 'payments', 'search', 'orders', 'inventory', 'shipping'],
  },
  {
    project: 'docs-site', name: 'docs-build', entrypoint: 'claude-vscode',
    stages: ['docs:outline', 'docs:draft', 'docs:check'],
    types: ['outline-page', 'draft-page', 'check-page'],
    wave: [8, 8], dur: [10, 28], model: 'claude-sonnet-5-5',
    items: ['install', 'quickstart', 'config', 'api-reference', 'faq', 'changelog', 'deploy', 'testing', 'plugins', 'migration'],
  },
  {
    project: 'weather-app', name: 'ad hoc', entrypoint: 'cli',
    stages: [null],
    types: ['Explore', 'general-purpose', 'Plan'],
    wave: [2, 4], dur: [20, 60], model: 'claude-opus-5-5',
    items: ['map tile loader', 'find date parser', 'audit caching', 'plan merge step'],
  },
];

const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[Math.floor(Math.random() * a.length)];
const TOOLS = ['Read', 'Write', 'Grep', 'Bash', 'Edit', 'WebSearch', 'Glob'];

class Demo {
  constructor() {
    this.t0 = Date.now();
    this.sessions = SCRIPTS.map((sc, i) => ({
      sc, id: 'demo-' + i, stageIdx: 0, stageAt: Date.now() - rnd(20, 200) * 1000,
      agents: [], nextWave: Date.now() + i * 2500, stages: [], status: 'busy', seq: 0,
      startedAt: Date.now() - rnd(10, 50) * 60e3,
    }));
    for (const s of this.sessions) this.enterStage(s, s.stageAt);
    // A session that was stopped mid-run, to show what interrupted work looks like.
    this.stopped = {
      id: 'demo-stopped', project: 'tools', name: 'lint-scan', title: null, cwd: '', pid: null,
      entrypoint: 'claude-vscode', status: 'stopped', startedAt: Date.now() - 3 * 3600e3,
      lastActivity: Date.now() - 42 * 60e3, lastTool: { name: 'Agent', at: Date.now() - 42 * 60e3 },
      stage: { raw: 'lint:scan', pipeline: 'lint', step: 'scan', at: Date.now() - 50 * 60e3 },
      stages: [],
      counts: { running: 0, done: 5, interrupted: 3, total: 8, stageRunning: 0, stageDone: 5, stageTotal: 8 },
      agents: [],
    };
  }

  usage(now) {
    if (!this.series) this.series = Array.from({ length: 30 }, (_, i) => Math.round(60e3 + 90e3 * Math.max(0, Math.sin(i / 4.5)) + Math.random() * 40e3 + i * 4e3));
    const running = this.sessions.reduce((n, s) => n + s.agents.filter(a => a.state === 'running' && a.startedAt <= now).length, 0);
    this.series[29] = Math.round(this.series[29] * 0.9 + (40e3 + running * 9e3) * 0.1 * 10);
    const w = this.series.reduce((a, b) => a + b, 0);
    const usd = t => t * 2.5e-5;
    const split = t => ({ tok: t, out: t * 0.04, cr: t * 9, usd: usd(t), by: { opus: t * 0.62, sonnet: t * 0.27, fable: t * 0.09, haiku: t * 0.02 }, usdBy: { opus: usd(t) * 0.8, sonnet: usd(t) * 0.17, fable: usd(t) * 0.03 } });
    const bySession = { 'demo-0': w * 0.9, 'demo-1': w * 0.55, 'demo-2': w * 0.2, 'demo-stopped': w * 0.05 };
    const t7 = w * 12;
    const week = { ...split(w * 9.3), since: now + 40 * 3600e3 - 7 * 86400e3, basis: 'plan',
      models: { opus: { tok: t7 * 0.47, usd: usd(t7) * 1.5, main: usd(t7) * 0.78, agents: usd(t7) * 0.72 }, fable: { tok: t7 * 0.25, usd: usd(t7) * 1.3, main: usd(t7) * 1.15, agents: usd(t7) * 0.15 }, sonnet: { tok: t7 * 0.27, usd: usd(t7) * 0.2, main: 0, agents: usd(t7) * 0.2 }, haiku: { tok: t7 * 0.01, usd: 0.1, main: 0, agents: 0.1 } },
      projects: { 'shop-api': usd(t7) * 2.1, 'docs-site': usd(t7) * 0.5, 'weather-app': usd(t7) * 0.3, notes: usd(t7) * 0.05, slides: usd(t7) * 0.03, sandbox: usd(t7) * 0.02 },
    };
    week.usd = Object.values(week.models).reduce((a, m) => a + m.usd, 0);
    return { ready: true, progress: 1, bySession, window5h: split(w), today: split(w * 1.7), week, series: this.series.slice(), days: [3, 5, 4, 7, 2, 6, 8].map(x => x * 1e6), perMinute: Math.round(this.series[29] / 10) };
  }

  enterStage(s, at) {
    const raw = s.sc.stages[s.stageIdx % s.sc.stages.length];
    if (raw) {
      const i = raw.indexOf(':');
      s.stages.push({ raw, pipeline: raw.slice(0, i), step: raw.slice(i + 1), kind: 'skill', at });
      if (s.stages.length > 8) s.stages.shift();
    }
    s.stageAt = at;
  }

  spawnWave(s, now) {
    const n = Math.round(rnd(s.sc.wave[0], s.sc.wave[1]));
    const type = s.sc.types[s.stageIdx % s.sc.types.length];
    for (let k = 0; k < n; k++) {
      const start = now + k * rnd(150, 700);
      s.agents.push({
        id: s.id + '-' + (s.seq++), type, description: `${type} ${pick(s.sc.items)}`,
        model: s.sc.model, depth: 1, background: true, state: 'running',
        startedAt: start, endsAt: start + rnd(s.sc.dur[0], s.sc.dur[1]) * 1000, endedAt: null,
        lastWrite: start, tools: 0, lastTool: null, willFail: Math.random() < 0.04,
      });
    }
  }

  snapshot() {
    const now = Date.now();
    const out = [];
    for (const s of this.sessions) {
      for (const a of s.agents) {
        if (a.startedAt > now) continue;
        if (a.state === 'running') {
          if (Math.random() < 0.25) { a.tools++; a.lastTool = pick(TOOLS); a.lastWrite = now; }
          if (now >= a.endsAt) { a.state = a.willFail ? 'interrupted' : 'done'; a.endedAt = now; }
        }
      }
      const pending = s.agents.filter(a => a.state === 'running');
      if (!pending.length && now >= s.nextWave) {
        const inStage = s.agents.filter(a => a.startedAt >= s.stageAt);
        if (inStage.length && Math.random() < 0.6) { s.stageIdx++; this.enterStage(s, now); }
        this.spawnWave(s, now);
        s.nextWave = now + rnd(4, 9) * 1000;
      } else if (pending.length) {
        s.nextWave = Math.max(s.nextWave, now + rnd(3, 6) * 1000);
      }
      s.agents = s.agents.filter(a => a.state === 'running' || now - a.endedAt < 25000 || a.startedAt >= s.stageAt);
      if (s.agents.length > 80) s.agents = s.agents.slice(-80);
      const visible = s.agents.filter(a => a.startedAt <= now);
      const since = visible.filter(a => a.startedAt >= s.stageAt);
      const running = visible.filter(a => a.state === 'running').length;
      const stage = s.stages[s.stages.length - 1] || null;
      out.push({
        id: s.id, name: s.sc.name, title: null, project: s.sc.project, cwd: '', pid: 1,
        entrypoint: s.sc.entrypoint, status: running ? 'busy' : (Math.random() < 0.7 ? 'busy' : 'idle'),
        startedAt: s.startedAt, lastActivity: now, lastTool: { name: running ? 'Agent' : 'Bash', at: now },
        stage, stages: s.stages.slice(),
        counts: {
          running, done: visible.filter(a => a.state === 'done').length,
          interrupted: visible.filter(a => a.state === 'interrupted').length, total: visible.length,
          stageRunning: since.filter(a => a.state === 'running').length,
          stageDone: since.filter(a => a.state === 'done').length, stageTotal: since.length,
        },
        agents: visible
          .filter(a => a.state === 'running' || now - a.endedAt < 25000)
          .map(({ endsAt, willFail, ...a }) => a)
          .sort((x, y) => y.startedAt - x.startedAt),
      });
    }
    out.push(this.stopped);
    out.push({
      id: 'demo-idle', project: 'tools', name: 'readme', title: null, cwd: '', pid: 2, entrypoint: 'claude-vscode',
      status: 'idle', startedAt: now - 2 * 3600e3, lastActivity: now - 7 * 60e3, lastTool: null, stage: null, stages: [],
      counts: { running: 0, done: 0, interrupted: 0, total: 0, stageRunning: 0, stageDone: 0, stageTotal: 0 }, agents: [],
    });
    const workflows = [];
    // Stage counters for the demo pipelines, from the scripted stage lists.
    const catalog = {
      progress(pipeline, seen) {
        const sc = SCRIPTS.find(x => x.stages[0] && x.stages[0].startsWith(pipeline + ':'));
        if (!sc) return null;
        const steps = sc.stages.map(x => x.split(':')[1]);
        const cur = seen[seen.length - 1];
        return { index: steps.indexOf(cur) + 1, total: steps.length + 2, id: null, step: cur };
      },
    };
    for (const s of this.sessions) {
      const sess = out.find(o => o.id === s.id);
      if (s.sc.project === 'weather-app') sess.waiting = { kind: 'question', tool: 'AskUserQuestion', since: now - 40e3 };
      const visible = s.agents.filter(a => a.startedAt <= now).map(({ endsAt, willFail, ...a }) => a);
      workflows.push(...buildWorkflows(sess, s.stages, visible, now, catalog));
    }
    workflows.push({
      key: 'demo-stopped:1', sessionId: 'demo-stopped', project: 'tools', sessionName: 'lint-scan', sessionStatus: 'stopped', cwd: '',
      title: 'lint', adhoc: false, state: 'interrupted', stage: 'scan', startedAt: now - 50 * 60e3, lastActivity: now - 42 * 60e3,
      stages: [{ step: 'frame', at: now - 70 * 60e3 }, { step: 'scan', at: now - 50 * 60e3, current: true }],
      counts: { running: 0, done: 5, interrupted: 3, total: 8, stageDone: 5, stageTotal: 8 }, agents: [],
    });
    const usage = this.usage(now);
    for (const w of workflows) {
      w.tokensToday = usage.bySession[w.sessionId] || 0;
      w.tokens = Math.round(w.counts.total * 61e3 + 140e3);
      delete w._agentIds;
    }
    const ranked = rankWorkflows(workflows, now);
    return {
      now, root: '(demo)', sessions: out,
      workflows: ranked,
      rows: sessionRows(ranked),
      usage,
      totals: {
        running: out.reduce((n, s) => n + s.counts.running, 0),
        busy: out.filter(s => s.status === 'busy').length,
        live: out.filter(s => s.status !== 'stopped').length,
      },
    };
  }
}

module.exports = { Demo };
