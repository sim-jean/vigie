'use strict';
// Claude plan usage (Max / Pro): the 5-hour session and weekly percentages with their reset
// times, as /usage shows them. Uses the Claude Code login on this machine:
//   Windows / Linux: ~/.claude/.credentials.json     macOS: Keychain item "Claude Code-credentials"
// The token is only ever sent to api.anthropic.com. It is never refreshed here: refreshing
// rotates it and could sign Claude Code out. If it has expired, we wait for Claude Code to
// refresh it (it does so on its next request) and keep showing the last known values.

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';

function readCredentials(root) {
  return new Promise(resolve => {
    const file = path.join(root, '.credentials.json');
    if (fs.existsSync(file)) {
      try { return resolve(JSON.parse(fs.readFileSync(file, 'utf8')).claudeAiOauth || null); } catch { return resolve(null); }
    }
    if (process.platform !== 'darwin') return resolve(null);
    execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(String(out).trim()).claudeAiOauth || null); } catch { resolve(null); }
    });
  });
}

function getJson(url, token) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      timeout: 10000,
      headers: { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'vigie', Accept: 'application/json' },
    }, res => {
      let body = '';
      res.on('data', d => (body += d));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          const e = new Error('HTTP ' + res.statusCode);
          e.status = res.statusCode;
          e.retryAfter = Number(res.headers['retry-after']) || null;   // seconds, when the server says
          return reject(e);
        }
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const win = w => (w && typeof w.utilization === 'number' ? { pct: w.utilization, resetsAt: Date.parse(w.resets_at) || null } : null);

// Weekly limits of their own that some models have, under the name the endpoint gives them.
const models = j => (Array.isArray(j.limits) ? j.limits : [])
  .filter(l => l && l.scope && l.scope.model && l.scope.model.display_name && typeof l.percent === 'number')
  .map(l => ({
    name: String(l.scope.model.display_name),
    pct: typeof l.percent_precise === 'number' ? l.percent_precise : l.percent,
    resetsAt: Date.parse(l.resets_at) || null,
  }));

// The last values are kept on disk (cacheFile), so the bar shows at once after a restart and
// stays through a failed check, with the time it was last checked. When the endpoint says
// "too many requests" (429), Vigie waits as long as it is told (else 5 minutes, doubling up to
// 30) before asking again.
class PlanUsage {
  constructor(root = path.join(os.homedir(), '.claude'), cacheFile = null) {
    this.root = root;
    this.cacheFile = cacheFile;
    this.value = null;   // { session, week, models, plan, at }
    this.status = 'pending';
    this.busy = false;
    this.waitUntil = 0;
    this.backoff = 0;
    if (cacheFile) {
      try {
        const v = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (v && v.at) { this.value = v; this.status = 'cached'; }
      } catch {}
    }
  }

  save() {
    if (!this.cacheFile || !this.value) return;
    try { fs.writeFileSync(this.cacheFile, JSON.stringify(this.value)); } catch {}
  }

  async refresh() {
    if (this.busy || Date.now() < this.waitUntil) return;
    this.busy = true;
    try {
      const cred = await readCredentials(this.root);
      if (!cred || !cred.accessToken) { this.status = 'no-login'; return; }
      if (cred.expiresAt && cred.expiresAt < Date.now()) { this.status = 'token-expired'; return; }
      const j = await getJson(ENDPOINT, cred.accessToken);
      this.value = { session: win(j.five_hour), week: win(j.seven_day), models: models(j), plan: cred.subscriptionType || null, at: Date.now() };
      this.status = 'ok';
      this.backoff = 0;
      this.save();
    } catch (e) {
      this.status = 'error: ' + (e && e.message || e);
      if (e && e.status === 429) {
        this.backoff = Math.min(30 * 60e3, this.backoff ? this.backoff * 2 : 5 * 60e3);
        this.waitUntil = Date.now() + (e.retryAfter ? e.retryAfter * 1000 : this.backoff);
        this.status = 'rate-limited, next check ' + new Date(this.waitUntil).toTimeString().slice(0, 5);
      }
    } finally {
      this.busy = false;
    }
  }

  snapshot() { return this.value ? { ...this.value, status: this.status } : { status: this.status }; }
}

module.exports = { PlanUsage };
