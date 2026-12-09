'use strict';
(async () => {
  const api = window.vigie;
  const init = await api.init();
  const $ = id => document.getElementById(id);
  const field = new Field();
  const theme = VigieThemes.atom;

  let state = { sessions: [], workflows: [], totals: {}, now: Date.now() };
  let skew = 0;
  let inst = null;
  let compact = !!init.compact;

  // Fold state per workflow, remembered. Unset = automatic: open while it runs.
  const folds = (() => { try { return JSON.parse(localStorage.getItem('folds') || '{}'); } catch { return {}; } })();
  const saveFolds = () => { try { localStorage.setItem('folds', JSON.stringify(folds)); } catch {} };
  const justDone = new Map(); // session id -> time one of its workflows finished

  // ---------- light / dark follows the system ----------
  const mq = matchMedia('(prefers-color-scheme: dark)');
  const applyScheme = () => document.body.classList.toggle('dark', mq.matches);
  mq.addEventListener('change', applyScheme);
  applyScheme();
  theme.colors.forEach((c, i) => document.body.style.setProperty('--c' + i, c));

  // ---------- formatting ----------
  const now = () => Date.now() + skew;
  function dur(ms) {
    if (ms == null || !isFinite(ms) || ms < 0) return '';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' h ' + String(m % 60).padStart(2, '0');
    return Math.floor(h / 24) + ' d';
  }
  function tok(n) {
    if (!n) return '0';
    if (n < 1e3) return String(Math.round(n));
    if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 1 : 0) + 'k';
    return (n / 1e6).toFixed(n < 1e7 ? 2 : 1) + 'M';
  }
  const usd = v => '$' + (v >= 100 ? Math.round(v) : v.toFixed(v >= 10 ? 0 : 2));
  const model = m => (m || '').replace(/^claude-/, '').replace(/-(\d+)-(\d+)(-.*)?$/, ' $1.$2');
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const setText = (e, v) => { v = v == null ? '' : String(v); if (e.textContent !== v) e.textContent = v; };
  const color = slot => theme.colors[slot % theme.colors.length];

  // ---------- canvas ----------
  function mount() {
    const c = el('canvas'); c.id = 'stage';
    $('stageWrap').appendChild(c);
    inst = theme.create(c);
    field.layout = theme.layout;
    resize();
  }
  function resize() {
    if (!inst) return;
    inst.resize(innerWidth, innerHeight, devicePixelRatio || 1);
    // The atoms live in their band at the top of the hero, one nucleus per open session.
    const a = $('atoms').getBoundingClientRect();
    field.rect = { x: a.left, y: a.top, w: a.width, h: a.height };
  }
  addEventListener('resize', resize);
  // The band moves when the plan bar or its lines appear: follow it.
  new ResizeObserver(() => resize()).observe(document.querySelector('.stats'));

  // ---------- sessions ----------
  // One row per session (one Claude Code window): the pipeline it runs if any, its state,
  // and all its agents.
  const nodes = new Map();
  const RING = 2 * Math.PI * 7;

  function makeFlow() {
    const n = el('article', 'flow');
    n.innerHTML = `
      <button class="f-head">
        <span class="mk">
          <svg class="ring" viewBox="0 0 18 18"><circle class="trk" cx="9" cy="9" r="7"/><circle class="val" cx="9" cy="9" r="7" stroke-dasharray="${RING}" stroke-dashoffset="${RING}"/></svg>
        </span>
        <span class="f-txt">
          <span class="f-title"><b></b><span class="f-stage"></span></span>
          <span class="f-sub"></span>
        </span>
        <span class="f-right"><span class="f-badge"></span><span class="f-time"></span></span>
      </button>
      <div class="f-body"><div class="f-in">
        <div class="track"></div>
        <div class="ags"></div>
        <div class="f-more"></div>
        <div class="f-actions"><button class="act resume">Copy resume command</button></div>
      </div></div>`;
    n.q = s => n.querySelector(s);
    n.rows = new Map();
    // The orange badge opens the session instead of folding the row.
    n.q('.f-badge').addEventListener('click', e => {
      if (!e.currentTarget.classList.contains('link')) return;
      e.stopPropagation();
      api.focusSession(n.w.cwd, n.w.entrypoint);
    });
    n.q('.f-head').onclick = () => {
      const open = !n.classList.contains('open');
      folds[n.key] = open; saveFolds();
      n.classList.toggle('open', open);
    };
    n.q('.resume').onclick = e => {
      e.stopPropagation();
      const w = n.w;
      api.copy((w.cwd ? `cd "${w.cwd}" && ` : '') + `claude --resume ${w.sessionId}`);
      const b = n.q('.resume'); b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy resume command'), 1400);
    };
    n.classList.add('enter');
    setTimeout(() => n.classList.remove('enter'), 600);
    return n;
  }

  function updateFlow(n, w) {
    n.w = w; n.key = w.key;
    const done = w.state === 'ended';
    n.dataset.state = w.state;
    n.classList.toggle('open', folds[w.key] != null ? !!folds[w.key] : w.state === 'live');
    const jd = justDone.get(w.key);
    n.classList.toggle('just-done', !!jd && now() - jd < 15000);

    setText(n.q('.f-title b'), w.title);
    // The pipeline the session runs, at its current stage (the one the counter refers to).
    const pl = w.pipeline;
    const stageName = pl ? (pl.progress && pl.progress.step ? pl.progress.step : pl.stage) : null;
    // The pipeline's name is left out when the session is already named after it.
    const plName = pl && pl.title !== w.title ? pl.title : '';
    const st = pl && stageName && stageName !== pl.title ? stageName : '';
    setText(n.q('.f-stage'), [plName, st].filter(Boolean).join(' › '));
    const sub = [];
    if (w.tokensToday) sub.push(tok(w.tokensToday) + ' tokens today');
    if (w.project && w.project !== w.title) sub.push(w.project);
    setText(n.q('.f-sub'), sub.join(' · '));
    n.q('.f-head').title = `Session ${w.sessionName || w.sessionId}${w.cwd ? '\n' + w.cwd : ''}` +
      `\nToday: ${tok(w.tokensToday || 0)} tokens`;

    const c = w.counts;
    // The ring is the stage's agents: finished out of started. Full once the workflow is over.
    const frac = w.state === 'ended' ? 1 : c.stageTotal ? c.stageDone / c.stageTotal : 0;
    n.q('.ring .val').style.strokeDashoffset = String(RING * (1 - Math.max(frac, w.state === 'live' && !c.stageTotal ? 0.25 : frac)));
    n.q('.ring').classList.toggle('spin', w.state === 'live' && !c.stageTotal && !w.waiting);

    const badge = n.q('.f-badge');
    const wt = w.waiting;
    n.dataset.wait = wt ? wt.kind : '';
    if (wt && wt.kind === 'question') { setText(badge, 'Needs your answer'); badge.className = 'f-badge need'; }
    else if (wt && wt.kind === 'permission') { setText(badge, 'Needs permission'); badge.className = 'f-badge need'; }
    else if (c.running) { setText(badge, `${c.running} running`); badge.className = 'f-badge live'; }
    else if (wt) { setText(badge, 'Waiting on a command'); badge.className = 'f-badge live soft'; }
    else if (w.state === 'live') { setText(badge, 'working'); badge.className = 'f-badge live soft'; }
    else if (w.state === 'interrupted') { setText(badge, 'Stopped'); badge.className = 'f-badge stop'; }
    else if (w.yourTurn) { setText(badge, 'Your turn'); badge.className = 'f-badge turn'; }
    else { setText(badge, 'Done'); badge.className = 'f-badge done'; }
    const canFocus = !!(wt && wt.kind !== 'maybe' && w.cwd && /vscode/i.test(w.entrypoint || 'vscode'));
    badge.classList.toggle('link', canFocus);
    if (wt) badge.title = `${wt.agent ? wt.agent + ': ' : ''}${wt.tool} since ${dur(now() - wt.since)}${canFocus ? '\nClick to open the session' : ''}`; else badge.removeAttribute('title');

    const bits = [];
    if (pl && pl.progress && pl.progress.total > 1) bits.push(`stage ${pl.progress.index}/${pl.progress.total}`);
    if (pl && pl.state === 'live' && c.stageTotal) bits.push(`${c.stageDone}/${c.stageTotal} agents`);
    bits.push(w.state === 'live' ? dur(now() - (w.startedAt || now())) : dur(now() - (w.lastActivity || now())) + ' ago');
    setText(n.q('.f-time'), bits.join(' · '));

    // Where it is: the stages so far, the current one marked.
    const track = n.q('.track');
    const stages = pl ? pl.stages : [];
    const sig = stages.map(s => s.step).join('|') + (done ? '|done' : '');
    if (track.dataset.sig !== sig) {
      track.innerHTML = stages.length < 2 ? '' : stages.map(s => {
        const cur = s.current && !done;
        return `<span class="stp${cur ? ' cur' : ''}${!cur ? ' past' : ''}"><i></i>${s.step}</span>`;
      }).join('<span class="sep"></span>');
      track.dataset.sig = sig;
    }

    // Agents: what each one works on comes first, its type and last tool sit on the right.
    // A running row fills with the workflow's colour against the usual duration of its type
    // (median of the finished ones), and turns orange past 1.25 times that.
    const box = n.q('.ags');
    const keep = new Set();
    const shown = w.agents.slice(0, 8);
    const usual = {};
    for (const ty of new Set(w.agents.map(a => a.type))) {
      const ds = w.agents.filter(a => a.type === ty && a.state === 'done' && a.endedAt && a.startedAt).map(a => a.endedAt - a.startedAt).sort((x, y) => x - y);
      if (ds.length) usual[ty] = ds[Math.floor(ds.length / 2)];
    }
    const order = [];
    shown.forEach((a, i) => {
      if (i > 0 && a.state !== 'running' && shown[i - 1].state === 'running') order.push(n.sep || (n.sep = el('div', 'ag-sep')));
      keep.add(a.id);
      let r = n.rows.get(a.id);
      if (!r) {
        r = el('div', 'ag', '<span class="st"></span><span class="nm"></span><span class="meta"><span class="ty"></span><span class="tl"></span></span><span class="ck"></span>');
        r.q = s => r.querySelector(s);
        n.rows.set(a.id, r);
      }
      order.push(r);
      // A row that just finished lights up once.
      if (r.dataset.state === 'running' && a.state === 'done') { r.classList.add('flash'); setTimeout(() => r.classList.remove('flash'), 700); }
      r.dataset.state = a.state;
      const esc = a.type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const what = (a.description || '').replace(new RegExp('^' + esc + '\\s*'), '');
      setText(r.q('.nm'), what || a.type);
      setText(r.q('.ty'), what ? a.type : '');
      setText(r.q('.tl'), `${a.lastTool ? a.lastTool + ' · ' : ''}${a.tools} tool call${a.tools === 1 ? '' : 's'}`);
      const ran = a.state === 'running' ? now() - a.startedAt : (a.endedAt || a.lastWrite || now()) - a.startedAt;
      setText(r.q('.ck'), a.state === 'interrupted' ? 'stopped' : dur(ran));
      const u = usual[a.type];
      const p = a.state === 'running' && u ? Math.min(1, ran / u) : 0;
      r.style.setProperty('--p', p.toFixed(3));
      r.classList.toggle('over', a.state === 'running' && !!u && ran > u * 1.25);
      r.title = `${a.type} · ${a.description}\n${model(a.model)} · ${a.tools} tool calls${a.lastTool ? ' · last ' + a.lastTool : ''}${u ? '\nusually ' + dur(u) : ''}`;
    });
    order.forEach((node, i) => { if (box.children[i] !== node) box.insertBefore(node, box.children[i] || null); });
    if (n.sep && !order.includes(n.sep)) n.sep.remove();
    for (const [id, r] of n.rows) if (!keep.has(id)) { r.remove(); n.rows.delete(id); }
    const more = w.agents.length - shown.length;
    setText(n.q('.f-more'), more > 0 ? `+ ${more} more` : '');
    n.q('.f-actions').style.display = w.state === 'live' ? 'none' : '';
    n.q('.resume').style.display = w.sessionStatus === 'stopped' ? '' : 'none';
  }

  function render() {
    const rows = state.rows || [];
    const keep = new Set();
    const box = $('flows').querySelector('.g-list');
    rows.forEach((w, i) => {
      keep.add(w.key);
      let n = nodes.get(w.key);
      if (!n) { n = makeFlow(); nodes.set(w.key, n); }
      updateFlow(n, w);
      if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null);
    });
    for (const [k, n] of nodes) if (!keep.has(k)) { n.remove(); nodes.delete(k); }
    $('empty').style.display = rows.length ? 'none' : '';
    if (state.error) $('empty').firstChild.textContent = 'Error: ' + state.error;

    const need = rows.filter(w => w.waiting && w.waiting.kind !== 'maybe').length;
    setText($('needs'), need ? `${need} need${need > 1 ? '' : 's'} you` : '');
    $('needs').style.display = need ? '' : 'none';
    const u = state.usage;
    setText($('uToday'), u ? tok(u.today.tok) : '-');
    // What today's work would cost at API rates (cache reads included): an estimate, not a bill.
    setText($('uCost'), u && u.today.usd ? ` · ≈ ${usd(u.today.usd)}` : '');
    setText($('uWeekCost'), u && u.week.usd ? ` · ${usd(u.week.usd)} this week` : '');
    if (u) {
      const fams = Object.entries(u.today.usdBy || {}).filter(([, v]) => v >= 0.005).sort((a, b) => b[1] - a[1]);
      const days = (u.usdDays || []).filter(v => v > 0);
      $('hero').querySelector('.usage').title =
        `Estimated at API list prices, cache reads included (not what a subscription pays).` +
        `\nToday ${usd(u.today.usd)}${fams.length ? ': ' + fams.map(([f, v]) => `${f} ${usd(v)}`).join(', ') : ''}` +
        `\nThis week (${sinceText(u.week)}) ${usd(u.week.usd)}${days.length ? ' · ' + usd(u.week.usd / days.length) + ' per active day' : ''}`;
    }

    // Plan usage. The bar shows the 5-hour session when the plan has one, else the week;
    // with plan=weekly it always shows the week. The week is then not repeated below.
    const p = state.plan;
    const weeklyOnly = !!(state.prefs && state.prefs.plan === 'weekly');
    const bar = p && p.session && !weeklyOnly ? { w: p.session, label: 'Session', when: { hour: '2-digit', minute: '2-digit' } }
      : p && p.week ? { w: p.week, label: 'Week', when: { weekday: 'short', hour: '2-digit', minute: '2-digit' } } : null;
    $('plan').style.display = bar ? '' : 'none';
    if (bar) {
      const pct = Math.round(bar.w.pct);
      setText($('pLabel'), bar.label);
      setText($('pSession'), pct + '%');
      const at = bar.w.resetsAt ? new Date(bar.w.resetsAt) : null;
      // Values older than 5 minutes (a failed or refused check) say how old they are.
      const stale = p.at && now() - p.at > 5 * 60e3 ? ` · as of ${dur(now() - p.at)} ago` : '';
      setText($('pReset'), (at ? ` · resets ${at.toLocaleString([], bar.when)}` : '') + stale);
      $('pFill').style.width = Math.min(100, pct) + '%';
      $('plan').classList.toggle('high', pct >= 80);
      $('plan').title = `Plan usage${p.plan ? ' (' + p.plan + ')' : ''}, checked ${p.at ? dur(now() - p.at) + ' ago' : ''}${p.status !== 'ok' ? '\n' + p.status : ''}`;
    }
    // A model's own weekly limit: a thin line under the bar, no caption (the tooltip names it).
    const lim = bar && state.prefs && state.prefs.modelLimits !== false ? p.models || [] : [];
    const limSig = lim.map(m => m.name + ':' + Math.round(m.pct) + ':' + m.resetsAt).join('|');
    if (limSig !== modelLimSig) {
      modelLimSig = limSig;
      const box = $('pModels');
      box.innerHTML = '';
      for (const m of lim) {
        const row = el('div', 'pm' + (m.pct >= 80 ? ' high' : ''));
        row.title = `${m.name}: ${Math.round(m.pct)}% of its weekly limit` + (m.resetsAt ? `, resets ${new Date(m.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '');
        const fill = el('i'); fill.style.width = Math.min(100, m.pct) + '%';
        row.appendChild(fill);
        box.appendChild(row);
      }
    }
    // With the session on the bar, the week goes on the pace line below it.
    setText($('pWeek'), bar && bar.label === 'Session' && p.week && !weekPace(p.week) ? `Week ${Math.round(p.week.pct)}% · ` : '');

    // Weekly pace. On the week bar: a hatched stretch up to where the week ends at the pace
    // so far, and a tick where an even pace would be now. Below: even pace and room per day.
    const pc = p && weekPace(p.week);
    const onBar = !!(pc && bar && bar.label === 'Week');
    const proj = onBar && pc.proj != null ? Math.min(100, pc.proj) : 0;
    const used = bar ? Math.min(100, bar.w.pct) : 0;
    $('pProj').style.left = used + '%';
    $('pProj').style.width = Math.max(0, proj - used) + '%';
    $('pTick').style.display = onBar ? '' : 'none';
    if (onBar) $('pTick').style.left = pc.even + '%';
    const pat = $('pAt');
    if (onBar && pc.outAt) { pat.innerHTML = `at this pace out <b>${new Date(pc.outAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</b>`; pat.className = 'pat out'; }
    else if (onBar && pc.proj != null) { pat.innerHTML = `at this pace <b>≈ ${Math.round(pc.proj)}%</b>`; pat.className = 'pat'; }
    else pat.textContent = '';
    if (pc) {
      const room = pc.daysLeft >= 1 ? `room <b>≈ ${Math.round(pc.perDay)}%</b> a day` : `<b>${Math.round(Math.max(0, 100 - p.week.pct))}%</b> left`;
      $('pPace').innerHTML = `${onBar ? 'Even pace' : `Week <b>${Math.round(p.week.pct)}%</b> · even pace`} <b>${Math.round(pc.even)}%</b> now · ${room}`;
      $('pPace').title = `An even pace over the week would be at ${Math.round(pc.even)}% now.` +
        (pc.daysLeft >= 1 ? `\nRoom for about ${Math.round(pc.perDay)}% a day until the reset.` : '') +
        (pc.proj != null ? `\nAt the pace so far, the week ends at about ${Math.round(pc.proj)}%.` : '');
    } else $('pPace').textContent = '';
    if (modelsOpen) renderModels();
    $('hero').classList.toggle('loading', !!u && !u.ready);
  }

  // Where the week stands against an even pace. The weekly window is the 7 days before its reset.
  // The projection (usage so far, extended linearly to the reset) is left out in the first
  // half-day, when it would swing too much; past 100% it becomes the time the limit is reached.
  let modelLimSig = '';
  function weekPace(w) {
    if (!w || !w.resetsAt) return null;
    const WEEK = 7 * 864e5, start = w.resetsAt - WEEK, t = now();
    const f = (t - start) / WEEK;
    if (!(f > 0 && f < 1)) return null;
    const daysLeft = (w.resetsAt - t) / 864e5;
    const proj = t - start >= 12 * 3600e3 ? w.pct / f : null;
    const outAt = proj != null && proj > 100 && w.pct > 0 ? start + (100 / w.pct) * (t - start) : null;
    return { even: 100 * f, proj, outAt, daysLeft, perDay: Math.max(0, 100 - w.pct) / Math.max(daysLeft, 1e-6) };
  }

  // ---------- usage by model ----------
  // The week (since the plan's weekly reset) at API list prices: each model's share, split
  // between the sessions' own turns and their agents, then the projects.
  function sinceText(wk) {
    if (!wk || !wk.since) return 'since Monday';
    return (wk.basis === 'plan' ? 'since reset ' : 'since ') + new Date(wk.since).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }
  const FAMS = [['opus', 'Opus', 0], ['fable', 'Fable', 2], ['sonnet', 'Sonnet', 1], ['haiku', 'Haiku', 3], ['other', 'Other', 4]];
  const money = v => v < 1 ? '<$1' : '$' + Math.round(v).toLocaleString('en-US');
  let modelsOpen = false, modelsSig = '';
  function renderModels(force) {
    const box = $('models');
    const L = state.usage && state.usage.week;
    const sig = L ? Math.round(L.usd * 100) + '|' + state.usage.ready : '-';
    if (!force && sig === modelsSig) return;
    modelsSig = sig;
    if (!L || !L.usd) { box.innerHTML = `<div class="empty">${state.usage && !state.usage.ready ? 'Reading the transcripts…' : 'No usage this week yet.'}</div>`; return; }
    const ms = FAMS.map(([k, name, c]) => ({ name, c, ...(L.models[k] || {}) })).filter(m => m.usd > 0 || m.tok > 0).sort((a, b) => b.usd - a.usd);
    const pct = v => (100 * v / L.usd).toFixed(2) + '%';
    const projects = Object.entries(L.projects).sort((a, b) => b[1] - a[1]);
    const top = projects.slice(0, 5), rest = projects.slice(5);
    if (rest.length) top.push([`${rest.length} other project${rest.length > 1 ? 's' : ''}`, rest.reduce((a, [, v]) => a + v, 0), true]);
    const max = top.length ? Math.max(...top.map(x => x[1])) : 1;
    const esc = s => String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    box.innerHTML = `
      <div class="mo-head">
        <div class="mo-tot"><span>This week, ${sinceText(L)}</span><b>${money(L.usd)}</b></div>
        <div class="mo-stack">${ms.map(m => `<i style="width:${pct(m.usd)};background:var(--c${m.c})"></i>`).join('')}</div>
      </div>
      <div class="g-lbl">By model</div>
      ${ms.map(m => `
        <div class="mo-row">
          <span class="sw8" style="background:var(--c${m.c})"></span>
          <span class="mo-nm"><b>${m.name}</b><span>${tok(m.tok)} tokens</span></span>
          <span class="mo-usd"><b>${money(m.usd)}</b> <span>${Math.round(100 * m.usd / L.usd)}%</span></span>
          <span></span>
          <span class="mo-split"><span class="mo-bar"><i style="width:${m.usd ? 100 * m.main / m.usd : 0}%;background:var(--c${m.c})"></i><i class="lt" style="width:${m.usd ? 100 * m.agents / m.usd : 0}%;background:var(--c${m.c})"></i></span><span>${!m.main ? 'agents only' : !m.agents ? 'sessions only' : Math.round(100 * m.main / m.usd) + '% sessions'}</span></span>
          <span></span>
        </div>`).join('')}
      <div class="mo-note">Small bar: your own sessions (solid) and their agents (light).</div>
      <div class="g-lbl">By project</div>
      ${top.map(([name, v, other]) => `
        <div class="mo-proj${other ? ' other' : ''}" title="${esc(other ? rest.map(([n, x]) => `${n} ${money(x)}`).join('\n') : name)}">
          <span class="mo-pn">${esc(name)}</span>
          <span class="mo-pb"><i style="width:${Math.max(2, 100 * v / max)}%"></i></span>
          <span class="mo-pu">${money(v)}</span>
        </div>`).join('')}
      <div class="mo-note foot">Every session on this machine. At API list prices, cache reads included: not what the plan pays.</div>`;
  }
  function showModels(on) {
    if (on && prefsOpen) showPrefs(false);
    modelsOpen = on;
    if (on) renderModels(true);
    document.body.classList.toggle('models-open', on);
    $('btnModels').classList.toggle('on', on);
  }
  $('btnModels').onclick = () => showModels(!modelsOpen);

  // ---------- compact ----------
  function setCompact(on, tell = true) {
    compact = on;
    document.body.classList.toggle('compact', on);
    if (tell) api.setCompact(on);
    setTimeout(resize, 60); setTimeout(resize, 400);
  }
  $('btnCompact').onclick = () => setCompact(!compact);
  $('btnExpand').onclick = () => setCompact(false);

  // The "needs you" pill opens the first session waiting on the user.
  $('needs').addEventListener('click', e => {
    e.stopPropagation();
    const w = (state.workflows || []).find(x => x.waiting && x.waiting.kind !== 'maybe');
    if (w) api.focusSession(w.cwd, w.entrypoint);
  });
  $('needs').addEventListener('dblclick', e => e.stopPropagation());

  // Compact strip: drag to move it, double-click to expand.
  const hero = $('hero');
  let drag = null;
  hero.addEventListener('mousedown', e => {
    if (!compact || e.button !== 0 || e.target.closest('button')) return;
    drag = { x: e.screenX, y: e.screenY, moved: false };
    api.dragStart();
  });
  addEventListener('mousemove', e => {
    if (!drag) return;
    const dx = e.screenX - drag.x, dy = e.screenY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    drag.moved = true;
    api.dragMove(dx, dy);
  });
  addEventListener('mouseup', () => { if (drag && drag.moved) api.dragEnd(); drag = null; });
  // Double-click toggles: the strip expands, the full window's top area reduces.
  hero.addEventListener('dblclick', e => { if (!e.target.closest('button')) setCompact(!compact); });
  $('btnClose').onclick = () => api.close();
  $('btnTop').onclick = () => api.toggleOnTop();
  api.onOnTop(on => $('btnTop').classList.toggle('on', on));
  $('btnTop').classList.toggle('on', init.onTop);
  addEventListener('keydown', e => {
    if (e.key === 'c' || e.key === 'C') setCompact(!compact);
    if (e.key === 't' || e.key === 'T') api.toggleOnTop();
    if (e.key === ',') showPrefs(!prefsOpen);
    if (e.key === 'm' || e.key === 'M') showModels(!modelsOpen);
    if (e.key === 'Escape') { if (prefsOpen) showPrefs(false); if (modelsOpen) showModels(false); }
  });

  // ---------- settings panel ----------
  const PREFS = [
    { group: 'Plan' },
    { key: 'plan', label: 'Limit shown', hint: 'Auto shows the 5-hour session when the plan has one', choices: [['auto', 'Auto'], ['weekly', 'Weekly only']] },
    { key: 'modelLimits', label: 'Model limits', hint: 'A thin line for a model with a weekly limit of its own, and its warnings' },
    { group: 'Window' },
    { key: 'onTop', label: 'Keep on top' },
    { key: 'startAtLogin', label: 'Start at login' },
    { group: 'Desktop notifications' },
    { key: 'notifyDone', label: 'Workflow finished' },
    { key: 'notifyNeeds', label: 'Needs your answer or permission' },
    { key: 'planAlerts', label: 'Plan usage at 80% and 95%' },
  ];
  let prefsOpen = false, prefs = null, prefsMsg = '';
  function renderPrefs() {
    if (!prefs) return;
    const box = $('prefs');
    box.innerHTML = '';
    for (const it of PREFS) {
      if (it.group) { box.appendChild(el('div', 'g-lbl', it.group)); continue; }
      const v = prefs.values[it.key];
      const row = el('div', 'pr');
      const lb = el('span', 'lb'); lb.textContent = it.label;
      if (it.hint) { const s = el('small'); s.textContent = it.hint; lb.appendChild(s); }
      if (it.key in prefs.overrides) { const s = el('small', 'ovr'); s.textContent = 'Set at launch, not saved'; lb.appendChild(s); }
      row.appendChild(lb);
      if (it.choices) {
        const seg = el('div', 'seg');
        for (const [val, name] of it.choices) {
          const b = el('button', val === v ? 'on' : ''); b.textContent = name;
          b.onclick = () => setPref(it.key, val);
          seg.appendChild(b);
        }
        row.appendChild(seg);
      } else {
        const sw = el('button', 'sw'); sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(!!v));
        sw.onclick = () => setPref(it.key, !v);
        row.appendChild(sw);
      }
      box.appendChild(row);
    }
    box.appendChild(el('div', 'g-lbl', 'App'));
    const acts = el('div', 'pr-acts');
    if (prefs.platform === 'win32') {
      const b = el('button', 'act'); b.textContent = 'Create shortcut';
      b.title = 'On the Desktop and in the Start menu';
      b.onclick = async () => {
        const r = await api.makeShortcut();
        prefsMsg = r.error || 'Shortcut on the Desktop and in the Start menu.';
        renderPrefs();
      };
      acts.appendChild(b);
    }
    const f = el('button', 'act'); f.textContent = 'Open settings folder'; f.onclick = () => api.openSettingsFolder();
    acts.appendChild(f);
    const h = el('button', 'act'); h.textContent = 'Open usage history';
    h.title = 'Day-by-day usage per project, model, pipeline and agent type, one CSV per month';
    h.onclick = () => api.openUsageFolder();
    acts.appendChild(h);
    box.appendChild(acts);
    if (prefsMsg) { const m = el('div', 'pr-msg'); m.textContent = prefsMsg; box.appendChild(m); }
  }
  async function setPref(key, value) {
    const r = await api.setPref(key, value);
    if (r) { prefs = r; renderPrefs(); }
  }
  async function showPrefs(on) {
    if (on && modelsOpen) showModels(false);
    prefsOpen = on;
    if (on) { prefs = await api.getPrefs(); prefsMsg = ''; renderPrefs(); }
    document.body.classList.toggle('prefs-open', on);
    $('btnPrefs').classList.toggle('on', on);
  }
  $('btnPrefs').onclick = () => showPrefs(!prefsOpen);
  api.onPrefs(p => { prefs = p; if (prefsOpen) renderPrefs(); });

  // ---------- data in ----------
  api.onState(s => {
    state = s;
    skew = s.now - Date.now();
    field.sync(s, s.now);
    render();
  });
  // A finished workflow lights up its session's row for a moment.
  api.onFinished(key => { justDone.set(String(key).split(':')[0], now()); render(); });
  api.onForceCompact(on => setCompact(on, false));
  api.onForceTheme(() => {});
  setInterval(render, 1000);

  let last = performance.now();
  function frame(ts) {
    const dt = (ts - last) / 1000; last = ts;
    field.step(dt, ts / 1000);
    try { inst && inst.draw(field, ts / 1000, dt); } catch (e) { console.error(e); }
    requestAnimationFrame(frame);
  }

  if (compact) document.body.classList.add('compact');
  mount();
  render();
  requestAnimationFrame(frame);
})();
