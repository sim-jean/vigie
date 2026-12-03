'use strict';
// `npm run phone`: turns phone access on (creates remote.json with a key and an ntfy topic
// the first time, keeps them afterwards) and prints what to set up on the iPhone.
//   --off            turn it off (keeps the key and topic)
//   --push on|off    push notifications through ntfy (off unless asked for)
//   --detail on|off  push notifications with titles and projects, or generic text only
//   --new-key        replace the key (the widget and the page must then be set up again)
const fs = require('fs');
const os = require('os');
const { loadConfig, configFile, userDataDir, tailscaleAddress, newKey, newTopic, DEFAULTS } = require('../src/remote');

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : null; };

const dir = userDataDir();
const file = configFile(dir);
const cfg = loadConfig(dir);
if (!cfg.key || args.includes('--new-key')) cfg.key = newKey();
if (opt('push') === 'on' && !cfg.ntfyTopic) cfg.ntfyTopic = newTopic();
if (opt('push') === 'off') cfg.ntfyTopic = null;
cfg.enabled = !args.includes('--off');
if (opt('detail')) cfg.pushDetail = opt('detail') === 'on';

fs.mkdirSync(dir, { recursive: true });
const keep = Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, cfg[k]]));
fs.writeFileSync(file, JSON.stringify(keep, null, 2));

const ip = tailscaleAddress();
const host = ip || '<Tailscale address of this PC>';
const base = `http://${host}:${cfg.port}`;
const k = encodeURIComponent(cfg.key);

console.log(`\nPhone access ${cfg.enabled ? 'ON' : 'OFF'}  (${file})`);
if (!cfg.enabled) process.exit(0);
if (!ip) console.log('\n! No Tailscale address found on this machine. Start Tailscale, then run this again.');
console.log(`
Restart Vigie for the change to take effect.

On the iPhone
  1. Tailscale: install the app, sign in with the same account as this PC (${os.hostname()}), connect.
  2. Live page: open in Safari, then Share > Add to Home Screen:
       ${base}/?k=${k}
  3. Widget: install Scriptable. In Safari open
       ${base}/widget.js?k=${k}
     select all, copy, paste into a new Scriptable script named "Vigie".
     Long-press the home screen (or the lock screen) > add a Scriptable widget > Script: Vigie.
${cfg.ntfyTopic ? `  4. Notifications: install ntfy, add the subscription
       ${cfg.ntfyTopic}
     (server ntfy.sh). Pushes go out only when this PC has been idle ${cfg.pushWhenIdleSec} s,
     ${cfg.pushDetail ? 'with workflow titles and projects.' : 'as generic text, no titles or projects (--detail on to include them).'}
` : `  Push notifications are off (npm run phone -- --push on to turn them on).
`}
The first time Vigie listens on the Tailscale address, Windows may ask to allow it through
the firewall: allow it on private networks.
`);
