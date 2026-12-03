'use strict';
// API list prices, in dollars per million tokens (Anthropic first-party rates, checked 2026-11-23).
// Used to turn the usage recorded in transcripts into an estimate of what the same work would
// cost at API rates. On a subscription plan this is not what is paid: it is a yardstick.
//
// Cache writes are priced from the input rate: x1.25 for the 5-minute cache, x2 for the 1-hour
// cache (Claude Code uses the 1-hour one). Cache reads have their own rate per model.
// Fast mode doubles every rate. Matching is by prefix of the model id, most specific first.

const PRICES = [
  // id prefix              input  output  cache read
  ['claude-fable-5-2',        8,     40,     0.20],
  ['claude-mythos-5-2',       8,     40,     0.20],
  ['claude-fable-5',         10,     50,     1.00], // 5 and 5.1
  ['claude-mythos-5',        10,     50,     1.00],
  ['claude-opus-5-5',         4,     20,     0.20],
  ['claude-opus',             5,     25,     0.50], // 5, 4.8, 4.7, 4.6
  ['claude-sonnet-5-5',       2,     10,     0.10],
  ['claude-sonnet-5',         2,     10,     0.20],
  ['claude-sonnet',           3,     15,     0.30], // 4.6
  ['claude-haiku-5-5',        0.10,  0.50,   0.01],
  ['claude-haiku',            1,     5,      0.10], // 4.5
];

const WRITE_5M = 1.25, WRITE_1H = 2, FAST = 2;

function rates(model) {
  for (const [p, i, o, r] of PRICES) if ((model || '').startsWith(p)) return { i, o, r };
  return null;
}

// Dollars for one response. u: { inp, out, cw, cw5, cw1h, cr }, speed: 'fast' or anything else.
// When the write is not broken down by duration, it is counted as a 1-hour write.
function cost(model, u, speed) {
  const p = rates(model);
  if (!p) return 0;
  const split = u.cw5 + u.cw1h > 0;
  const w5 = split ? u.cw5 : 0, w1 = split ? u.cw1h : u.cw;
  const usd = (u.inp * p.i + u.out * p.o + w5 * p.i * WRITE_5M + w1 * p.i * WRITE_1H + u.cr * p.r) / 1e6;
  return speed === 'fast' ? usd * FAST : usd;
}

module.exports = { cost, rates, PRICES };
