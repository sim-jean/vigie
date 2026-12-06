'use strict';
// Shared motion model. Every theme draws the same bodies; only the look differs.
// A session is a "core"; each of its agents is a body orbiting it (or sitting in a grid).
// Bodies are keyed, so a state change animates instead of popping.

window.VigieThemes = {};

class Field {
  constructor() {
    this.bodies = new Map();
    this.slots = new Map();   // sessionId -> stable colour slot
    this.nextSlot = 0;
    this.groups = [];
    this.rect = { x: 0, y: 0, w: 300, h: 180 };
    this.layout = 'orbit';
  }

  orderOf(id) {
    if (!this.order) { this.order = new Map(); this.nextOrder = 0; }
    if (!this.order.has(id)) this.order.set(id, this.nextOrder++);
    return this.order.get(id);
  }

  // Room for one atom: nuclei sit in a row centred in the band, no wider apart than this.
  spacing(G) { return Math.min(80, this.rect.w / Math.max(1, G)); }

  slotFor(id) {
    if (!this.slots.has(id)) this.slots.set(id, this.nextSlot++ % 5);
    return this.slots.get(id);
  }

  sync(state, now) {
    // The sessions in the list, one nucleus each, in the order they were first seen so they do
    // not swap places. Lit while the session works (with a glow) or has just answered (still);
    // orange when it waits for the user; grey once stopped. Its agents are the electrons.
    // A session that has gone quiet leaves the list, and the band, together.
    const shown = (state.rows || []).map(r => ({ ...r, id: r.sessionId, status: r.sessionStatus }))
      .sort((a, b) => this.orderOf(a.id) - this.orderOf(b.id)).slice(0, 8);
    const mode = s => s.waiting && s.waiting.kind !== 'maybe' ? 'needs' : s.state === 'live' ? 'busy' : s.state === 'interrupted' || s.status === 'stopped' ? 'off' : 'on';
    this.groups = shown.map(s => ({ id: s.id, slot: this.slotFor(s.id), running: s.counts.running, status: s.status }));

    const seen = new Set();
    shown.forEach((s, gi) => {
      const ck = 's:' + s.id;
      seen.add(ck);
      this.upsert(ck, { kind: 'core', gid: s.id, gi, slot: this.slotFor(s.id), state: s.status, mode: mode(s), weight: s.counts.running });
      const list = (s.agents || []).filter(a => a.state === 'running' || (a.endedAt && now - a.endedAt < 14000));
      // Oldest first, so a new agent takes the next free place instead of shuffling everyone.
      list.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      list.forEach((a, k) => {
        const key = 'a:' + a.id;
        seen.add(key);
        this.upsert(key, { kind: 'agent', gid: s.id, gi, slot: this.slotFor(s.id), state: a.state, idx: k, n: list.length, type: a.type, startedAt: a.startedAt });
      });
    });
    for (const [k, b] of this.bodies) if (!seen.has(k)) b.dying = true;
  }

  upsert(key, props) {
    let b = this.bodies.get(key);
    if (!b) {
      b = { key, x: null, y: null, vx: 0, vy: 0, r: 0, life: 0, dying: false, seed: Math.random() * 1000, born: performance.now(), changedAt: performance.now(), rot: 0, ...props };
      this.bodies.set(key, b);
      return;
    }
    if (props.state !== b.state) b.changedAt = performance.now();
    b.dying = false;
    Object.assign(b, props);
  }

  coreCenter(gi, G, t) {
    const r = this.rect;
    const S = this.layout === 'atom' ? this.spacing(G) : r.w / G;
    const cx = this.layout === 'atom' ? r.x + (r.w - S * G) / 2 + S * (gi + 0.5) : r.x + r.w * (gi + 0.5) / G;
    const cy = r.y + r.h * 0.5;
    return { x: cx + Math.sin(t * 0.31 + gi * 2.1) * 5, y: cy + Math.cos(t * 0.27 + gi * 1.3) * 4 };
  }

  // Atom layout: up to three tilted orbits per nucleus, sized to the room each session has.
  atomRings(n) { return Math.max(1, Math.min(3, Math.ceil(n / 4))); }
  atomOrbit(gi, G, n, ring) {
    // The compact strip's band is low: let orbits spread sideways rather than collapse onto the nucleus.
    const room = Math.min(this.spacing(G), Math.max(this.rect.h * 1.25, 54));
    const R0 = 15 + Math.min(10, n * 1.2);
    const R = R0 + ring * 5;
    const s = Math.min(1, (room - 6) / (2 * (R0 + 10)));
    return { R: R * s, tilt: -0.5 + ring * (Math.PI / 3) + gi * 0.35, s: Math.max(0.6, s), ring };
  }

  coreRadius(b, G) {
    if (this.layout === 'atom') return b.mode === 'busy' || b.mode === 'needs' ? 5.2 : b.mode === 'on' ? 4.4 : 3.4;
    const scale = Math.min(1, this.rect.w / (G * 120), this.rect.h / 150);
    const base = b.state === 'busy' || b.weight > 0 ? 17 + 3.2 * Math.sqrt(b.weight || 0) : 10;
    return Math.min(base, 34) * Math.max(scale, 0.55);
  }

