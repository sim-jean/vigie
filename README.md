# Vigie

A small, quiet always-on-top window that shows what your [Claude Code](https://claude.com/claude-code) sessions are doing: which ones are working, how many agents they run, which pipeline stage they are at, which ones need you, and how much of your plan the week has used.

It is made for a Claude subscription (Pro or Max): the plan bar shows how much of your 5-hour and weekly limits you have used, and whether the week's pace will hold until the reset. With an API key instead of a subscription, everything else works (workflows, agents, tokens, cost at API prices), but there is no plan bar.

It watches every session on the machine (VS Code, terminal, desktop app), whether the session runs a multi-stage pipeline of slash commands, a Workflow, or just a conversation that starts agents. Nothing is installed in Claude Code: no hooks, no settings changes. Vigie only reads the files Claude Code already writes.

<p>
  <img src="docs/window.png" width="300" alt="Vigie: two workflows and their agents, the weekly plan bar with its pace">
  <img src="docs/usage.png" width="300" alt="Vigie: the week's usage by model and by project">
</p>
<img src="docs/compact.png" width="300" alt="Vigie as a compact strip">

> Vigie is an independent project, not made or endorsed by Anthropic. It relies on the layout of Claude Code's local files and on an undocumented usage endpoint, both of which may change.

## Install and run

Requires [Node.js](https://nodejs.org) 18 or later. Works on Windows, macOS and Linux.

```
git clone https://github.com/sim-jean/vigie.git
cd vigie
npm install
npm start          # live
npm run demo       # synthetic activity, to see it without running anything
npm run peek       # print what the collector sees, in the terminal
npm run shortcut   # Windows: a Vigie shortcut on the Desktop and in the Start menu
```

## What it shows

- **Top**: one nucleus per session in the list, its running agents orbiting it as electrons. No numbers: a session at work is drawn in ink (white in dark mode, black in light) and glows; one that has just answered is in ink, still; one that waits for you is orange, the only colour; a stopped one is grey. A session that has gone quiet leaves the list and the band together. Below, the plan bar.
- **Sessions**: one row per Claude Code session, with the pipeline it runs and its stage, if any. Click a row to unfold it: the stages so far (current one marked), its agents, how long each has run. Working sessions open by default; your choice is remembered. A running agent's row fills against the usual duration of agents of its type in that session, and turns orange when it runs well past it.
- **Stage counter**: a session running a pipeline shows `stage 2/6`. The count comes from stage numbers in the command descriptions (`Stage 3`, `Stage A2b`), or from an orchestrator's `chains:` list in its frontmatter.
- **Needs you** (orange, with a notification): Claude asked a question or wants a plan approved, or a quick tool call has been held for more than 8 s, which means a permission prompt. A shell command running for more than 25 s shows "Waiting on a command" without alarm. Clicking the badge opens the waiting session (VS Code).
- **Your turn**: the session finished its work and waits for your next message.
- A session leaves the list 10 minutes after its work ended, or 30 minutes after it was stopped. A stopped session offers "Copy resume command".

### Plan bar and weekly pace

The bar shows your plan usage, as `/usage` reports it: the 5-hour session when the plan has one, else the week (or always the week, with the `plan` setting on `Weekly only`).

On the week, it also shows the pace: a hatched stretch up to where the week would end if usage went on as it has since the last reset, and a tick where an even pace would be now. To the right, that projection (`at this pace ≈ 80%`); once it passes 100%, the time the limit would be reached, in orange. The projection waits for the first 12 hours of the week, when it would swing too much. The line below gives the even pace now and the room left per day until the reset.

When a model has a weekly limit of its own, a thin dark red line under the bar shows how much of it is used (hover for the model and the figure). The `Model limits` setting hides it.

Desktop notifications warn at 80% and 95%, and when a limit resets.

The last values are kept in the settings folder (`plan.json`), so the bar shows at once after a restart and stays through a failed check; values more than 5 minutes old say how old they are. When the endpoint answers "too many requests", Vigie waits as long as it is told (else 5 minutes, doubling up to 30) before asking again.

### Usage by model and project

The bars icon (or `M`) shows the week so far, since the plan's last weekly reset, at API list prices: the total, each model's share with its tokens, how much of each model went to your own sessions and how much to the agents they started, then the projects (the top five, the rest grouped). A project is the last folder of the session's working directory.

Costs are estimated at Anthropic's API list prices (`src/prices.js`, cache reads included). On a subscription this is a yardstick, not what you pay; with an API key, it is close to what you pay.

### Usage history

Claude Code deletes its transcripts after a while (`cleanupPeriodDays`, 30 days by default), and with them the record of what you used. Vigie keeps that record: in the settings folder, `usage/` holds one CSV file per month (`2026-12.csv`), one row per day, project, model, origin (`session` or `agent`), pipeline, stage and agent type, with the number of responses, the tokens (input, output, cache writes, cache reads) and the cost at API list prices. Settings > "Open usage history" opens the folder.

- At start, Vigie reads every transcript still on disk, so the files go back as far as they do; then it follows the new ones and rewrites the files every 5 minutes and on quit.
- A day is rewritten from the transcripts only when they hold at least as much as the file; once they have been deleted, the file's rows for that day stay as they are.
- The stage of a response is the slash command (or one of your commands called through `Skill`, or a Workflow) last started in its session, until another starts or the session is quiet for 45 minutes. An agent takes the stage of its session when it started; an agent started outside any stage still gets its pipeline when its definition is filed under `agents/<pipeline>/`. An empty pipeline means a plain conversation.
- Only counts are stored, nothing of the conversations.

### Keys

| Key | Does |
|---|---|
| `M` | usage by model and project |
| `,` | settings |
| `C` | compact strip (double-click the strip to expand it) |
| `T` | keep on top or not |
| `Esc` | back to the list |
| `Ctrl+Shift+M` (`Cmd+Shift+M`) | show or hide Vigie from anywhere |

Light or dark follows the system. The window remembers its position, size and mode.

## Settings

The gear in the title bar (or `,`) opens the settings: which plan limit the bar shows (`Auto` or `Weekly only`), whether a model's own limit is shown, keep on top, start at login, and which desktop notifications to show. They are saved in `settings.json` in the app's settings folder, which the panel opens.

Any of them can also be given at launch, for that launch only: `--set key=value`, repeatable, with the keys `plan` (`auto`, `weekly`), `modelLimits`, `onTop`, `compact`, `startAtLogin`, `notifyDone`, `notifyNeeds`, `planAlerts` (`true`, `false`). For example `npm start -- --set plan=weekly`. A shortcut can carry them: `npm run shortcut -- --set plan=weekly`.

## Privacy

- Vigie reads Claude Code's local files (below) and keeps nothing of their content: it counts, times and labels.
- The plan bar calls the same endpoint as `/usage` (`api.anthropic.com/api/oauth/usage`) once a minute, with the Claude Code login already on the machine (`~/.claude/.credentials.json`, or the Keychain item `Claude Code-credentials` on macOS). The token is sent only to api.anthropic.com and is never refreshed by Vigie, since refreshing would rotate it under Claude Code; if it has expired, the last values stay until Claude Code renews it.
- Nothing else leaves the machine, unless you turn on the phone view below.

## Phone (optional)

A widget for the iPhone home or lock screen (through [Scriptable](https://scriptable.app)) and a live page, both reached over [Tailscale](https://tailscale.com): nothing goes through a third-party server.

```
npm run phone      # turns it on, prints the addresses to open on the phone; then restart Vigie
npm run phone -- --off
```

- Vigie serves a small summary on its Tailscale address only (never the LAN), port 7841, and every request must carry the key stored in `remote.json` (in the app's settings folder). `--new-key` replaces it.
- The page refreshes every 3 s. The widget refreshes when iOS lets it, every 5 to 15 minutes or more.
- Push notifications through [ntfy](https://ntfy.sh) are off by default (`--push on`). They go out only when the PC has been idle 2 minutes, as generic text unless `--detail on`.

## How it works

Everything comes from files Claude Code already writes, in the same layout on every OS (`~/.claude`, or `CLAUDE_CONFIG_DIR` if set):

| File | Gives |
|---|---|
| `sessions/<pid>.json` | open sessions, busy or idle; the PID tells a live session from a killed one |
| `projects/<project>/<session>.jsonl` | the stage: last slash command or `Skill` call, Workflow runs; token usage |
| `projects/<project>/<session>/subagents/agent-*.meta.json` | each agent: type, description, model, finished or not |
| `projects/<project>/<session>/subagents/agent-*.jsonl` | start time, tool calls, interruptions, token usage |

Transcripts are read incrementally (only the new bytes), so the cost stays flat however long a session gets. Tokens are deduplicated by message; "tokens" means input + output + cache writes, cache reads left out.

The state is rebuilt from disk every second, so nothing is lost when you stop or restart a run, or Vigie itself: a session whose process is gone shows as stopped, its unfinished agents as interrupted; when you resume it, it becomes live again.

### Code

```
src/collector.js        reads ~/.claude and builds the state (plain Node, no Electron)
src/usage.js            tokens and cost per session, day, week, model and project
src/history.js          day-by-day usage history, kept in CSV files
src/plan.js             plan usage from the /usage endpoint
src/prices.js           API list prices
src/pipelines.js        stage order from command descriptions
src/demo.js             synthetic state, same shape
src/remote.js           optional phone page and pushes
src/main.js             window, state pump, settings, notifications, snapshots
src/renderer/           the window: app.js (list, panels), field.js and themes/atom.js (the atoms)
```

`npm run snapshots` renders the window off screen to `shots/` (`--models-too`, `--prefs-too`, `--compact-too` for the other views; drop `--demo` to capture the real state).

## License

[MIT](LICENSE). Inter and Inter Tight are under the SIL Open Font License (`src/renderer/fonts/OFL.txt`).
