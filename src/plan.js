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
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const win = w => (w && typeof w.utilization === 'number' ? { pct: w.utilization, resetsAt: Date.parse(w.resets_at) || null } : null);

class PlanUsage {
  constructor(root = path.join(os.homedir(), '.claude')) {
    this.root = root;
    this.value = null;   // { session, week, plan, at }
    this.status = 'pending';
    this.busy = false;
  }

  async refresh() {
    if (this.busy) return;
    this.busy = true;
    try {
      const cred = await readCredentials(this.root);
      if (!cred || !cred.accessToken) { this.status = 'no-login'; return; }
      if (cred.expiresAt && cred.expiresAt < Date.now()) { this.status = 'token-expired'; return; }
      const j = await getJson(ENDPOINT, cred.accessToken);
      this.value = { session: win(j.five_hour), week: win(j.seven_day), plan: cred.subscriptionType || null, at: Date.now() };
      this.status = 'ok';
    } catch (e) {
      this.status = 'error: ' + (e && e.message || e);
    } finally {
      this.busy = false;
    }
  }

  snapshot() { return this.value ? { ...this.value, status: this.status } : { status: this.status }; }
}

module.exports = { PlanUsage };