  targets(b, t) {
    const G = Math.max(1, this.groups.length);
    const c = this.coreCenter(b.gi, G, t);
    if (b.kind === 'core') {
      const cr = this.coreRadius(b, G);
      if (this.layout === 'grid') return { x: this.rect.x + this.rect.w * (b.gi + 0.5) / G, y: this.rect.y + 14 + cr * 0.85, r: cr * 0.85 };
      return { x: c.x, y: c.y, r: cr };
    }
    const core = this.bodies.get('s:' + b.gid);
    if (this.layout === 'atom') {
      const o = this.atomOrbit(b.gi, G, b.n, b.idx % this.atomRings(b.n));
      const rings = this.atomRings(b.n);
      const k = Math.floor(b.idx / rings), m = Math.ceil((b.n - (b.idx % rings)) / rings);
      const dir = o.ring % 2 ? -1 : 1;
      const a = (2 * Math.PI * k) / Math.max(1, m) + t * 0.55 * dir / (1 + o.ring * 0.25) + o.ring * 1.7;
      const ex = Math.cos(a) * o.R, ey = Math.sin(a) * o.R * 0.34;
      b.depth = Math.sin(a);   // > 0 in front of the nucleus, < 0 behind
      // Electrons big enough to see at a glance, even a single one.
      // A floor, so the compact strip's low band does not shrink them out of sight.
      let r = Math.max(3.6, 3.8 * o.s);
      if (b.state === 'done') r *= 0.8;
      return { x: c.x + ex * Math.cos(o.tilt) - ey * Math.sin(o.tilt), y: c.y + ex * Math.sin(o.tilt) + ey * Math.cos(o.tilt), r };
    }
    const cr = core ? this.coreRadius(core, G) : 18;
    const scale = Math.min(1, this.rect.w / (G * 120), this.rect.h / 150);
    if (this.layout === 'grid') {
      const colW = this.rect.w / G;
      const cell = Math.max(14, Math.min(22, colW / 5));
      const cols = Math.max(2, Math.floor((colW - 12) / cell));
      const row = Math.floor(b.idx / cols), col = b.idx % cols;
      const rowW = Math.min(cols, b.n - row * cols) * cell;
      const x0 = this.rect.x + colW * b.gi + (colW - rowW) / 2 + cell / 2;
      const y0 = this.rect.y + 14 + cr * 1.7 + 18;
      let y = y0 + row * cell;
      if (b.state === 'interrupted') y += 6;
      return { x: x0 + col * cell, y, r: cell * 0.36 };
    }
    // Orbit: rings of 8, 13, 18 ... around the core.
    let ring = 0, cap = 8, k = b.idx;
    while (k >= cap) { k -= cap; ring++; cap += 5; }
    const inRing = Math.min(cap, b.n - (b.idx - k));
    const dir = (b.gi % 2 ? -1 : 1) * (ring % 2 ? -1 : 1);
    const a = (2 * Math.PI * k) / inRing + t * 0.32 * dir / (1 + ring * 0.5) + b.gi * 0.7;
    let R = (cr + 15 + ring * 15 * scale + Math.sin(t * 1.3 + b.seed) * 2.2) * Math.max(scale, 0.7);
    let r = 6.4 * Math.max(scale, 0.65);
    if (b.state === 'done') { R += 22; r *= 0.55; }
    if (b.state === 'interrupted') { R += 10; r *= 0.8; }
    let y = c.y + Math.sin(a) * R * 0.82;
    if (b.state === 'interrupted') y += 18;
    return { x: c.x + Math.cos(a) * R, y, r };
  }

  step(dt, t) {
    dt = Math.min(dt, 0.05);
    for (const [k, b] of this.bodies) {
      const tg = this.targets(b, t);
      if (b.x === null) {
        // New agents leave from their core.
        const core = this.bodies.get('s:' + b.gid);
        b.x = core && core.x !== null ? core.x : tg.x;
        b.y = core && core.y !== null ? core.y : tg.y;
      }
      const stiff = this.layout === 'grid' ? 90 : 38, damp = this.layout === 'grid' ? 14 : 8.5;
      b.vx += ((tg.x - b.x) * stiff - b.vx * damp) * dt;
      b.vy += ((tg.y - b.y) * stiff - b.vy * damp) * dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      const pulse = b.kind === 'agent' && b.state === 'running' ? 1 + Math.sin(t * 3.1 + b.seed) * 0.08 : 1;
      b.r += (tg.r * pulse - b.r) * Math.min(1, dt * 7);
      b.life += ((b.dying ? 0 : 1) - b.life) * Math.min(1, dt * (b.dying ? 3.2 : 4.5));
      if (b.dying && b.life < 0.02) this.bodies.delete(k);
    }
  }

  list() { return [...this.bodies.values()]; }
}

window.Field = Field;

// Helpers shared by themes.
window.VigieUtil = {
  hex(h) {
    const n = parseInt(h.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  },
  rgba(h, a) { const [r, g, b] = VigieUtil.hex(h); return `rgba(${r},${g},${b},${a})`; },
  hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; },
  ease: { backOut: x => 1 + 2.7 * Math.pow(x - 1, 3) + 1.7 * Math.pow(x - 1, 2), cubicOut: x => 1 - Math.pow(1 - x, 3) },
};
