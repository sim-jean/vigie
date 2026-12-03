'use strict';
// Atom: one small nucleus per active session, its agents as electrons on faint tilted orbits.
// Deliberately quiet: thin lines, small marks, slow motion, no background of its own.
(() => {
  VigieThemes.atom = {
    label: 'Atom',
    colors: ['#3b6cf6', '#0f9f8f', '#c2559b', '#c98a1b', '#7b7c85'],
    layout: 'atom',
    create(canvas) {
      const ctx = canvas.getContext('2d');
      let W = 0, H = 0, dpr = 1;
      const rgba = VigieUtil.rgba;

      return {
        resize(w, h, d) { W = w; H = h; dpr = d; canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); },
        draw(field, t) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, W, H);
          const dark = document.body.classList.contains('dark');
          const G = Math.max(1, field.groups.length);
          const bodies = field.list().filter(b => b.x !== null && b.life > 0.01);
          const agentsOf = gid => bodies.filter(b => b.kind === 'agent' && b.gid === gid);

          const electron = (b, front) => {
            if (b.kind !== 'agent' || (b.depth >= 0) !== front) return;
            const col = b.state === 'interrupted' ? (dark ? '#6c7080' : '#a3a7b5') : VigieThemes.atom.colors[b.slot];
            const depth = 0.75 + 0.25 * (b.depth || 0);
            const r = b.r * depth * b.life;
            ctx.globalAlpha = b.life * (b.state === 'running' ? 0.55 + 0.45 * depth : 0.5);
            ctx.beginPath(); ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
            if (b.state === 'done') { ctx.lineWidth = 1; ctx.strokeStyle = col; ctx.stroke(); }
            else { ctx.fillStyle = col; ctx.fill(); }
            ctx.globalAlpha = 1;
          };

          // Electrons behind the nucleus first, then orbits and nucleus, then those in front.
          for (const b of bodies) electron(b, false);
          for (const c of bodies) {
            if (c.kind !== 'core') continue;
            const col = VigieThemes.atom.colors[c.slot];
            const busy = c.state === 'busy' || c.weight > 0;
            const n = agentsOf(c.gid).length;
            if (n) {
              for (let ring = 0; ring < field.atomRings(n); ring++) {
                const o = field.atomOrbit(c.gi, G, n, ring);
                ctx.beginPath();
                ctx.ellipse(c.x, c.y, o.R, o.R * 0.34, o.tilt, 0, Math.PI * 2);
                ctx.lineWidth = 1;
                ctx.strokeStyle = rgba(col, (dark ? 0.22 : 0.26) * c.life);
                ctx.stroke();
              }
            }
            const pulse = busy ? 1 + Math.sin(t * 2.2 + c.seed) * 0.07 : 1;
            const r = c.r * c.life * pulse;
            const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r * 3.2);
            g.addColorStop(0, rgba(col, busy ? 0.22 : 0.08));
            g.addColorStop(1, rgba(col, 0));
            ctx.fillStyle = g;
            ctx.beginPath(); ctx.arc(c.x, c.y, r * 3.2, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = busy ? col : rgba(col, 0.45);
            ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, Math.PI * 2); ctx.fill();
          }
          for (const b of bodies) electron(b, true);
        },
        destroy() {},
      };
    },
  };
})();
