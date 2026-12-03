// Vigie widget for Scriptable (iOS). Home screen: small, medium, large. Lock screen:
// rectangular, circular, inline. Tapping it opens the live page.
//
// Easiest install: on the iPhone (Tailscale connected), open
//   http://<PC Tailscale address>:7841/widget.js?k=<key>
// in Safari, copy everything, paste into a new Scriptable script. BASE and KEY come prefilled.
// iOS decides when widgets refresh (every 5 to 15 minutes, roughly).
const BASE = "http://100.x.y.z:7841";
const KEY = "paste-the-key-here";

const fm = FileManager.local();
const cachePath = fm.joinPath(fm.cacheDirectory(), "vigie-state.json");

async function load() {
  try {
    const r = new Request(`${BASE}/state?k=${encodeURIComponent(KEY)}`);
    r.timeoutInterval = 6;
    const d = await r.loadJSON();
    if (!d || !d.counts) throw new Error("bad answer");
    fm.writeString(cachePath, JSON.stringify(d));
    return { d, fresh: true };
  } catch (e) {
    if (fm.fileExists(cachePath)) return { d: JSON.parse(fm.readString(cachePath)), fresh: false };
    return { d: null, fresh: false };
  }
}

const C = {
  bg: Color.dynamic(new Color("#f6f6f4"), new Color("#141415")),
  fg: Color.dynamic(new Color("#1d1d1b"), new Color("#ececea")),
  mute: Color.dynamic(new Color("#7a7a75"), new Color("#8d8d88")),
  line: Color.dynamic(new Color("#e2e2dd"), new Color("#2c2c2f")),
  "live": Color.dynamic(new Color("#2f8f5b"), new Color("#4fc184")),
  "needs-you": Color.dynamic(new Color("#d9731a"), new Color("#f0913a")),
  "your-turn": Color.dynamic(new Color("#3b6fd1"), new Color("#6f9bf0")),
  "ended": Color.dynamic(new Color("#a3a39e"), new Color("#66666a")),
  "interrupted": Color.dynamic(new Color("#a3a39e"), new Color("#66666a")),
};
const LABEL = { "needs-you": "Needs you", "live": "Running", "your-turn": "Your turn", "ended": "Done", "interrupted": "Stopped" };
const fmtUsd = v => "$" + (v >= 100 ? Math.round(v).toLocaleString("en-US") : v.toFixed(v >= 10 ? 0 : 2));
const fmtTok = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`; };

function text(stack, s, size, color, bold) {
  const t = stack.addText(s);
  t.font = bold ? Font.semiboldSystemFont(size) : Font.systemFont(size);
  t.textColor = color || C.fg;
  t.lineLimit = 1;
  return t;
}

function headline(d) {
  if (!d) return "PC unreachable";
  if (d.counts.needsYou) return `${d.counts.needsYou} need${d.counts.needsYou > 1 ? "" : "s"} you`;
  if (d.counts.live) return `${d.counts.live} running`;
  if (d.counts.yourTurn) return "Your turn";
  return "Quiet";
}

function lockScreen(w, family, d, fresh) {
  if (family === "accessoryInline") {
    w.addText(d ? `Vigie · ${headline(d)}${d.counts.agents ? " · " + d.counts.agents + " agents" : ""}` : "Vigie · offline");
    return;
  }
  if (family === "accessoryCircular") {
    w.addAccessoryWidgetBackground = true;
    const s = w.addStack(); s.layoutVertically(); s.centerAlignContent();
    const n = s.addText(d ? String(d.counts.needsYou || d.counts.live) : "-");
    n.font = Font.boldSystemFont(22); n.centerAlignText();
    const l = s.addText(d && d.counts.needsYou ? "need" : "live");
    l.font = Font.systemFont(10); l.centerAlignText();
    return;
  }
  // accessoryRectangular
  const t = w.addText(`Vigie · ${headline(d)}`); t.font = Font.semiboldSystemFont(13);
  if (!d) return;
  for (const f of d.workflows.filter(f => f.state !== "ended").slice(0, 2)) {
    const l = w.addText(`${f.state === "needs-you" ? "! " : ""}${f.title}${f.progress ? " " + f.progress : ""}`);
    l.font = Font.systemFont(12); l.lineLimit = 1;
  }
  if (!fresh) { const l = w.addText(`offline, ${ago(d.at)}`); l.font = Font.systemFont(10); }
  else if (d.usd && d.usd.week) { const l = w.addText(`${fmtUsd(d.usd.week)} this week`); l.font = Font.systemFont(10); }
}

function row(w, f, compact) {
  const r = w.addStack();
  r.centerAlignContent();
  r.spacing = 6;
  const dot = r.addText("●");
  dot.font = Font.systemFont(9);
  dot.textColor = C[f.state] || C.ended;
  const col = r.addStack(); col.layoutVertically();
  text(col, f.title, compact ? 12 : 13, C.fg, true);
  if (!compact) {
    const bits = [];
    bits.push(f.need === "question" ? "Needs your answer" : f.need ? "Needs permission" : LABEL[f.state] || f.state);
    if (f.stage) bits.push(f.stage);
    if (f.progress) bits.push("stage " + f.progress);
    if (f.agents.running) bits.push(`${f.agents.running} agent${f.agents.running > 1 ? "s" : ""}`);
    text(col, bits.join(" · "), 11, C.mute);
  }
}

function home(w, family, d, fresh) {
  w.backgroundColor = C.bg;
  w.setPadding(14, 14, 14, 14);
  const head = w.addStack(); head.centerAlignContent();
  text(head, "VIGIE", 10, C.mute, true);
  head.addSpacer();
  text(head, d ? (fresh ? "" : ago(d.at)) : "", 10, C.mute);
  w.addSpacer(4);

  const big = text(w, headline(d), family === "small" ? 18 : 20, d && d.counts.needsYou ? C["needs-you"] : C.fg, true);
  big.minimumScaleFactor = 0.7;
  if (!d) { w.addSpacer(); text(w, "Tailscale on? Vigie running?", 11, C.mute); return; }

  const stats = [];
  if (d.counts.agents) stats.push(`${d.counts.agents} agent${d.counts.agents > 1 ? "s" : ""}`);
  if (d.plan && d.plan.session) stats.push(`session ${Math.round(d.plan.session.pct)}%`);
  else if (d.tokensToday) stats.push(`${fmtTok(d.tokensToday)} tok`);
  if (d.usd && d.usd.week) stats.push(`${fmtUsd(d.usd.week)}/wk`);
  if (stats.length) text(w, stats.join(" · "), 11, C.mute);

  if (d.plan && d.plan.session && family !== "small") {
    w.addSpacer(6);
    // Scriptable has no relative widths: the bar is drawn as an image (dynamic colours do not
    // resolve inside a DrawContext, so it uses fixed mid-greys that read in both themes).
    const width = 290;
    const ctx = new DrawContext(); ctx.size = new Size(width, 4); ctx.opaque = false; ctx.respectScreenScale = true;
    ctx.setFillColor(new Color("#8d8d88", 0.3)); ctx.fillRect(new Rect(0, 0, width, 4));
    ctx.setFillColor(new Color(d.plan.session.pct >= 80 ? "#e0802a" : "#8d8d88")); ctx.fillRect(new Rect(0, 0, Math.max(2, width * Math.min(1, d.plan.session.pct / 100)), 4));
    w.addImage(ctx.getImage()).imageSize = new Size(width, 4);
  }

  w.addSpacer(8);
  const max = family === "small" ? 2 : family === "medium" ? 2 : 6;
  const list = d.workflows.slice(0, max);
  if (!list.length) text(w, "Nothing running", 12, C.mute);
  for (const f of list) { row(w, f, family === "small"); w.addSpacer(4); }
  w.addSpacer();
}

const { d, fresh } = await load();
const family = config.widgetFamily || "medium";
const w = new ListWidget();
w.url = `${BASE}/?k=${encodeURIComponent(KEY)}`;
w.refreshAfterDate = new Date(Date.now() + (d && d.counts.live ? 5 : 15) * 60e3);
if (family.startsWith("accessory")) lockScreen(w, family, d, fresh); else home(w, family, d, fresh);

if (config.runsInWidget) Script.setWidget(w);
else if (d) Safari.open(w.url);   // run from the app: open the live page
else await w.presentMedium();
Script.complete();
