'use strict';
// Knows how many stages a pipeline has, from its command files, so a workflow can show
// "stage 2/6". Reads, for every pipeline folder of commands or skills:
//   - the stage number in the description ("Stage 3", "Stage A2b", "Stage C2.5"), which orders the stages;
//   - `chains:` in an orchestrator's frontmatter (e.g. audit:run), the stages it runs in order.
// Pipelines whose files carry no stage numbers simply get no counter.

const fs = require('fs');
const path = require('path');

const STAGE_RE = /\bStage\s+([A-Z]{0,3})(\d+(?:\.\d+)?)([a-z]?)\b/;

function frontmatter(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  let listKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.+?)\s*$/);
    if (item && listKey) { out[listKey].push(item[1].replace(/^["']|["']$/g, '')); continue; }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) { listKey = null; continue; }
    if (kv[2] === '') { listKey = kv[1]; out[listKey] = []; }
    else { listKey = null; out[kv[1]] = kv[2].replace(/^["']|["']$/g, ''); }
  }
  return out;
}

function listDir(d) { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } }

class PipelineCatalog {
  constructor(roots) {
    this.roots = roots;          // directories holding <pipeline>/<step>.md or <pipeline>/<step>/SKILL.md
    this.extra = new Set();      // project-level roots, added as sessions are seen
    this.pipelines = new Map();  // name -> { stages: [{step, id, key}], chains: Map(step -> [steps]) }
    this.loadedAt = 0;
  }

  addProject(cwd) {
    if (!cwd) return;
    for (const sub of ['commands', 'skills']) {
      const d = path.join(cwd, '.claude', sub);
      if (!this.extra.has(d)) { this.extra.add(d); this.loadedAt = 0; }
    }
  }

  load(now = Date.now()) {
    if (now - this.loadedAt < 60000) return;
    this.loadedAt = now;
    const pipes = new Map();
    for (const root of [...this.roots, ...this.extra]) {
      for (const p of listDir(root)) {
        if (!p.isDirectory() && !p.isSymbolicLink()) continue;
        const dir = path.join(root, p.name);
        for (const e of listDir(dir)) {
          let file, step;
          if (e.name.endsWith('.md')) { file = path.join(dir, e.name); step = e.name.slice(0, -3); }
          else if (e.isDirectory() || e.isSymbolicLink()) { file = path.join(dir, e.name, 'SKILL.md'); step = e.name; }
          else continue;
          const fm = frontmatter(file);
          if (!fm) continue;
          let pipe = pipes.get(p.name);
          if (!pipe) { pipe = { stages: new Map(), chains: new Map(), spawns: new Map() }; pipes.set(p.name, pipe); }
          const m = STAGE_RE.exec(fm.description || '');
          if (m && fm.pipeline_stage !== 'false') {
            const key = parseFloat(m[2]) + (m[3] ? (m[3].charCodeAt(0) - 96) / 100 : 0);
            pipe.stages.set(step, { step, id: m[1] + m[2] + m[3], key });
          }
          if (Array.isArray(fm.spawns) && fm.spawns.length && fm.pipeline_stage !== 'false') pipe.spawns.set(step, new Set(fm.spawns));
          if (Array.isArray(fm.chains) && fm.chains.length) {
            pipe.chains.set(step, fm.chains.map(s => s.replace(/^\//, '').split(':').pop()));
          }
        }
      }
    }
    this.pipelines = new Map([...pipes].map(([k, v]) => [k, { stages: [...v.stages.values()].sort((a, b) => a.key - b.key), chains: v.chains, spawns: v.spawns }]));
  }

  // seen: the steps of one workflow, oldest first; agentType: the type of its most recent agent.
  // Returns { index, total, id, step } or null.
  progress(pipeline, seen, agentType) {
    this.load();
    const p = this.pipelines.get(pipeline);
    if (!p || !seen.length) return null;
    const idOf = step => (p.stages.find(s => s.step === step) || {}).id || null;
    // Inside an orchestrator run: count within its chain.
    for (let i = seen.length - 1; i >= 0; i--) {
      const chain = p.chains.get(seen[i]);
      if (!chain) continue;
      const after = seen.slice(i + 1).filter(s => chain.includes(s));
      let k = after.length ? chain.indexOf(after[after.length - 1]) : -1;
      // The agents it starts say which stage it is in, more reliably than the files it reads.
      if (agentType) {
        const owners = chain.map((s, j) => (p.spawns.get(s) || new Set()).has(agentType) ? j : -1).filter(j => j >= 0);
        if (owners.length === 1 && owners[0] > k) k = owners[0];
      }
      if (k < 0) return { index: 0, total: chain.length, id: null, step: null };
      return { index: k + 1, total: chain.length, id: idOf(chain[k]), step: chain[k] };
    }
    const cur = seen[seen.length - 1];
    const k = p.stages.findIndex(s => s.step === cur);
    if (k < 0) return null;
    return { index: k + 1, total: p.stages.length, id: p.stages[k].id, step: cur };
  }

  // Is this command file a stage of the given pipeline? (used to follow orchestrators that read stage files)
  isStage(pipeline, step) {
    this.load();
    const p = this.pipelines.get(pipeline);
    return !!(p && (p.stages.some(s => s.step === step) || [...p.chains.values()].some(c => c.includes(step))));
  }
}

module.exports = { PipelineCatalog, frontmatter };
