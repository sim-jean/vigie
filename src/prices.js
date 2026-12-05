'use strict';
// API list prices, in dollars per million tokens (Anthropic first-party rates, checked 2026-12-05).
// Used to turn the usage recorded in transcripts into an estimate of what the same work would
// cost at API rates. On a subscription plan this is not what is paid: it is a yardstick.
//
// Cache writes are priced from the input rate: x1.25 for the 5-minute cache, x2 for the 1-hour
// cache (Claude Code uses the 1-hour one). Cache reads have their own rate per model.
// Fast mode doubles every rate. A model id matches an entry when, once its date suffix
// (-20250514) is dropped, it is the entry or starts with the entry followed by '-'; the first
// entry that matches wins, so the most specific come first.
// A fifth column, when present, gives the rates of a prompt longer than the fourth's threshold
// (Haiku 5.5: prompts over 100k tokens, counting input, cache writes and cache reads).

const PRICES = [
  // id prefix              input  output  cache read
  ['claude-fable-5-2',        8,     40,     0.20],
  ['claude-mythos-5-2',       8,     40,     0.20],
  ['claude-fable-5-1',       10,     50,     0.25],
  ['claude-mythos-5-1',      10,     50,     0.25],
  ['claude-fable-5',         10,     50,     1.00],
  ['claude-mythos-5',        10,     50,     1.00],
  ['claude-opus-5-5',         4,     20,     0.20],
  ['claude-opus-4-1',        15,     75,     1.50],
  ['claude-opus-4-5',         5,     25,     0.50],
  ['claude-opus-4-6',         5,     25,     0.50],
  ['claude-opus-4-7',         5,     25,     0.50],
  ['claude-opus-4-8',         5,     25,     0.50],
  ['claude-opus-4',          15,     75,     1.50], // Opus 4
  ['claude-opus',             5,     25,     0.50], // 5
  ['claude-sonnet-5-5',       2,     10,     0.10],
  ['claude-sonnet-5',         2,     10,     0.20],
  ['claude-sonnet',           3,     15,     0.30], // 4.6
  ['claude-haiku-5-5',        0.10,  0.50,   0.01, { over: 100000, i: 0.50, o: 2.50, r: 0.05 }],
  ['claude-haiku',            1,     5,      0.10], // 4.5
];

const WRITE_5M = 1.25, WRITE_1H = 2, FAST = 2;

// promptTokens: the request's whole prompt (input + cache writes + cache reads), for tiered models.
function rates(model, promptTokens) {
  const id = (model || '').replace(/-\d{8}$/, '');
  for (const [p, i, o, r, long] of PRICES) {
    if (id !== p && !id.startsWith(p + '-')) continue;
    if (long && promptTokens > long.over) return { i: long.i, o: long.o, r: long.r };
    return { i, o, r };
  }
  return null;
}

// Dollars for one response. u: { inp, out, cw, cw5, cw1h, cr }, speed: 'fast' or anything else.
// When the write is not broken down by duration, it is counted as a 1-hour write.
function cost(model, u, speed) {
  const p = rates(model, u.inp + u.cw + u.cr);
  if (!p) return 0;
  const split = u.cw5 + u.cw1h > 0;
  const w5 = split ? u.cw5 : 0, w1 = split ? u.cw1h : u.cw;
  const usd = (u.inp * p.i + u.out * p.o + w5 * p.i * WRITE_5M + w1 * p.i * WRITE_1H + u.cr * p.r) / 1e6;
  return speed === 'fast' ? usd * FAST : usd;
}

module.exports = { cost, rates, PRICES };
