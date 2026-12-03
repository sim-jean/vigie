'use strict';
// Draws the app icon (an atom on a dark rounded square) without any dependency
// and writes build/icon.png (512 px) and build/icon.ico (16 to 256 px).
// Run: node scripts/make-icon.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BG_TOP = [0x26, 0x29, 0x3a], BG_BOT = [0x18, 0x1a, 0x25];
const NUCLEUS = [0x6b, 0x7c, 0xff], ELECTRON = [0x2f, 0xae, 0x9f], ORBIT = [0xd8, 0xdb, 0xe8];

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const ss = size <= 32 ? 6 : 4;                     // supersampling per axis
  const stroke = Math.max(0.022, 1.4 / size);         // orbit width, at least ~1.3 px
  const orbits = [-32, 32].map(d => d * Math.PI / 180);
  const A = 0.37, B = 0.135;
  const eAng = 0.9;                                  // electron position on the first orbit
  const ex = 0.5 + Math.cos(orbits[0]) * A * Math.cos(eAng) - Math.sin(orbits[0]) * B * Math.sin(eAng);
  const ey = 0.5 + Math.sin(orbits[0]) * A * Math.cos(eAng) + Math.cos(orbits[0]) * B * Math.sin(eAng);

  const inRounded = (x, y) => {
    const r = 0.23, m = 0.03;                        // corner radius, margin
    const qx = Math.max(Math.abs(x - 0.5) - (0.5 - m - r), 0);
    const qy = Math.max(Math.abs(y - 0.5) - (0.5 - m - r), 0);
    return Math.hypot(qx, qy) <= r;
  };
  const ellipseDist = (x, y, rot) => {
    const dx = x - 0.5, dy = y - 0.5;
    const u = dx * Math.cos(rot) + dy * Math.sin(rot), v = -dx * Math.sin(rot) + dy * Math.cos(rot);
    const f = Math.hypot(u / A, v / B);
    if (f === 0) return 1;
    const g = Math.hypot(u / (A * A), v / (B * B)) / f;
    return Math.abs(f - 1) / g;
  };

  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sj = 0; sj < ss; sj++) for (let si = 0; si < ss; si++) {
      const x = (i + (si + 0.5) / ss) / size, y = (j + (sj + 0.5) / ss) / size;
      if (!inRounded(x, y)) continue;
      // background, vertical gradient
      let c = BG_TOP.map((t, k) => t + (BG_BOT[k] - t) * y);
      const mix = (col, al) => { c = c.map((t, k) => t + (col[k] - t) * al); };
      // soft halo around the nucleus
      const dn = Math.hypot(x - 0.5, y - 0.5);
      mix(NUCLEUS, 0.35 * Math.exp(-Math.pow(dn / 0.17, 2)));
      // orbits
      for (const rot of orbits) if (ellipseDist(x, y, rot) < stroke / 2) mix(ORBIT, 0.42);
      // nucleus
      if (dn < 0.105) mix(NUCLEUS, 1);
      // electron with a thin dark rim so it separates from the orbit
      const de = Math.hypot(x - ex, y - ey);
      if (de < 0.062) mix(BG_BOT, 1);
      if (de < 0.047) mix(ELECTRON, 1);
      r += c[0]; g += c[1]; b += c[2]; a += 1;
    }
    const n = ss * ss, o = (j * size + i) * 4;
    if (a) { px[o] = r / a; px[o + 1] = g / a; px[o + 2] = b / a; }
    px[o + 3] = Math.round(255 * a / n);
  }
  return px;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return buf => { let c = 0xffffffff; for (const v of buf) c = t[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
})();

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(CRC(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function ico(images) {             // images: [{size, data(png)}]
  const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const dir = images.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([head, ...dir, ...images.map(i => i.data)]);
}

const out = path.join(__dirname, '..', 'build');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), png(512, render(512)));
fs.writeFileSync(path.join(out, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map(s => ({ size: s, data: png(s, render(s)) }))));
console.log('wrote build/icon.png and build/icon.ico');
