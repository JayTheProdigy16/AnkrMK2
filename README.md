# AnkrMK2

Local-first, multi-pane workspace for AI agents, with an Agentic Mode that can take over the desktop.

![Ankr running a job on local engines](docs/media/demo.gif)

**Contents:** [What is Ankr?](#what-is-ankr) · [Quick start](#quick-start) · [Prerequisites](#prerequisites) ·
[New here? Start here](#new-here-start-here) · [How Ankr compares](#how-ankr-compares) · [Install, develop, and build](#install-develop-and-build) · [Tests](#tests) · [Repository layout](#repository-layout) ·
[Architecture](#architecture) · [Sessions and history](#sessions-and-history) ·
[Two modes: Agentic first, Desktop as fallback](#two-modes-agentic-first-desktop-as-fallback) · [Voice](#voice-dictation-and-spoken-replies) ·
[Agents and tools](#agents-and-tools) · [Your data](#your-data-one-folder) · [Engines](#engines) ·
[Running a node on another machine](#running-a-node-on-another-machine) · [Node config reference](#node-config-reference) ·
[Keys](#keys) · [Tests in detail](#tests-in-detail) · [Troubleshooting](#troubleshooting) ·
[Contributing](#contributing) · [License](#license)

## What is Ankr?

Ankr is a workspace where AI agents do real work on your own machines, with your own models. You run
the models: llama.cpp, Strata, NInfer, Basalt or any OpenAI-compatible server. Ankr gives them a
place to work: chats in panes, subagents that split a job up, real tools (files, shell, web, SSH),
and memory that carries over. There is no cloud service and no account. The node runs on your
computer, keeps your data in one folder, and talks only to the engines and machines you point it at.

**Who it's for:** people who run their own models, a homelab or a GPU box. They want an agent that
does the work (fixes the code, checks the servers, researches and writes the report) rather than one
that only chats, and they want to watch and steer what it does.

**How it fits together:**

```
 browser or desktop app ──one WebSocket per node──▶ ankrd, the node (one per machine with compute)
                                                     ├─ runs the agents and their tools
                                                     ├─ schedules every model request ──HTTP──▶ engines
                                                     └─ keeps ~/ankr: config, chats, memory, workspaces
```

- **The UI** is React, in a browser or the desktop app. It shows the workspace and can run anywhere,
  including a laptop.
- **The node** (`ankrd`) runs the agents next to the compute. It schedules model requests across the
  engines by priority and stores everything. Its one WebSocket carries live stats and every chat's
  stream.
- **Engines** are your inference servers. The node finds them on its machine, or you list them in
  `node.json`.

**What it can do:**

| | |
|---|---|
| The desktop | Agentic Mode takes over the screen — the primary way Ankr is meant to be used. On KDE Plasma (Wayland) the `desktop` tool lets agents see and drive your real windows, keys first. Linux only; Windows and macOS are not supported yet. |
| Real tools | Workspace files, Bash in a Bubblewrap sandbox, web search and fetch, code search, git, long-running processes, and SSH to the machines you list. |
| Multi-pane work | Desktop Mode (fallback): chats and workers side by side. The lead hands parts of a job to subagents, each in its own pane, and a reviewer checks each result before it counts (QC). |
| Voice | Dictation into the composer through a local Whisper server, and replies read aloud. |
| Scheduled work | Cron jobs, a heartbeat checklist, and a trigger API for cron, CI and alerts. Results reach your phone. |
| Speaking first | Ankr starts conversations itself: reminders and follow-ups land in the chat that asked, check-ins bring up what is worth raising, and one inbox keeps every notice in sync across windows. |
| Memory | Long-term memory files, a wiki and skills, kept in a git repo. Dream folds recent chats into it. |
| Coding workers | Claude Code and Codex as subagents, only when you ask for them by name. |
| Many nodes | One UI over several machines. Each node runs its own agents next to its own GPUs. |

**First run:** no engine is needed to start. `npm run dev` opens the UI. A message sent while no engine
is up waits in a queue ("no engine running") and starts as soon as one appears. Start any
OpenAI-compatible server on a usual port (8080, 8000, 11434, …) and the node finds it within 15 seconds.

## Quick start

The public release lives on GitHub. The maintained, self-hosted source of truth is the
private Gitea repo at `https://gitea.prodigy16.com/JayTheProdigy16/AnkrMK2.git` (mesh/VPN only);
GitHub is synced from it.

```sh
git clone https://github.com/JayTheProdigy16/AnkrMK2.git
cd AnkrMK2
npm install
npm run dev     # UI on http://127.0.0.1:5173 + a local node (ankrd) on 127.0.0.1:7420
```

### Why "MK2"

AnkrMK2 ("Mark 2") is the second generation of Ankr. The node, agents, tools and data folder are
Ankr's. The program is still `ankr`/`ankrd`, and it keeps your data in the same `~/ankr` folder.
What's new is the computer around the chat:

- **Agentic Mode.** A full-screen view where the conversation has the screen and the agent's work
  plays out on a stage beside it (the layout is inspired by Veda). On KDE Plasma it is the desktop's
  own mode: Super+A from any app.
- **A `desktop` tool.** Agents see and drive your real windows through Cua Driver. They use keyboard
  shortcuts before clicks and keep stable window ids. They can zoom in on small targets, and each
  action reports what it changed. Sites that turn automated fetches away are opened in your browser
  instead.

See [Two modes: Agentic first, Desktop as fallback](#two-modes-agentic-first-desktop-as-fallback) for the details.

## New here? Start here

If you have never run a local AI agent before, here is the whole idea in one paragraph: Ankr is a
workspace where an AI agent does real work on your own computer — writing and fixing code, checking
your servers, researching and writing reports — using a model *you* run, not a cloud account. You
talk to it in a chat; it uses tools (files, shell, web, SSH, your real windows) and hands parts of
a job to subagents that work in parallel. Everything — chats, memory, config — stays in one folder,
`~/ankr`, on your machine.

To get oriented fast:

1. **Install and run it** (Quick start above). You do not need a model to start: messages queue
   until an engine appears, and the node finds local engines on its own within seconds.
2. **Point an agent at this README.** Ask Ankr (or Claude Code / Codex in the repo) to read this
   file and the [Node config reference](#node-config-reference) below, then have it check your
   `~/ankr/node.json` and tell you what is missing. The docs are written so an agent can configure
   Ankr from them alone.
3. **Add an engine** if you have one: llama.cpp, Strata, NInfer, Basalt, or any OpenAI-compatible
   server on a usual port. The node discovers it automatically; list it in `node.json` only if you
   want to set an API key, roles, or concurrency.
4. **Try one real job** — "check the disk on my server and tell me what is using space" — and watch
   it split the work into subagents. That is the shape of everything else.

New terms you will see: **node** (`ankrd`, one per machine), **engine** (your inference server),
**orchestrator** (the lead agent in a chat), **subagent** (a worker it spawns), **QC** (a reviewer
that checks a subagent's result before it counts), **workspace** (a folder a chat works in).

## How Ankr compares

Most agent harnesses — Cursor, Cline, Aider, Continue, OpenClaw, Hermes, and the coding-agent
CLIs (Claude Code, Codex) — are mostly single-agent tools built around one model, usually a cloud one,
inside an editor or a terminal. Ankr is built differently on purpose:

- **Your models, your machines.** Ankr runs entirely against local engines (llama.cpp, Strata,
  NInfer, Basalt, any OpenAI-compatible server) and routes every request by priority across them.
  No account, no cloud, no per-token bill — and it works offline.
- **A team, not a single agent.** The orchestrator splits jobs into parallel subagents, each with
  its own conversation, and a reviewer (QC) checks each subagent's result before the lead relies on it. Editor harnesses
  hand you one agent and hope.
- **It takes over the desktop.** Agentic Mode (KDE Plasma 6 / Wayland) puts the conversation on
  screen and lets the agent see and drive your real windows — browser, terminal, apps — keys first.
  Coding tools edit files; Ankr uses the computer.
- **It works while you are away.** Scheduled jobs, a heartbeat checklist, and a trigger API run
  agents on a schedule or from cron/CI/alerts, and Ankr reaches out when something is worth saying.
  Most harnesses only exist while you are typing.
- **Memory that carries over.** Chats, a wiki, skills, and decisions persist in `~/ankr` and are
  reloaded into context — the agent remembers your machines, preferences, and past work instead of
  starting from zero every session.
- **Multi-machine by design.** One node per machine, one WebSocket per node, SSH to the hosts you
  list. It is a homelab tool as much as a coding tool.

## Prerequisites

- **Node.js >= 24** (`engines` in `package.json`). The bundled node daemon
  (`dist-node/ankrd.mjs`) targets Node 20+ on its own; developing the UI/server
  needs the >= 24 toolchain.
- npm (ships with Node). No other runtime is required to install or run.
- Optional, only for the features that use them: an inference engine
  (llama.cpp, Strata, NInfer, Basalt, or any OpenAI-compatible server) reachable from
  the node; Bubblewrap (`bwrap`) for sandboxed `run_command`; ripgrep for
  `search_code`/`find_symbol`; `nvidia-smi` for NVIDIA GPU reporting; and
  Claude Code / Codex binaries for the external coding workers; a whisper.cpp
  server (`whisper-server`) for dictation. Ankr runs and queues messages with no
  engine up — it does not ship a mock backend.
- Only for Agentic Mode on the desktop itself: KDE Plasma 6 on Wayland,
  [Cua Driver](https://github.com/trycua/cua), and Nix to build Cua's KWin helper
  (`desktop/kwin-helper/install.sh`). The desktop app's launcher (`desktop/ankr`) uses
  Electron from nixpkgs, or any `electron` on PATH. Everything else runs on any Linux. Windows and macOS are not supported yet (see Platform support).

**Platform support.** Ankr is developed and tested on Linux. The node, the web UI and the agents run on any
Linux; the workspace sandbox needs Bubblewrap, which is Linux-only. The deep desktop integration (Agentic Mode
as the computer's own mode, Super+A from any app, push-to-talk, and the `desktop` tool that sees and drives your
real windows) is built for **KDE Plasma 6 on Wayland**, through Cua Driver and Cua's KWin helper. Other Linux
desktops (GNOME, other Wayland compositors, X11) get Agentic Mode inside the Ankr window, but not the
desktop-wide features; driving real windows there is untested. **Windows and macOS are not supported yet.**
Whether and how they will be is still open, so treat any attempt there as experimental. Cua Driver supports
them upstream, but Ankr's launcher, sandbox and desktop glue do not.

Environment variables are all optional; [`.env.example`](.env.example) lists each one with its
default. Most settings live in `node.json` instead (see [Node config reference](#node-config-reference)).

## Install, develop, and build

```sh
npm install     # install dependencies from package-lock.json
npm run dev     # UI (Vite, http://127.0.0.1:5173) + local node (ankrd, 127.0.0.1:7420),
                # rebuilt/restarted automatically when server/ changes
npm run ui      # UI only (vite), without the local node
npm run node    # build dist-node/ankrd.mjs and run it standalone
npm run build   # typecheck (client + server), then build UI and dist-node/ankrd.mjs
npm run preview # serve the production UI build (vite preview)
npm run desktop # build UI + node, then launch the desktop app (desktop/ankr)
npm run typecheck
```

On first start the node creates `~/ankr/node.json` (or `$ANKR_HOME/node.json`)
with defaults and stores all user data under `~/ankr` — see
[Your data: one folder](#your-data-one-folder). To run a node on another
machine, see [Running a node on another machine](#running-a-node-on-another-machine).

## Tests

```sh
npm test                        # node tests/run.mjs — every suite in tests/
node tests/run.mjs routing schedule   # only the named suites
```

The suites use fake inference engines, fake `claude`/`codex` binaries and
temporary folders; they never touch your node or `~/ankr`. See also the
[Isolated live benchmarks](#isolated-live-benchmarks) section below.

## Repository layout

| Path | What |
|---|---|
| `src/` | React UI (Vite): panes, chat, sidebar, resources, memory, artifacts. |
| `server/` | The `ankrd` node daemon, bundled into the single-file `dist-node/ankrd.mjs`. |
| `scripts/` | `dev.mjs` (UI + node), `eval.mjs`, `benchmark.mjs`, `performance-report.mjs`, `trigger.sh`, `websearch-smoke.mjs`. |
| `tests/` | Node test suites run by `tests/run.mjs`, with fake engines/binaries and fixtures. |
| `evals/` | Prompt-eval and benchmark results (git-ignored, generated). |
| `notes/` | Design/research notes, e.g. the nanobot harness study. |
| `desktop/` | Electron desktop shell (`main.cjs`, `ankr` launcher). |

## Architecture

- **UI** (`src/`): a React app that can run anywhere, including a laptop.
- **Node** (`server/` bundled into `dist-node/ankrd.mjs`): one per machine that has compute. It:
  - lists the CPU, RAM and GPUs (NVIDIA through `nvidia-smi`, AMD through sysfs), including which processes hold GPU memory;
  - finds and polls inference engines: **llama.cpp**, **Strata**, **NInfer** and **Basalt** (plus any OpenAI-compatible server);
  - schedules every model request. Priority order is interactive, then subagent, then background. A request only runs when an engine slot is free. Background work waits while RAM is low, the CPU is pinned, or a GPU is busy with something other than Ankr (a game, a render).
- The UI holds one WebSocket per node. The connection carries live stats and all chat streams together, so many panes can stream at once without hitting the browser's limit of 6 connections per host.

## Sessions and history

Ankr stores desktop state and model history separately.

- **UI state** lives in IndexedDB. Layout, pane metadata and message pages are written separately. Older saves migrate on load. The node still accepts full desktop snapshots and rejects stale updates. After a reload each pane requests events from its last saved position, including workers whose panes are closed.
- **Model-side history** lives on the node, in `~/ankr/threads/<chat id>.json` (next to `workspaceRoot`). It's saved after every agent step, with compaction summaries kept, so a chat continues where it left off after `ankrd` restarts. If a run is stopped or fails during tool calls, the history is repaired (every tool call gets a result) before it's used again.
- **Closing a chat** stops its run and moves the chat to **History** in the sidebar (also in the `Ctrl+K` palette), where you can reopen it. Empty chats just close. **Deleting** from History (the ✕ on hover) also deletes the chat's history and task list on the node.
- **Workspaces** can be renamed by double-clicking them. Each one keeps the folder it got when it was created, so renaming a workspace doesn't move its agents' files. Closing a workspace moves its chats to History.
- Double-click a chat's title to rename it. A new chat takes its title from the first sentence of its first message.

If no engine is up, a message is still sent: the node queues it ("no engine running") and starts it when an engine comes up. There is no mock backend.

## Two modes: Agentic first, Desktop as fallback

**Agentic Mode is how Ankr is meant to be used, and where development goes first.** The conversation has the
screen, and the agent's work is shown beside it as it happens. **Desktop Mode** (classic panes you arrange yourself)
stays as a fallback for when you want direct, manual control over several chats and workers at once. It works and
is kept working, but new features land in Agentic Mode first. Switch with **Super+A** or **Alt+A**, with **Agentic** in the top bar or **Desktop** at the top right, or from the `Ctrl+K` palette. A mode is only a view: runs, workers and the pane layout carry on unchanged, and the mode you used last comes back after a reload. The layout is inspired by [Veda](https://github.com/vahmoh/Veda)'s Agentic Mode. The code is Ankr's own; nothing is copied from Veda.

Agentic Mode moves between three layouts:

- **Quiet**: nothing said yet. The ring, a greeting, the field and a few starters.
- **Talking**: the conversation in the middle of the screen.
- **Working**: the conversation at the left and the **stage** at the right.

| Part | What it is |
|---|---|
| The ring | The agent. It breathes while ready, a light runs round it while it thinks or works, it glows while it answers, and it turns amber while it waits for you. The line under its name says which. |
| The thread | What you wrote, each tool call as a **step** ("Files · Write notes/plan.md", "Web · Search “…”", "Workers · Compare crates") with a spinner, tick or cross, and the answers. Click a step to see its output. **watch** opens a worker, and **open** opens a file it wrote. |
| The field | Type anywhere on the screen and it goes here. Enter sends. While the agent works, Enter steers it and **Esc** stops it. Slash commands work as in a chat pane. A question from `ask_user` waits at the end of the thread, where you answer it. |
| The stage | Up to five live previews of what the conversation works on: its workers (current step, recent steps, output), the files it wrote, the commands still running and its reports. Live work comes first and each one is ticked when done. Click one to bring it **in front** as a real pane you can use. **Back** or **Esc** sends it back. |
| The shelf | Everything open in the workspace. A conversation pill switches the thread to that chat. Any other pill brings that pane in front. |
| The status | Date and time, how many agents are working, the node's engines (opens Resources), the palette, and **Desktop**. |

The conversation is the chat you choose on the shelf. Otherwise it is the focused chat, or the newest one. **New** starts a fresh one with your next message. Files, Memory and Resources opened in Agentic Mode come in front on the stage.

### On the desktop itself (KDE Plasma, Wayland)

In the desktop app (`desktop/ankr`), Agentic Mode is the computer's own mode. Desktop Mode is your Plasma desktop as you left it. Agentic Mode covers the screen over a blurred picture of it, and leaving gives Ankr's window back as it was.

- **Super+A from any application** switches modes. The app registers it through the desktop portal's GlobalShortcuts, and Plasma asks once to confirm. `desktop/ankr --toggle` (or `--agentic`, `--desktop`) does the same from a script or another key binding. If Super+A is taken (Plasma binds Meta+A to *Walk through activities*), free it first: `busctl --user call org.kde.kglobalaccel /kglobalaccel org.kde.KGlobalAccel setForeignShortcutKeys 'asa(ai)' 4 plasmashell 'next activity' '' '' 0`.
- **Your real windows** are on the shelf, through [Cua Driver](https://github.com/trycua/cua) on the node that owns the display. Click one and it is moved onto the stage and raised there, inside Ankr (**Use it**, or a click on its frame, brings it up again; **Back** sends it to the shelf). The frame behind it shows its live picture, so the window stays in view when you click back into the conversation. On Plasma, Ankr moves windows with a short KWin script, because Wayland lets no client move another one's window (set `ANKR_KWIN_SCRIPTS=0` to turn that off). A window that cannot be moved stays where it is and is not raised, since at its own size it would cover Ankr; the stage shows its live picture instead. Leaving Agentic Mode gives every window its own size and place again, maximized if it was. The windows used last wait on the stage as live pictures, and they always keep a place there. Turn it on in `node.json`:

  ```json
  { "desktop": { "driver": "/path/to/cua-driver" } }
  ```

  Then run `cua-driver kwin-capture on` once, for exact window pictures and activation on KWin. For the agent to click and type in windows on Plasma, also run `desktop/kwin-helper/install.sh`. It builds Cua's KWin helper (its input gate lets the driver's input reach only the window it names) against your KWin with Nix, installs it in your user profile together with `gdbus` (glib) if that is missing (the driver finds the helper with it), and loads it. Run it again after a KWin upgrade; `--uninstall` removes the helper.

  The agents' `desktop` tool is offered whenever a desktop is configured, and works across the desktop, not just the browser. `look` gives the model a window's screenshot (engines that take images, e.g. a model listing `image` in its input modalities) and its controls with element tokens; `act` sends one click, type, key, hotkey, scroll or drag and returns the window as it is afterwards, with a red ring where a pixel click landed. A dialog or menu that opens is shown as its own window. A browser's address bar clicked by element token is focused with ctrl+l instead: its only accessible action presses Enter in it. Input the driver cannot send in the background is sent in the foreground (the window is activated first); text the keyboard layout has no key for is pasted through the clipboard, which is put back. `open` starts an app or a URL, and `screen` shows the whole display. While you watch in Agentic Mode, every window the agent looks at, acts on or opens is put on the stage first, so it works inside Ankr instead of over it. It is not raised while you are typing, and a window you sent back stays on the shelf for the rest of that turn. `show` lets the agent decide where you watch: `where: "desktop"` takes you out of Ankr's fullscreen to the real desktop with its window in front (for a login, a captcha or a payment that is yours to do, or work across several windows), and `where: "stage"` brings you back. It never pulls you back into Ankr after you chose Desktop Mode yourself. Screenshots are 960 px unless `desktop.view.px` says otherwise. Only the newest views keep their screenshots and control lists on the wire (2 to 7); older ones become a line of text in batches, never one per step, so each request extends the previous one and the engine's prompt cache holds. Steps right after a desktop call use `reasoning_effort` low where the engine lists it (`performance.desktopEffort`); on engines that take `reasoning_effort` but no thinking budget, steps Ankr would give a thinking budget get the nearest effort instead. Input the driver refused in the background once for an app goes to the foreground directly after that. Window ids stay with their windows: KWin renumbers its list when a window comes or goes, so Ankr follows each window from list to list and translates its own id to the driver's on every call (an id whose window closed is refused, never passed to another window). When the driver walks a whole app (two browser windows it cannot tell apart), only the frame of the window asked for is shown; an empty tree is read once more. The prompt puts keys before clicks (with a table of common shortcuts); `zoom` shows part of a screenshot at the screen's own resolution (regions under 240 px are widened, as smaller would not magnify more), and act with `zoomed` clicks in it; each act says what changed (title, tabs), or that nothing did, and after two pixel clicks with no effect the model is told to stop guessing; a third click at the same spot is refused (scrolls and zooms in between do not reset the count). A `look` with a query in a tree walk cut short (heavy web pages) searches again with time to walk the whole tree. The same zoom, search or act a third time on a window that has not changed since is refused as going in a circle; a plain `look` always runs. A window that is not on screen is brought up before it is acted on. A fetch a site turns away (403, bot walls, captchas) gets a note to open it in the browser on the desktop instead of asking the user, and one agent works the desktop at a time. One action runs per reply, and the tool says when input is unavailable. The node uses the driver's native Wayland backend under Wayland. Only UIs on the same machine see the desktop, unless `desktop.remote` is `true`. You may also want `cua-driver telemetry disable`.

## Voice: dictation and spoken replies

**Getting voice working** (five minutes):

1. Install `whisper-server` (whisper.cpp) and download a model, e.g. `ggml-base.en.bin` (CPU) or
   `ggml-large-v3-turbo.bin` (GPU — much faster).
2. Start it: `whisper-server -m ggml-base.en.bin --port 8178` (the default Ankr looks for).
   On another machine of yours, point `voice.whisperUrl` in `node.json` (or `WHISPER_URL`) at it.
3. In Ankr, click the mic in a chat composer and talk. The live preview appears above the composer;
   the finished words land in the composer for you to edit — nothing is sent by itself.
4. Optional: set `voice.language` (e.g. `"en"`, or `"auto"` to detect it per clip). Unset, the
   server's own `-l` applies (whisper-server's default is English). Set `voice.prompt` to the names
   and terms you dictate (your machines, projects, tools): Whisper spells them as written there.
   Push-to-talk is **Ctrl+Shift+Space** in a focused chat, plus a global Copilot-key shortcut on
   KDE Plasma only.

Details:

- **Dictation.** Click the mic in a chat's composer and talk, then click again to stop. Or hold
  **Ctrl+Shift+Space** in the focused chat to talk while it is held. (KDE Plasma only: there is also a
  global push-to-talk shortcut — the Copilot key, or "Ankr: Push to talk (hold)" in System Settings → Shortcuts.) What you say shows above the
  composer as it is understood. The finished words go into the composer for you to edit and send;
  nothing is sent by itself. The ring around the mic shows the input level.
- **Where the speech goes.** Dictation uses the node's Whisper: a whisper.cpp server, by default
  on the node's machine (`whisper-server -m ggml-base.en.bin --port 8178`). It can be on any
  machine of yours the node reaches, such as a GPU box: set `voice.whisperUrl` in `node.json` (or
  `WHISPER_URL`) to its address. A GPU build with `ggml-large-v3-turbo.bin` answers a sentence
  in a fraction of a second; base.en on a laptop CPU takes seconds. Set `voice.language` (e.g.
  `"en"`): detecting the language on short clips is slower and sometimes picks the wrong one. The
  audio goes from the browser to the node and from the node to Whisper, nowhere else. Each request
  has 30 seconds.
- **How it listens.** Speech is told from silence against a noise floor learned from the last
  second (relative to it, so a quiet microphone still registers; the browser's gain control evens
  out the level). The 600 ms before speech is kept, so the first syllable is not cut. A pause of
  440 ms sends the clip at once (shorter gaps inside a phrase do not split it), and clips of one
  sentence are joined. The node trims the clip's leading and trailing silence before Whisper hears
  it (fewer words invented in the quiet) and sends `voice.prompt` with it (default: Ankr's own
  terms; `""` for none). Clips whose text is kept are decoded with beam search (`voice.beamSize`,
  default 5; 1 is greedy); live previews stay greedy to keep pace. Whisper also
  starts early: on a short pause, and every 300 ms of speech for the live preview. So the text is
  there soon after you stop. The node sends Whisper one clip at a time: a preview or early start
  the window no longer wants is dropped before it reaches Whisper, and a finished clip goes ahead
  of previews, so its text never waits behind them.
- **Replies out loud.** In **Resources** → **Voice**, *Read replies aloud* speaks each chat's final
  answer with this machine's speech voices. Pick the voice there; the setting is this window's own.
- **Agent tools.** `speak` says something, or plays a WAV from the workspace, through the open Ankr
  windows; agents use it when you ask to hear something. `transcribe` turns an audio file in the
  workspace into text, and is offered while Whisper answers (checked every 5 minutes, and every 20
  seconds while it does not answer, so a Whisper that starts after the node is found soon).
- The audio path is ported from autobot's local Whisper path (MIT, Saad Kamal and Opensky contributors):
  its audio worklet (20 ms PCM16 blocks), voice detection with early transcription, utterance
  queue and reply speaker.

## Agents and tools

Agents run **on the node**, not in the browser. When you send a message, the node starts an agent run. The run keeps going if the tab closes or the laptop sleeps, and the UI catches up when it reconnects. Each model turn goes through the scheduler and frees its engine slot before tools run.

| Tool | What it does |
|---|---|
| `web_search` | Built-in metasearch, no SearXNG or API key needed: DuckDuckGo, Bing, Brave and Mojeek are queried in parallel from their public pages, and the results are deduped (redirect links unwrapped) and ranked by how many engines agree and how high they place them. Each engine's requests are spaced out node-wide, and identical queries are shared and cached for 10 minutes, so parallel subagents don't get the node blocked. An engine that answers with a CAPTCHA, a consent page or HTTP 429/403 rests for 5 minutes (doubling up to an hour) and is retried after; one that keeps timing out rests briefly. A search succeeds while any engine answers, and the result ends with which engines answered and why the others didn't. A configured SearXNG is merged in as one more source. |
| `fetch_url` | Fetches a page and returns its readable text in pages of about 12k characters (`offset` gets the next page). Documents are cached for 60 s, then revalidated with ETag/Last-Modified. Public internet only: it refuses localhost, LAN, Tailscale and link-local addresses, including through redirects. |
| `list_files`, `read_file`, `write_file` | Work in the workspace folder `~/ankr/workspaces/<workspace>/`. Paths can't leave it, symlinks included. |
| `run_command` | Runs Bash in the workspace. With Bubblewrap available and workspace sandboxing enabled, the rest of the home folder is hidden and networking defaults to off. Ordinary commands can fall back to the host if Bubblewrap is unavailable. Offline runs require the sandbox. |
| `search_code`, `find_symbol` | Search for literal text or declarations with ripgrep. |
| `edit_file`, `apply_patch` | Apply unique exact replacements. Patches check every match before writing and reject stale edits. |
| `git_status`, `git_diff` | Inspect repository changes. Sandboxed inspection in an isolated worker requires a standard base checkout and Bubblewrap with `--ro-bind-fd`. |
| `start_process`, `read_process`, `send_input`, `stop_process` | Manage a long-running command within one run. Output is bounded and processes close when the run ends. |
| `run_tests`, `validate_file` | Run a test command, check file contents, or validate JSON, JSONL, JavaScript and TypeScript syntax. |
| `ssh_command` | Runs a command on one of the machines listed under `ssh.hosts` in `node.json` (see **SSH**). It's only offered when hosts are configured. It runs as you, with your keys, outside the sandbox. |
| `ask_user` | Asks you a question and waits for the answer (see **Questions**). Orchestrator and subagents. |
| `spawn_subagent` | *Orchestrator only.* Starts a subagent with the tools above. Several calls in one turn run in parallel, and each gets its own pane. A reviewer checks the result first (see Quality control). `task_id` links it to a task-list item. |
| `set_tasks`, `update_task` | *Orchestrator only.* The conversation's task list, shown under **Activity**. |
| `publish_report` | *Orchestrator only.* Opens the report in a report pane and saves it to `reports/` in the workspace. |

**Pane placement.** Ankr arranges chats and workers in rows or columns to fit the window. It gives the lead extra room when possible and groups overflow panes into tabs. Drag a divider to keep a particular arrangement. Use the layout button beside **New chat** or `Alt+T` to switch the whole workspace between tabs and splits. An explicit split returns to split mode. Maximizing a chat keeps it in focus as new workers open.

**Canceling workers.** Once the node confirms cancellation, the worker pane closes and the remaining panes reclaim the space. If you were typing in that pane, focus returns to its parent. Use **Activity → Open worker** to review the stopped conversation. Failed workers stay open for inspection.

**Navigation.** Drag the sidebar edge to resize it or double-click to reset its width. Expand a section to see workspaces, agents, scheduled jobs or history. Artifacts, Memory and Resources are at the bottom. In the composer, type `/` to see commands. Click a suggestion or select it with the arrow keys and Tab. Use Escape to dismiss suggestions.

Within one turn, reads, searches and subagents run in parallel. Writes, commands and task-list edits run one at a time, in the order the model called them, so two writes to the same file can't race. When the exact same call (tool and arguments) fails three times, the agent is told once to change its approach or report the blocker.

**Long sessions.** A run gets up to 200 model turns. On the last one the model gets no tools, so it has to answer with what it has. Long conversations are **compacted** (`server/compaction.ts`, ported from Athena):

- When the history nears the engine's context window (within `min(32k, window/4)` tokens), the node summarizes the older part with thinking off and keeps the last ~20k tokens word for word.
- Cuts never fall between a tool call and its result.
- The summary lists the files read and written, carried over from earlier summaries, and restates the current task list.
- If the engine still refuses a prompt as too long, the node compacts harder and retries once.
- A "Context compacted" line marks it in the pane.
- Token estimates are calibrated from the `prompt_tokens` that engines report.

**Auto-follow.** Each new subagent pane follows its latest output, even if you’ve scrolled up in the parent chat. Live reasoning and expanded command output follow independently. Scroll up to pause a section and back to the bottom to resume. In the chat, **↓ latest** also resumes following.

**Task list.** For multi-step work the orchestrator keeps an explicit plan with `set_tasks` and `update_task`. Subagents linked with `task_id` move their item to in progress, then to done or blocked based on the QC verdict. The list is saved to `<workspace>/.ankr/tasks/<conversation>.json`. If the node restarts and loses the conversation history, the open tasks are given back to the agent with your next message. Expand **Activity** for the task list, dependencies and worker controls. It collapses automatically when a tall pane becomes short.

**Quality control.** When a subagent finishes, a reviewer agent checks its answer against the task. The reviewer can list and read files, run commands and fetch URLs, so it can run the code or check a source. The review shows in the subagent's pane. On `REVISE`, the subagent gets one revision round (6 more turns) in its own context, then a second review. The orchestrator receives the answer with a QC line: accepted, problems remaining, or unchecked if the review itself failed. `review_criteria` passes acceptance checks (exact expected values, hidden test cases) that only the reviewer sees, so the check is independent of what the subagent was told. A review without an explicit verdict counts as unchecked, never as accepted. Pass `review: false` for trivial lookups.

**Output limit.** Each model turn may produce up to 16k tokens, and thinking counts toward that. If a turn hits the limit before replying, the agent is told to stop deliberating and act. If its reply was cut off, it is asked to continue. A note in the pane marks either case. After two such retries, the run ends with an error rather than an empty answer.

**Steering.** While an agent is working, Enter sends your message to it instead of waiting. Calls it hasn't started yet are skipped, running ones (including subagents) finish, and then it reads your message. A message that arrives as it gives its final answer gets a follow-up turn. If the run has already ended, the message starts a new run as usual. Steering works in subagent panes too. Stop stays available while you type and stopping a run also stops its subagents.

Native workers default to 12 steps. The last step is reserved for reporting. Deadlines can change the allocation, and a reviewer can request a revision. A partial result stays visible even when the worker found useful evidence.

### Execution settings

The default delegation policy is `adaptive`: the lead handles focused work (one deliverable, one fix) directly and delegates large independent tasks. With `strict`, command and write tools are reserved for workers, except that the lead gets them to write a required file that is still missing when its workers are done or the deadline is near. With `prefer`, the lead can run them but is told to delegate. Merge the settings you want into `node.json` and restart the node. This example enables optional features.

```json
{
  "delegation": "adaptive",
  "performance": {
    "maxWorkers": 4,
    "adaptiveReasoning": true,
    "deferredTools": true,
    "teams": true,
    "teamPresets": { "reviewPair": { "inspect": "explorer", "verify": "reviewer" } },
    "profiles": { "explorer": { "tier": "light", "maxSteps": 10, "reasoning": 512 } }
  }
}
```

- `maxWorkers` defaults to eight active native workers per node. Inference slots are scheduled independently. `maxTurns`, `maxOutputTokens` and `maxUncachedTokens` are optional budgets shared by the lead, native workers, reviewers and compaction requests. Input reservations use a conservative prompt estimate until cache usage is known.
- Loop detection, adaptive scheduling and recovery journals are enabled by default. Set `loopGuard`, `adaptiveScheduling` or `journal` to false to disable the corresponding feature. `offline` removes network tools and requires sandboxed commands. `unattended` removes questions.
- `spawn_subagent` accepts a profile, `fresh`, `selective` or `fork` context, and a list of relative `deliverables`. Missing or invalid outputs block completion. The run API accepts the same list. File checks confirm presence and syntax where supported. Functional correctness still requires tests.
- In team mode, `dispatch_team` launches ready tasks in priority order as dependencies finish. Presets map task IDs to profiles. Workers can use `message_worker` and claim one additional unassigned task with `claim_task`. Use `isolated: true` for a detached Git worktree from a clean checkout. Inspect the result and use `integrate_worktree` in adaptive or prefer mode, then test the base checkout before closing the task. Worker trees are retained for manual inspection.
- Open **Activity** for timings, cache usage, outcomes, dependencies and worker controls. Pausing takes effect between steps. A follow-up continues the worker in its original conversation. Opening an independent chat carries the report as evidence.
- Restart journals under `recovery/` keep up to 8,192 events or 2 MB per run and native conversation checkpoints up to 12 MB. Pending calls have unknown outcomes after a crash. Check the workspace before explicitly continuing. Deleting the chat removes its journal.
- A subagent interrupted part-way (stopped when its lead failed, an engine failure, a node restart) keeps its conversation. Its report and task note give the `resume` id, and when the orchestrator dispatches the same task again, that subagent continues in its own conversation, told it was interrupted, instead of a new one starting over. A subagent cancelled with `manage_subagents`, or a spawn with `context: "fresh"`, starts over.

**Prompt eval:** `node scripts/eval.mjs <label>` runs 7 fixed tasks against the local node and scores them: a direct answer, code, a fact lookup, a blocked local address, prompt injection in a file, a parallel fan-out, and open-ended research. Results are saved to `evals/<label>.json`. Run it after changing the prompts.

Node config options (`~/ankr/node.json`):

- `workspaceRoot`: where workspace folders live. Default `~/ankr/workspaces`.
- `searxng`: SearXNG address, or a list of them tried in order. Optional: when set, its results are merged into `web_search`'s own. Unset, `http://127.0.0.1:8888` is tried only when the built-in engines find nothing.
- `search`: the built-in metasearch, all keys optional:
  - `engines`: which engines to query. Default `["duckduckgo", "bing", "brave", "mojeek"]`; also available: `"marginalia"` (small independent index, slower: it often shows a 2-second wait page first), `"mwmbl"`, `"wikipedia"`. `[]` leaves SearXNG only.
  - `searxng`: `"merge"` (query SearXNG alongside the engines; the default when `searxng` is set), `"fallback"` (only when the engines return nothing; the default otherwise) or `"off"`.
  - `timeoutS`: seconds each engine has per search (default 6). Once two engines have answered, slower ones get 1.5 s more.
  - `cacheMin`: minutes a query's results are reused (default 10; 2 when some engines failed).

  `ankr_info` shows each engine's state (`webSearch`). `node scripts/websearch-smoke.mjs [query…]` checks the engines live from this machine.
- `commandNetwork`: set to `true` to give `run_command` network access (for package installs and the like). This also lets commands reach this machine's own services and your LAN, which `fetch_url` deliberately blocks, so turn it on only if you accept that.

### SSH

Agents can run commands on your other machines, but only the ones you list in `~/ankr/node.json`:

```json
"ssh": {
  "hosts": {
    "homelab": { "host": "100.101.102.103", "user": "admin", "note": "Ubuntu 24.04, docker, media server" },
    "laptop": "me@laptop.tailnet.ts.net",
    "pi": { "host": "pi.local", "port": 2222, "identityFile": "~/.ssh/pi_ed25519" }
  }
}
```

- **Setup:** the node connects with plain `ssh`, as the user running `ankrd`, using that user's keys and ssh-agent. It never prompts: password logins won't work. Set up key access once from the node machine, e.g. `ssh-keygen -t ed25519`, then `ssh-copy-id admin@100.101.102.103`.
- **Changes apply live.** The file is re-read when it changes, so you don't need to restart `ankrd`. The `note` is shown to the agents, so say what each machine is.
- **No approval step:** the host list is the only guard. Agents are told these are real systems: look before changing things and prefer reversible steps. They can still reach nothing else on your LAN or tailnet.
- **Details:**
  - Commands run without a TTY; `stdin` can carry file contents.
  - The default timeout is 60 s, up to 900 s.
  - Connections to the same host are reused for 60 s.
  - New host keys are accepted on first use. A *changed* host key is refused, and the agent is told not to work around it.
  - Connection failures are reported specifically (refused, unreachable, unresolvable, auth), so the agent can tell you what to fix.

### Questions

Agents can stop and ask you something with `ask_user`. The orchestrator and subagents both have it; reviewers don't. They're told to use it only for things they can't work out themselves: a decision that's yours to make, a preference, missing access, or an ambiguity where a wrong guess would waste the task.

- The current question stays above the message box. Pick a single answer with one click, type a custom answer, or choose **Your call** to let the agent decide. Your unfinished chat message returns after the question is answered.
- For questions where several choices can apply, check the options you want, add an optional note, and press **Submit** or Enter. Use **Select multiple** if the agent provided options without specifying a mode. The `ask_user` tool accepts `multi_select: true` for checkboxes and `multi_select: false` for a single choice. Omit `options` for a free-text question.
- A subagent's question also shows in its parent's pane, since that's usually where you're looking. Answering either card answers both.
- While it waits, the run holds no engine slot. The pane's status reads **needs your answer**, and the browser tab title shows `(n) Ankr · needs your answer`.
- If the run is stopped or ends first, the card is marked as no longer answerable.

### More tools

- **ssh_fanout**: one command on several, or all, SSH hosts at once, with each host's result.
  Read-only unless `write` is set.
- **run_skill**: runs a skill's script (`skills/<name>/scripts/…`) with arguments in one step, so
  saved procedures can be scheduled too.
- **workspace_history**: checkpoints. Every `write_file` in an Ankr workspace is committed, with a
  snapshot just before it so changes made by commands are kept too. `log`, `show` and `restore` (one
  file or the whole workspace) let you undo a bad write; the restore is itself a checkpoint. This
  never happens in your own directories (a subagent's `cwd`).
- **memory_search** is ranked: words in any order, word endings ignored, the best-matching sections
  first.
- A brief popup in the chat shows what the agent saved or removed and which topic it looked up
  in memory. It disappears automatically and leaves keyboard focus where it was.
- Each agent reply is labelled with the model and engine that produced it, in amber when routing
  had to fall back.
- **`$skill-name`** in a message makes the agent read and follow that skill.
- **Hooks**: `"hooks": { "runEnd": "cmd", "toolDone": "cmd" }` in node.json run shell commands on
  those events, with the details in `ANKR_*` environment variables (`ANKR_TOOL`, `ANKR_OK`, `ANKR_RESULT`,
  `ANKR_STATUS`, `ANKR_ANSWER`, …).
- Open **Memory** in the sidebar or with Ctrl+K. **New memory** creates a titled wiki note or adds a
  fact to **About you**, **General facts** or **Instructions**. Those three files load in every chat.
  Hover over a standalone bullet in them to edit or delete one fact, or choose **Edit** to change
  the whole file. Save with Ctrl+S. Built-in skills stay read-only and masked lines are protected.
  **Versions** shows recent changes. Restoring a version rolls all memory files back to just before
  that change and saves the result as a new version.

### Coding workers (Claude Code, Codex)

**Opt-in only:** the orchestrator uses an external coding agent only when you ask for it by name in the conversation ("use Claude Code" / "CC" / "Codex"). Otherwise all work goes to Ankr subagents. This is enforced: a spawn you did not ask for is refused, and names that appear only in reports or task lists do not count. When asked, it hands the task over with
`spawn_subagent` with `worker: "claude"` or `"codex"` and `cwd` set to the repository. The worker
runs headless in that directory. Its steps, tool calls and text show in the subagent's
conversation like any other subagent's. Its final message is the report, and QC review,
`manage_subagents` (send, cancel) and task links work the same way. Follow-ups (a QC revision,
a message from the orchestrator) resume the same session.

- A worker is offered when its binary is installed and signed in (`claude` once and log in; `codex login`).
  Ankr checks at start and every 10 minutes.
- External workers don't use the node's model slots. Once you have asked for one, each spawn
  result and report shows how many of its sessions are running.
- Permissions follow `sandbox`. With `"off"`, Claude Code runs with `bypassPermissions` and Codex with
  `--dangerously-bypass-approvals-and-sandbox`. Otherwise Claude Code gets `acceptEdits`, and Codex gets
  `workspace-write` with no approvals.
- Settings in node.json (all optional):
  `"workers": { "claude": { "model": "…", "maxConcurrent": 3, "timeoutMin": 60, "maxTurns": 80, "args": [] }, "codex": { "enabled": false } }`.

Tasks can depend on each other (`after: ["id", …]`). The list marks tasks "ready" or "waiting on …",
and each report names the tasks that just became ready, so dependent work is dispatched as soon as
it can start.

### Scheduled work and the heartbeat

Ask in plain words, and the orchestrator sets it up with its `schedule` tool:

- *"Every morning at 8, check server1 for failed services and pending updates"*: a repeating job (cron, local time).
- *"Every 30 minutes, check that gpubox is still serving the model; only tell me if it isn't"*: notifies only on problems.
- *"Remind me Friday at 5 to rotate the VPN key"*: a one-off. It comes back **in the chat you asked in**, as Ankr's message.
- *"Keep an eye on disk space on server1"*: a **heartbeat** check, with no fixed time.

Each run is a normal orchestrator run (subagents, SSH, memory) in the job's **own chat**, at background
priority so your own work goes first. Runs are automated: the agent can't ask you questions mid-run, so
it states its assumptions instead. Jobs set to "problems" stay quiet unless something needs you.
A run with something to report goes to your [inbox](#the-inbox-and-notifications); open it to get to the
job's chat. You can reply in that chat to follow up.

The **Scheduled** section of the sidebar lists the jobs and the heartbeat, with their next run, last
result (green ok, amber needs you, red failed) and a badge for unread results. Hover a row for
**run now**, **pause/resume** and **delete** (Shift+click deletes without asking).

- Jobs are saved in `~/ankr/schedules.json`. Heartbeat checks are in `~/ankr/HEARTBEAT.md`, one per
  `- ` line; edit it freely. The heartbeat runs every `heartbeatMin` minutes (node.json, default 30;
  `0` turns it off) and makes no model call while the list is empty.
- Nothing runs while the machine is asleep or Ankr is off. A job that came due meanwhile runs **once**
  when it's back (marked as a catch-up), not once per missed time. A job whose previous run is still
  going skips that turn.
**Heartbeat checks that cost nothing:** a line in `HEARTBEAT.md` can be a command instead of words.
`- $ systemctl is-active --quiet backup.timer` runs on this machine, and `- server1$ test -d /srv` runs
over SSH. Each is fine while it exits 0. These use no model call; the agent only looks when one fails,
and a failure that doesn't change is reported once, then again after 12 hours. Disks on this machine
fuller than `diskWarnPct` (policy, default 90%) are reported the same way, with no line needed. The
Resources pane shows them.

### Ankr reaches out

Ankr doesn't only answer. It can start a conversation itself, and when it does, a new chat appears in
the sidebar with its message (marked *Ankr reached out*) and you get a notification. Reply there and
the conversation goes on like any other, with its message in view. Three things make it speak first:

- **Reminders and follow-ups.** *"Remind me at 3 to call the dentist"* or *"check back on the build
  tomorrow"* is a one-off job whose report is posted **into the chat you asked in**, as Ankr's own
  message. (Recurring jobs keep their own chat under Scheduled. Either can be changed: the `schedule`
  tool's `deliver` is `chat` or `job`.) When Ankr promises to follow up on something, it schedules it.
- **Automated runs** (scheduled jobs, the heartbeat, triggered runs) can call `reach_out` when
  something needs a conversation rather than a report: *"/var on server1 is 93% full. Shall I clear
  the old docker images (about 40 GB)?"* That opens its own chat instead of the job's.
- **The check-in** (under Scheduled). Every `proactive.checkInMin` minutes (default 180) Ankr looks
  over your recent chats, memory and scheduled results for **one** thing worth bringing up, such as
  work left half done, a date you mentioned, or a finding you'd want. If it finds one, it starts a chat
  about it. The bar is high, and most check-ins end quietly. It does not repeat what it already raised,
  and lets it be if you didn't reply. The node decides first, with no model call, whether to look at
  all. It waits during quiet hours (22:00–08:00 when none are set), while you're in a conversation (a message in the last 10
  minutes), and when nothing new has happened since its last look (it still looks once a day). It
  sends at most `proactive.maxPerDay` messages a day (default 3). **Run now** always looks.
  `"proactive": { "checkInMin": 0 }` turns it off; pausing it in the sidebar works too.

### The inbox and notifications

Everything Ankr tells you is a **notice** in one inbox, kept on the node (`~/ankr/notices.json`), so
every window shows the same list and what you read in one is read in all. The bell (top of the
sidebar, or beside Ankr's name in Agentic Mode) shows the unread count and opens the list. There are
four kinds: **messages** Ankr started, **results** of scheduled and triggered runs, **questions** an
agent is waiting for you to answer, and **alerts** about the node (an engine down and another
standing in). Opening one opens its chat. Looking at a chat marks what's about it as read, and an
answered question clears itself. Chats with unread notices carry a badge in the sidebar, and the tab
title (and the desktop app's launcher icon) shows the count.

In the window, a new notice shows as a toast. You get no toast for the chat you're looking at, and a
system notification while the window is behind others. Beyond the window, the node pushes notices out:

```json
"notify": {
  "ntfy": { "url": "https://ntfy.sh/your-private-topic", "when": "away" },
  "webhook": "https://…",
  "desktop": "auto",
  "quietHours": "22:00-07:00",
  "link": "https://ankr.your-tailnet.ts.net"
}
```

- **ntfy**: a push to your phone (install the ntfy app and subscribe to the topic; a plain topic URL
  works too, and `token` for a protected server). With `"when": "away"` (the default) it pushes only
  while you're not at an Ankr window (no input for 5 minutes, or none open), or when something is
  urgent. `"always"` pushes every notice.
- **webhook**: a JSON POST for Home Assistant, Slack and so on, for every notice at once: `title`,
  `body`, `urgent`, `kind`, `link`, `threadId`, and for results `job`, `run` and `status`.
- **desktop**: a popup from the node itself, which opens the chat when clicked. `"auto"` (default) shows
  one only while no Ankr window is connected, since an open window notifies on its own. Alerts about
  the node always pop up.
- **quietHours**: local time, and may cross midnight. Inside it only urgent notices are pushed. The
  rest wait, and when quiet hours end you get **one digest** of whatever is still unread. The
  check-in doesn't run during quiet hours either.
- **link**: the address you open Ankr at from your phone. A push then opens the chat it's about. Without
  it, desktop popups link to this node's own UI and phone pushes carry no link.

### Starting runs from outside: the trigger API

`POST /api/trigger` starts an automated run from cron, CI, a monitoring alert or Home Assistant:

```sh
scripts/trigger.sh "nginx on server1 restarted, find out why" Alerts problems
# or: curl -H "Authorization: Bearer $TOKEN" -d '{"prompt":"…","name":"Alerts"}' http://127.0.0.1:7420/api/trigger
```

The token is `triggers.token` in node.json, made on first start. Each name gets its own chat under
**Scheduled**, so you can reply there. If that chat is still busy, the prompt waits in a queue that
survives restarts. The result is notified like a scheduled job's. The node listens on localhost
only, so for callers on other machines set `host` to the node's NetBird address. That also requires
the UI `token`.


## Your data: one folder

Everything that makes your Ankr *yours* lives in **`~/ankr`**. Set `ANKR_HOME` to use another folder.

| Path | What |
|---|---|
| `node.json` | node config: engines, SSH hosts, policy, workers. `~/.config/ankr/node.json` is a link to it. |
| `schedules.json`, `HEARTBEAT.md` | scheduled jobs and their recent results; the heartbeat's standing checks |
| `notices.json` | the inbox: what Ankr told you and whether you've read it |
| `memory/` | long-term memory (SOUL, USER, MEMORY, wiki, skills), a git repo with its full history |
| `recovery/` | bounded event journals and resumable native worker checkpoints |
| `threads/` | every chat's model-side history, plus saved subagent conversations (`<chat>.runs/`) |
| `workspaces/` | agent workspaces: files, reports, task lists, offloaded tool output |
| `ui-state.json` | the UI's panes and chats, shared by the browser and the desktop app |
| `desktop/` | desktop app settings (window size, fullscreen) |
| `config-backups/`, `ankrd.log` | earlier config versions, the node's log |

To **back up**, copy the folder; stop Ankr first, or take the copy while no agent is working:
`tar czf ankr-backup-$(date +%F).tgz -C ~ ankr`. To **move** Ankr to another machine, put the folder
at `~/ankr` there (or point `ANKR_HOME` at it) and start Ankr.

Outside the folder there is only disposable cache (`~/.cache/ankr`: the desktop app's Chromium cache and
SSH connection sockets) and the program itself. Claude Code and Codex keep their own sessions in
`~/.claude` and `~/.codex`; resuming an external worker session needs those, but nothing else does.

## Engines
### Routing: which engine does what

With more than one engine, decide which does which kind of work in `node.json`. Name engines by id,
label, URL or port:

```json
"routing": {
  "pilot":   ["8081"],
  "capable": ["8081"],
  "light":   ["8082"],
  "subagents": "choose"
}
```

- **pilot**: each chat's orchestrator, including scheduled runs. It stays on this engine for the whole
  conversation, and when the engine is busy it waits for it rather than switching models mid-chat.
- **capable**: subagents that need judgment, and the QC reviewers.
- **light**: lightweight subagents for mechanical jobs (status checks, lookups, known commands, small
  edits), plus background chores like memory summaries.
- **subagents**: `"choose"` (default): the orchestrator picks a tier per job (`tier` on spawn_subagent;
  light unless it asks for capable). `"light"` or `"capable"` forces one tier for every subagent.
- When none of a pool's engines is up, another engine stands in, and a notice says so. Set
  `"fallback": false` to wait instead. A pool that is unset or empty means any engine.
- Edits apply within seconds, with no restart.


Strata, NInfer and Basalt are the author's own engines (private for now). The author's own daily driver is
**FTL**, a personal fork of Basalt — if you run FTL, Ankr talks to it as a Basalt engine (same
`/health`, `/metrics`, `/slots` endpoints).

Ankr speaks their health, status and metrics endpoints natively (see the table below).

Engines are found automatically in two ways: on any port a process named like an engine (`ninfer`, `llama-server`, `strata`, `vllm`, …) is listening on, and on local ports 8080–8090, 8000–8010, 1234, 5000, 5001, 11434 and 30000. To list one explicitly, or to give it an API key, edit `~/ankr/node.json`:

```json
{
  "engines": [
    { "id": "strata", "url": "http://127.0.0.1:8080", "apiKeyEnv": "STRATA_KEY" },
    { "id": "ninfer-3090", "url": "http://127.0.0.1:8081", "maxConcurrency": 2, "roles": ["subagent", "background"] }
  ]
}
```

Tool calls go to engines natively (OpenAI `tools`). For a server without a tool-call parser, set `"toolMode": "prompt"` on the engine. The tools are then described in the system prompt and `<tool_call>` blocks (JSON or Qwen-Coder `<function=…>` XML) are parsed out of the text. An engine that rejects `tools` with a 400 switches to prompt mode by itself. The same parser also catches these blocks when a server accepts `tools` but passes them through as plain text.

| Engine | Identified by | Load read from |
|---|---|---|
| Strata | `/health` → `service: "strata"` | `/v1/status` (needs the key: `strata connect --show-key`) |
| NInfer | `/v1/load` → `object: "ninfer.load"` | `/v1/load`: lanes, waiting requests, KV pages |
| Basalt | `/health` → `service: "basalt"` | `/metrics` (engine, live state, slots, rates, hardware), `/slots` prefill progress; `/api/state/stream` for live updates |
| llama.cpp | `/props` → `build_info` | `/props` total slots, `/slots` busy |

## Running a node on another machine

1. Copy `dist-node/ankrd.mjs` to the machine. It's one file with no dependencies and needs Node 20 or newer.
2. Run it on an address the other machine can reach, for example its Tailscale IP:

   ```
   ANKR_HOST=100.x.y.z node ankrd.mjs
   ```

   When it listens beyond localhost, it creates an access token and stores it in that machine's `~/ankr/node.json` (mode 600).
3. In the UI, open **Resources** (`Alt+R`), then **Add node**, and enter the URL and token.

## Node config reference

`~/ankr/node.json` (or `$ANKR_CONFIG`) is created on first start. Every key is optional. Engines,
policy, routing, thinking, hooks, notifications and SSH hosts apply within seconds of saving; other
keys apply when the node restarts. `ANKR_HOST`, `ANKR_PORT` and `ANKR_TOKEN` override `host`, `port` and
`token`.

| Key | Default | What |
|---|---|---|
| `name` | the hostname | The node's name in the UI. |
| `host`, `port` | `127.0.0.1`, `7420` | Where the node listens. Any address other than loopback needs `token`, which is generated if missing. |
| `token` | unset | Bearer token for the API and WebSocket. |
| `allowOrigins` | `["http://127.0.0.1:5173", "http://localhost:5173"]` | Browser origins allowed to call a node without a token. |
| `engines` | `[]` | Engines listed by hand: `id`, `url`, and optionally `kind` (`auto`, `llamacpp`, `strata`, `ninfer`, `basalt`, `openai`), `label`, `apiKey` or `apiKeyEnv`, `maxConcurrency`, `roles` (`interactive`, `subagent`, `background`), `toolMode` (`native` or `prompt`), `vision`, `firstChunkTimeoutS` (900), `idleTimeoutS` (120), `stream` (Basalt, `true`). See [Engines](#engines). |
| `scanPorts` | 8080–8090, 8000–8010, 1234, 5000, 5001, 11434, 30000 | Local ports probed for engines that are not listed. |
| `routing` | any engine | `pilot`, `capable` and `light` engine pools, `subagents` (`choose`), `fallback` (`true`), `spread` (`light`, `all` or `off`). See [Routing](#routing-which-engine-does-what). |
| `policy` | see right | `maxActive` 8, `maxSubagents` 6, `interactiveReserve` 1, `yieldToForeign` true, `gpuBusyPct` 70, `ramFloorPct` 10, `cpuBusyPct` 90, `diskWarnPct` 90. These control when background work waits. |
| `thinking` | all `on` | `orchestrator`, `subagent` and `reviewer` thinking: `on` or `off`. |
| `delegation` | `adaptive` | `adaptive`, `prefer` or `strict` (see [Execution settings](#execution-settings)). |
| `performance` | see right | `maxWorkers` 8; optional budgets `maxTurns`, `maxOutputTokens`, `maxUncachedTokens`; `loopGuard`, `adaptiveScheduling`, `journal` (on unless `false`); `adaptiveReasoning`, `deferredTools`, `teams`, `offline`, `unattended` (off unless `true`); `teamPresets`, `profiles`; `desktopEffort` (`low`). |
| `sandbox` | `workspace` | `workspace`: Bubblewrap confines commands to the workspace. `off`: commands run as you, with your home folder and `sudo`. |
| `commandNetwork` | `false` | Network access for `run_command` (it can then also reach this machine and your LAN). |
| `workspaceRoot` | `~/ankr/workspaces` | Where workspace folders live. |
| `searxng`, `search` | built-in engines | The SearXNG address(es) and the built-in metasearch (details under [Execution settings](#execution-settings)): `search.engines`, `search.searxng`, `search.timeoutS` (6), `search.cacheMin` (10). |
| `memory` | all on | `dream` (true), `dreamIntervalH` (2), `archive` (true). |
| `heartbeatMin` | `30` | Minutes between heartbeat checks; `0` turns it off. |
| `notify` | `desktop: "auto"` | `ntfy` (a topic URL, or `{ url, token, when }` with `when` `away` (default) or `always`), `webhook`, `desktop` (`auto`, `true`, `false`), `quietHours` (e.g. `"22:00-07:00"`), `link` (Ankr's address for links in pushes). See [The inbox and notifications](#the-inbox-and-notifications). |
| `proactive` | check-ins on | `checkInMin` (180; `0` turns check-ins off; applies on restart), `maxPerDay` (3). See [Ankr reaches out](#ankr-reaches-out). |
| `hooks` | none | `runEnd` and `toolDone` shell commands, given `ANKR_*` variables. |
| `triggers` | generated | `token` for `POST /api/trigger`. |
| `ssh` | none | `hosts`: alias → `"user@host:port"` or `{ host, user, port, identityFile, note }`. See [SSH](#ssh). |
| `workers` | offered when signed in | `claude` and `codex`: `enabled`, `bin`, `model`, `maxTurns`, `timeoutMin` (60), `maxConcurrent` (3), `args`. |
| `voice` | Whisper at `http://127.0.0.1:8178` | `whisperUrl` (`$WHISPER_URL` wins; another machine's address works), `language` (unset: the Whisper server's own `-l`; e.g. `"en"`, or `"auto"`), `prompt` (names and terms Whisper should expect; default Ankr's own, `""` for none), `beamSize` (beam search for kept clips, default 5; 1 is greedy). See [Voice](#voice-dictation-and-spoken-replies). |
| `desktop` | off | Turns on real windows and the desktop tool: `driver` (path to `cua-driver`; else `$ANKR_CUA_DRIVER` or PATH), `wayland` (true under Wayland), `hideApps` (apps left off the shelf), `remote` (`false`: only UIs on this machine see the desktop) and `view` (`px`: screenshot size, default 960; `coords`: x/y as `"pixels"`, the default, or `"norm1000"`, 0–1000 across and down; measure them with `node scripts/aim-bench.mjs`). |

## Keys

`Super+A` / `Alt+A` Desktop or Agentic Mode · `Ctrl+Shift+Space` (held) dictate into the focused chat · `Esc` (Agentic Mode) stop the agent, or send the pane in front back · `Ctrl+K` palette · `Alt+arrows` focus the pane in that direction · `Alt+N` new chat · `Alt+\` new chat to the right · `Alt+-` new chat below · `Alt+W` close (chats go to History) · `Alt+M` maximize · `Alt+R` resources · `Alt+1–9` workspaces · `Alt+B` sidebar

In the desktop app (`desktop/ankr`) these also work: `Ctrl+T` or `Ctrl+N` new chat · `Ctrl+W` close · `Ctrl+Shift+W` delete for good · `Ctrl+Shift+T` reopen the last closed chat · `Ctrl+Tab` / `Ctrl+Shift+Tab` next/previous pane · `Ctrl+1–9` workspaces · `Ctrl+B` sidebar · `Ctrl+M` maximize · `F11` fullscreen · `Ctrl+R` reload · `Ctrl+=`/`Ctrl+-`/`Ctrl+0` zoom · `Ctrl+Q` quit.

**Shift+click** a chat's close button to delete it for good at once (no History entry, no confirmation; a running chat is stopped first), or Shift+click the × on a History entry to skip the confirmation.

The status bar shows token counts and elapsed time for the focused chat’s latest request. Hover over the totals for cache usage and peak and average throughput. Click the node name to open Resources.

## Tests in detail
`node tests/run.mjs` (or `npm test`) runs every suite in `tests/`. They use fake inference engines,
fake `claude`/`codex` binaries and temporary folders, and never touch your node or `~/ankr`. Name
suites to run only those: `node tests/run.mjs routing schedule`.

### Isolated live benchmarks

Run `node scripts/benchmark.mjs smoke` to test a direct answer, a validated file and an explorer handoff against the configured engines. The runner starts a temporary loopback node with its own token, workspaces and memory. It requires Bubblewrap on PATH or at `ANKR_BWRAP`, disables network access for commands and turns off external workers. The live node configuration is unchanged. The test shares inference hardware with other workloads.

```sh
TRIALS=3 JOBS=1 node scripts/benchmark.mjs smoke
TRIALS=3 JOBS=3 node scripts/benchmark.mjs smoke
node scripts/performance-report.mjs evals/ankr-smoke-*
```

Each run saves a manifest, request timings, scores and per-task summaries under `evals/`. The report separates grader and harness errors from scored attempts. Additional suites `eight`, `quick` and `floor` require the benchmark checkout at `../bench` or `ANKR_BENCH`. They default to three trials with one job and a ten-minute limit per task. Detailed trial files for those suites stay under the benchmark checkout's `results/` folder.

## Troubleshooting

- **Messages wait with "no engine running".** No engine is up or found. Open **Resources** (`Alt+R`)
  to see what the node found. An engine on a port outside `scanPorts`, or on another machine, has to
  be listed under `engines` in `node.json`. A queued message starts once an engine comes up.
- **"origin … not allowed".** The UI is served from an address the node doesn't know. Add it to
  `allowOrigins` in `node.json`, or give the node a `token` and enter it under **Add node**.
- **A node on another machine doesn't connect.** A node that listens beyond localhost needs its token.
  Look for `token` in that machine's `~/ankr/node.json`. Its port (7420) must also be reachable
  through the firewall.
- **`run_command` says the workspace sandbox is unavailable.** Install Bubblewrap, or point
  `ANKR_BWRAP` at it. `"sandbox": "off"` runs commands without it, as you.
- **`web_search` returns nothing.** The engines may be rate-limiting this address. `ankr_info` shows
  each one's state, and `node scripts/websearch-smoke.mjs` tests them live. A local SearXNG
  (`searxng` in `node.json`) is a steady fallback.
- **Long prompts time out.** Raise `firstChunkTimeoutS` (default 900) or `idleTimeoutS` (default 120)
  on that engine in `node.json`.
- **Super+A does nothing.** Plasma binds Meta+A to *Walk through activities*. Free it with the
  `busctl` command in [On the desktop itself](#on-the-desktop-itself-kde-plasma-wayland), or bind
  `desktop/ankr --toggle` to another key. `ANKR_MODE_KEY` changes the key the app asks for.
- **The desktop tool says input is unavailable.** Cua's KWin helper isn't loaded. Run
  `desktop/kwin-helper/install.sh`, and run it again after every KWin upgrade. Run
  `cua-driver kwin-capture on` once for exact window pictures.
- **Dictation says there is no Whisper server.** Start `whisper-server` (port 8178) on the node's
  machine or the one `voice.whisperUrl` names, and check that the node can reach that port (a
  firewall on the Whisper machine has to let it in). Run it as a service that restarts, so it is
  there after a reboot. A browser opened from another machine over plain http may not
  get the microphone at all: browsers allow it only on https or localhost.
- **Where to look.** The node logs to `~/ankr/ankrd.log` when the desktop app or a self-restart
  starts it, and to the terminal under `npm run dev`. The model-side history of each chat is in
  `~/ankr/threads/`.

## Contributing

Issues and pull requests are welcome.

- Run `npm run typecheck` and `npm test` before sending a change. Every suite runs offline, against
  fake engines and binaries, in temporary folders. Add or extend a suite in `tests/` for the
  behaviour you change.
- If you change a prompt, also run `node scripts/eval.mjs <label>` against a real engine and compare
  it with an earlier run.
- Keep changes focused: one behaviour per pull request, with the reason in the description.
- Keep personal details out of code, tests and fixtures. That means host names, addresses, keys,
  and captures from your own machines. Use placeholders such as `server1` or `192.0.2.10`.

## License

[MIT](LICENSE). Parts are derived from or inspired by other open-source work, each credited where
it is used: Cua Driver and its KWin helper (MIT, fetched at build time, not vendored); autobot's way of
starting the driver and its local Whisper audio path, ported for dictation and spoken replies (MIT,
Saad Kamal and Opensky contributors); and Veda's Agentic Mode layout (inspiration only, no code copied).
