'use strict';
// Atom: one small nucleus per open session, its agents as electrons on faint tilted orbits.
// Deliberately quiet: thin lines, small marks, slow motion, no background of its own.
// No colour per session: a session at work is drawn in ink (the text colour), an idle one in
// grey, and one waiting for the user in orange, the only colour.
// `colors` remains for charts (usage by model), not for the atoms.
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
          const ink = dark ? '#f0f0f3' : '#111114', dim = dark ? '#5e5f66' : '#a3a4ab', need = dark ? '#ff9a3d' : '#e5600a';
          const colOf = mode => mode === 'needs' ? need : mode === 'off' ? dim : ink;
          const modeOf = gid => { const c = bodies.find(x => x.kind === 'core' && x.gid === gid); return c ? c.mode : 'busy'; };
          const bodies = field.list().filter(b => b.x !== null && b.life > 0.01);
          const agentsOf = gid => bodies.filter(b => b.kind === 'agent' && b.gid === gid);

          const electron = (b, front) => {
            if (b.kind !== 'agent' || (b.depth >= 0) !== front) return;
            const col = b.state === 'interrupted' ? dim : colOf(modeOf(b.gid) === 'needs' ? 'needs' : 'busy');
            const depth = 0.75 + 0.25 * (b.depth || 0);
            const r = b.r * depth * b.life;
            ctx.globalAlpha = b.life * (b.state === 'running' ? 0.8 + 0.2 * depth : 0.5);
            ctx.beginPath(); ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
            if (b.state === 'done') { ctx.lineWidth = 1; ctx.strokeStyle = col; ctx.stroke(); }
            else { ctx.fillStyle = col; ctx.fill(); }
            ctx.globalAlpha = 1;
          };

          // Electrons behind the nucleus first, then orbits and nucleus, then those in front.
          for (const b of bodies) electron(b, false);
          for (const c of bodies) {
            if (c.kind !== 'core') continue;
            const col = colOf(c.mode);
            // Only a session at work (or waiting for you) glows and breathes.
            const busy = c.mode === 'busy' || c.mode === 'needs';
            const n = agentsOf(c.gid).length;
            if (n) {
              for (let ring = 0; ring < field.atomRings(n); ring++) {
                const o = field.atomOrbit(c.gi, G, n, ring);
                ctx.beginPath();
                ctx.ellipse(c.x, c.y, o.R, o.R * 0.34, o.tilt, 0, Math.PI * 2);
                ctx.lineWidth = 1;
                ctx.strokeStyle = rgba(col, (dark ? 0.3 : 0.3) * c.life);
                ctx.stroke();
              }
            }
            const pulse = busy ? 1 + Math.sin(t * 2.2 + c.seed) * 0.07 : 1;
            const r = c.r * c.life * pulse;
            const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r * 3.2);
            g.addColorStop(0, rgba(col, busy ? (dark ? 0.12 : 0.1) : 0));
            g.addColorStop(1, rgba(col, 0));
            ctx.fillStyle = g;
            ctx.beginPath(); ctx.arc(c.x, c.y, r * 3.2, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = busy || c.mode === 'on' ? col : rgba(col, 0.8);
            ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, Math.PI * 2); ctx.fill();
          }
          for (const b of bodies) electron(b, true);
        },
        destroy() {},
      };
    },
  };
})();
