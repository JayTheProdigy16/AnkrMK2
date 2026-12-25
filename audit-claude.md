# AnkrMK2 open-source readiness audit (re-run)

Date: 2026-12-25 · Scope: `~/Desktop/AnkrMK2` only · HEAD `ea3b846` (= `origin/main`) plus the working tree
(25 modified files, 3 untracked: `server/notices.ts`, `src/components/Inbox.tsx`, `tests/proactive.test.mjs`).
Read-only audit: no source edits, no commits, ankrd not touched.

## Summary

| # | Area | Result |
|---|---|---|
| 1a | Secrets / tokens in history (13 commits, all refs) | **PASS** |
| 1b | Personal data in history and working tree (home path, email, hostnames, LAN/VPN IPs, engine ports) | **PASS** |
| 1c | Fixtures: GPU/model names | **PASS**, with a nit (real CPU name) |
| 1d | Commit authors | **PASS** (note: noreply domain names the Gitea host) |
| 2a | README title / TOC / overview / Troubleshooting / Contributing / License | **PASS** |
| 2b | README clone step | **ISSUE**: points at a Gitea instance that requires sign-in |
| 2c | node.json config reference vs code | **PASS** |
| 2d | Docs for the uncommitted features | **ISSUE** (minor): push-to-talk key not in README |
| 2e | package.json (name, private, license, repository) | **ISSUE** (minor): no `repository` field |
| 2f | LICENSE vs package.json | **PASS** (MIT both) |
| 2g | `.env.example` vs `ANKR_*` vars in code | **PASS** |
| 3a | git status / uncommitted files | **PASS** (safe; commit them together) |
| 3b | `git ls-files` junk, `.gitignore` current entries | **PASS** (completeness: see 5) |
| 3c | Remote and visibility | **PASS** (in sync; instance is sign-in only) |
| 4a | `npm run build` | **PASS** |
| 4b | `npm test` (ran the full suite) | **ISSUE**: 38/39 pass; `memflow` fails because of today's date |
| 5 | `.gitignore` completeness, checked against the tree | **ISSUE** (proposed fix): current entries are right, but several entries that guard secrets are missing |
| 6 | Platform scope stated (Linux / KDE Plasma Wayland; Windows and macOS) | **ISSUE** (required doc fix): Windows/macOS never mentioned; desktop text reads as more portable than it is |
| 7 | Mode priority stated (Agentic primary, Desktop fallback) | **ISSUE** (required doc fix): the two modes are presented as equals |

## 1. Secrets and personal data

**How I checked:** dumped `git log --all -p` (2.8 MB, both refs `refs/heads/main` and `refs/remotes/origin/main` at `ea3b846`,
no stash, no tags) and every tracked and untracked non-ignored file. I grepped both for: `jaytheprodigy16`, `/home/jay`, the
user's work email/domain, `gmail`, `AtlasMK2`, `Kronos`, `ninfer-vpn`, NetBird domains, CGNAT `100.64/10`, `192.168/16`, `10/8`,
`172.16/12`, `:1616`/`:1617`, `sk-`, `sk-ant-`, `ghp_`, `github_pat_`, `xox?-`, `AKIA`, `AIza`, `hf_`, PEM private keys,
`password=`/`api_key=` literals, `RTX`/`3090`/`4090`/`5090`, `RYZEN`/`8060S`/`Strix`, `prodigy16.com`.

- **No real secrets anywhere.** The only token-shaped strings are the redaction regexes in `server/secrets.ts:5,20` and fake
  test tokens (`ghp_abcdef…`) in `tests/features.test.mjs:216`, `tests/memunit.test.mjs:31`, `tests/skills.test.mjs:18`.
- **No home paths, emails, hostnames or LAN/VPN IPs.** Paths in history: only `/home/you`, `/home/youruser`, `/home/user`.
  Emails in history: `contact@marginalia-search.com` and `error-lite@duckduckgo.com` (captured search pages) and
  `me@laptop.tailnet.ts.net` (example). IPs: `10.0.0.5` (`src/lib/nodes.ts:141`, example) and `100.101.102.103`
  (`README.md:334`, `server/ssh.ts:8`, example). No `AtlasMK2`, `Kronos`, `ninfer-vpn`, `1616`/`1617` anywhere.
- **Nothing was ever deleted from history** (`git log --all --name-only` = current file list), and there are no blobs over 300 kB.
  The history holds no file that is gone from the tree.
- **Fixtures:** GPU names are `NVIDIA Example GPU 80GB`, models are `example-moe` / `example-moe-35b`, path `/models/example-moe/…`.
  *Nit:* `tests/fixtures/basalt/metrics.json` and `tests/fixtures/basalt/state.sse` still carry
  `"cpu_name": "AMD RYZEN AI MAX+ 395 w/ Radeon 8060S"` (a real commodity part, so it reveals hardware but nobody's identity).
  `server/host.ts:146` parses this shape, so if you swap it, keep the `w/ Radeon …` pattern.
- **Commit authors:** all 13 commits are `JayTheProdigy16 <jaytheprodigy16@users.noreply.gitea.prodigy16.com>`, and committer
  matches author. There is no personal or work email. Note: the noreply domain names your Gitea host, which `README.md:64`
  names as well. Only a history rewrite could change it. I don't recommend one unless the host must stay hidden.
- **NInfer / Strata / Basalt** appear as supported engine *kinds* (code, README, tests). That is product surface, not a leak.
  Open question: are these engines publicly available? The README links Cua and Veda but none of these three. If they are
  private, an outside user can't run them, and the README should say so or link them.

## 2. Docs

- **Title / overview / TOC** (`README.md:1-13`): title `AnkrMK2`, one-line description, a TOC of 19 links that all match
  headings (checked the tricky anchors `#voice-dictation-and-spoken-replies`, `#your-data-one-folder`,
  `#on-the-desktop-itself-kde-plasma-wayland`). "What is Ankr?" (`:14`) covers who it is for, a diagram, a feature table and the
  first run. The new inbox and proactive features are documented (`:443`, `:466`, data folder `:529`). PASS.
- **Clone step** (`README.md:64`): `git clone https://gitea.prodigy16.com/JayTheProdigy16/AnkrMK2.git`. Anonymous requests to
  that instance get `403 "Only signed in user is allowed to call APIs."` (API) and `303 → /user/login` (web), so **the public
  cannot clone it as written**. ISSUE: decide on the public host and update this line.
- **Troubleshooting** (`:667-697`) has 11 entries, including the new Whisper and Super+A ones. **Contributing** (`:699-710`)
  covers checks, evals, focus and placeholders. **License** (`:712-717`) gives MIT and credits Cua, autobot and Veda. PASS.
- **Node config reference** (`:605-638`), checked against `server/config.ts`, `server/index.ts`, `server/notify.ts`, `server/agents.ts`:
  `name` = `hostname()` (config.ts:144) ✓; `scanPorts` 8080–8090, 8000–8010, 1234, 5000, 5001, 11434, 30000 (config.ts:149) ✓;
  `policy` 8/6/1/true/70/10/90/90 (config.ts:100-107) ✓; `memory.dreamIntervalH` 2 (memory.ts:596) ✓; `heartbeatMin` 30
  (agents.ts:1031) ✓; `proactive.checkInMin` 180 (index.ts:135), `maxPerDay` 3 (agents.ts:1180) ✓; `notify` keys
  `ntfy{url,token,when}`/`webhook`/`desktop`/`quietHours`/`link` (notify.ts:15-21) ✓; `thinking` keys (config.ts:81) ✓;
  `ssh.hosts` (ssh.ts:2-23) ✓. PASS.
- **Undocumented new feature** (uncommitted): the desktop app registers a hold-to-talk global key (the Copilot key, via
  KGlobalAccel, in `desktop/main.cjs`). It shows only in the UI hint (`src/components/ResourcesPane.tsx:256`). The README Voice
  section (`:206-235`) and Keys (`:640`) mention only Ctrl+Shift+Space. Minor ISSUE.
- **package.json:** `name: "ankr"` (intentional, README `:72` says the program is still `ankr`), `private: true` (fine for an app:
  it blocks accidental `npm publish`), `license: "MIT"`, `engines.node >=24`. **There is no `repository`** (or
  `homepage`/`bugs`) field. Add it once the public URL is decided. `desktop/package.json` is `private: true` with no license field (nit).
- **LICENSE** is MIT, `Copyright (c) 2026 JayTheProdigy16`, matching package.json. PASS.
- **.env.example vs code:** every `ANKR_*` variable the code reads (`HOME, CONFIG, HOST, PORT, TOKEN, UI_DIR, BWRAP, CUA_DRIVER,
  MODE_KEY, URL, TRIGGER_TOKEN, NODE, BENCH`, `WHISPER_URL`, the hook outputs, the two `ANKR_FAKE_*` test variables) is listed.
  Nothing is listed that the code doesn't read. (`ANKR_INFO_TOOL` is a constant name, not an env var.) `TRIALS`/`JOBS` for
  `scripts/benchmark.mjs` are documented in README `:660` rather than in .env.example (nit). PASS.
- *Nits:* `README.md:517` says "set `host` to the node's **NetBird** address", but the rest of the README says Tailscale (`:596`).
  "a VPN address (Tailscale, NetBird…)" reads less like one person's setup. The examples `100.101.102.103` (`README.md:334`,
  `server/ssh.ts:8`) and `ninfer-3090` (`README.md:579`) go against Contributing's own advice to use `192.0.2.x`-style placeholders.

## 3. Repo

- **git status:** only the 25 modified and 3 untracked files listed above. I scanned the diff (1545+/212-) and the untracked files
  for personal data, secrets, `console.log`/`debugger`/`TODO`: nothing found. The modified files import the untracked ones
  (`server/index.ts` imports `./notices.ts`), so **commit all 28 together**, or a fresh clone won't build. A quick review of the new
  IPC (`ankr:focus/attention/badge`, checked against `win.webContents`; badge count sanitized) and the new WebSocket messages
  (`presence`, `noticeRead`, clip cancel) found no new unauthenticated surface. They ride the existing authed socket.
- **Tracked files (160):** no logs, builds, `.env`, keys, DBs or editor junk. `notes/nanobot-harness-study.md` is a public-source
  study (fine). **`.gitignore`** covers `node_modules/ dist/ dist-node/ build/ evals/ *.log logs/ .env .env.* !.env.example`,
  OS/editor junk and the `desktop/.electron`/`.node` Nix links. The only ignored items present are those plus
  `tests/fakebin/*.log`. PASS for what is there; missing entries are in §5. (`audit-claude.md` itself is untracked: don't commit it, or delete it after reading.)
- **Remote:** `origin = ssh://git@gitea.prodigy16.com:2222/JayTheProdigy16/AnkrMK2.git`. `git ls-remote` gives
  `refs/heads/main = ea3b846`, in sync with local, nothing unpushed except the working tree. **Visibility:** the whole instance
  requires sign-in for anonymous users (above), so the repo is not publicly reachable. I couldn't read the repo's own
  private/public flag without a Gitea token (no `tea`/token on this machine). PASS for "still private".

## 4. Build and tests

- `npm run build` (tsc client + server, vite UI, vite node bundle): **exit 0**, with `dist-node/ankrd.mjs` at 800 kB. PASS.
- `npm test` (full suite, about 5 min): **38 of 39 suites pass; `memflow` fails** at `tests/memflow.test.mjs:183`:
  `assert.doesNotMatch(subagentSystemPrompt, /\b25\b/)`. The prompt contains `Today is 2026-12-25`, so the check, which means
  "no per-spawn step budget (25) in the shared prompt", trips on the date. It fails the same way on two reruns alone. It is a
  **date-dependent test bug, not a code regression**: it fails on the 25th of any month. That test and the date line are
  unchanged in the working tree, so it predates these edits. Fix: use a step budget that can't be a day of the month or part of a year (e.g.
  `steps: 40`), or assert on `/at most 25 steps/` instead of `\b25\b`.

## 5. `.gitignore` completeness (audit only; proposed fix below)

**How I checked:** `git status --short --ignored`, `git check-ignore -v` on sample paths, `ls -la` of the repo root,
`desktop/` and `tests/fakebin/`, and a `find` (outside `node_modules`/`.git`) for `*.bak *.orig *.rej *.tmp .DS_Store
__pycache__ *.pyc .claude AGENTS.md CLAUDE.md coverage .nyc_output *.tsbuildinfo result* .env* *.pem *.key .vite .direnv
.envrc *.sqlite* *.heapsnapshot *.cpuprofile`. The find matched **only `.env.example`**, so no stray file is in the tree today.

**Current entries, verified against the tree:**

| Entry | In the tree now? | Result |
|---|---|---|
| `node_modules/`, `dist/`, `dist-node/` | yes, ignored | ✓ |
| `desktop/.electron`, `desktop/.node` (Nix store symlinks) | yes, ignored | ✓ |
| `*.log` | `tests/fakebin/claude.log`, `codex.log` (written by tests), ignored | ✓ |
| `evals/` | not now; `scripts/benchmark.mjs` writes it | ✓ |
| `build/`, `logs/` | not present | harmless |
| `.env`, `.env.*`, `!.env.example` | `check-ignore`: `.env.local` ignored, `.env.example` tracked | ✓ |
| `.DS_Store`, `Thumbs.db`, `*.swp`, `*.swo`, `*~`, `.idea/`, `.vscode/` | not present | ✓ |

**Missing, and why it matters for a public repo** (none of these exist now; all guard against a contributor's local state):

1. **Backups made by following the README.** `README.md:539` tells users to run `tar czf ankr-backup-$(date +%F).tgz -C ~ ankr`,
   which writes the tarball to the *current directory*. Run from the checkout, it is an untracked file holding `node.json`
   (the node token, `triggers.token`, engine `apiKey`s, ntfy token), memory and every chat, and `git add -A` would take it.
   Add `*.tgz` (this also covers `npm pack` output). **Highest priority.**
2. **A dev data folder inside the repo.** `ANKR_HOME` may point anywhere (`.env.example`). `ANKR_HOME=$PWD/.ankr` is the
   obvious way to keep a test node away from `~/ankr`, and it writes `node.json` with tokens. Add `/.ankr/` and `/ankr/`, plus
   `/node.json` as a backstop (no `node.json` is tracked).
3. **Claude Code local state.** `.claude/settings.local.json` (personal permission allowlists, which often hold absolute
   paths like `/home/<user>/…`) and `CLAUDE.local.md`. Add both. Ignore `.claude/` as a whole unless you mean to share
   project-level Claude settings. **`AGENTS.md`/`CLAUDE.md`:** don't blanket-ignore them. Ankr reads a workspace's `AGENTS.md` from the
   workspace folder under `~/ankr/workspaces/…` (`server/agents.ts:1610-1613`), not from the repo, and a repo-root `AGENTS.md`/`CLAUDE.md` would
   be deliberate contributor docs. Ignore only `AGENTS.local.md` / `CLAUDE.local.md`.
4. **Credential files.** `*.pem`, `*.key`, `.npmrc` (npm auth tokens). Nothing like them exists now; they are cheap insurance.
5. **Patch and merge leftovers:** `*.bak`, `*.orig`, `*.rej`, `*.tmp`.
6. **OS junk variants:** macOS `._*`, `.AppleDouble`, `.Spotlight-V100`, `.Trashes`; Windows `desktop.ini`, `ehthumbs.db`,
   `$RECYCLE.BIN/`. The current list has only `.DS_Store` and `Thumbs.db`.
7. **Nix and direnv:** `result`, `result-*` (a `nix-build` without `-o`/`--no-out-link`; `install.sh:31` uses `--no-out-link`,
   but contributors may not) and `.direnv/`.
8. **Coverage and tool caches:** `coverage/`, `.nyc_output/`, `*.tsbuildinfo`. None are used today (no coverage tool, no
   `incremental` in `tsconfig.json`), so these only future-proof. `.vite/` isn't needed: Vite caches in `node_modules/.vite`.
9. **Python caches** (`__pycache__/`, `*.pyc`) are **not needed**: the repo has no Python. Agents' Python runs in workspaces
   under `~/ankr`. Harmless to add.

*Related nit:* `tests/fakebin/mode` is a **tracked** file that `tests/workers.test.mjs:87` overwrites during the run. It is
empty again afterwards (`git status` is clean now), but an interrupted run leaves the tree dirty. Better to write it to a temp dir.

**Proposed addition** (do not apply without review):

```gitignore
# Backups and archives (README's backup command writes ankr-backup-*.tgz to the current folder)
*.tgz

# A local Ankr data folder used for development (holds node.json with tokens)
/.ankr/
/ankr/
/node.json

# Local AI-assistant state
.claude/settings.local.json
CLAUDE.local.md
AGENTS.local.md

# Credentials
*.pem
*.key
.npmrc

# Patch/merge/editor leftovers
*.bak
*.orig
*.rej
*.tmp

# More OS junk
._*
.AppleDouble
.Spotlight-V100
.Trashes
desktop.ini
ehthumbs.db
$RECYCLE.BIN/

# Nix / direnv
result
result-*
.direnv/

# Coverage and caches
coverage/
.nyc_output/
*.tsbuildinfo
```

## 6. Platform scope: Wayland/KDE-centric desktop; Windows and macOS (required doc fix)

**What the code actually supports:** the desktop integration is Linux, KDE Plasma 6 on Wayland. Super+A goes through the
desktop portal's GlobalShortcuts (`desktop/ankr` launches Electron with `--ozone-platform-hint=auto
--enable-features=…GlobalShortcutsPortal`). Push-to-talk works only under KDE (`desktop/main.cjs:207`:
`if (!/KDE/i.test(XDG_CURRENT_DESKTOP)) return`). Targeted input needs Cua's KWin helper (`server/desktop.ts:311`,
`inputReason` at `:347` deals only with KDE). The launcher `desktop/ankr` is a POSIX `sh` script using `readlink -f`, and the
sandbox is Bubblewrap, which is Linux-only. Workspace path checks use `/proc/self/fd` only on Linux (`server/tools.ts:374`).
Cua Driver itself is cross-platform upstream, which is exactly why readers will assume Ankr's desktop tool is too.

**What the README says today:**

- `README.md:49` (feature table): "Agentic Mode takes over the screen. On KDE Plasma the `desktop` tool lets agents see and
  drive your real windows". This implies other platforms just lack the extra and doesn't say they are unsupported.
- `README.md:76-79` (Why MK2): "On KDE Plasma it is the desktop's own mode … Agents see and drive your real windows through Cua
  Driver." Nothing says this is Plasma/Wayland-only.
- `README.md:99-102` (Prerequisites): "Only for Agentic Mode on the desktop itself: KDE Plasma 6 on Wayland … Everything else
  runs on any Linux." This is the closest it gets. It implies Linux-only but **never mentions Windows or macOS**, and doesn't
  say what GNOME, X11 or other Wayland compositors get.
- `README.md:191-204` (On the desktop itself): heading says "(KDE Plasma, Wayland)", but `:204` says the `desktop` tool "is
  offered whenever a desktop is configured, and works across the desktop". That reads as portable. It is, in fact, offered on
  any configured Cua Driver, but input only works on KWin with the helper.
- **Windows / macOS: zero mentions** anywhere in README, `notes/`, or `.env.example`.

**Suggested wording.**

Add a short **Platform support** block after the Prerequisites list (and link it from the TOC):

> **Platform support.** Ankr is developed and tested on Linux. The node, the web UI and the agents run on any Linux; the
> workspace sandbox needs Bubblewrap, which is Linux-only. The deep desktop integration (Agentic Mode as the computer's own mode,
> Super+A from any app, push-to-talk, and the `desktop` tool that sees and drives your real windows) is built for
> **KDE Plasma 6 on Wayland**, through Cua Driver and Cua's KWin helper. Other Linux desktops (GNOME, other Wayland compositors,
> X11) get Agentic Mode inside the Ankr window, but not the desktop-wide features; driving real windows there is untested.
> **Windows and macOS are not supported yet.** Whether and how they will be is still open, so treat any attempt there as
> experimental. Cua Driver supports them upstream, but Ankr's launcher, sandbox and desktop glue do not.

Replace `README.md:49` with:

> | The desktop | Agentic Mode takes over the screen. On KDE Plasma (Wayland) the `desktop` tool lets agents see and drive your real windows, keys first. Linux only; Windows and macOS are not supported yet. |

In `README.md:99-102`, replace "Everything else runs on any Linux." with:

> Everything else runs on any Linux. Windows and macOS are not supported yet (see Platform support).

Begin `README.md:204` with:

> On KDE Plasma (Wayland) with the KWin helper, the agents' `desktop` tool …

## 7. Mode priority: Agentic primary, Desktop fallback (required doc fix)

**Current wording presents the two modes as equals:**

- `README.md:170-172`, heading "Two modes: Desktop and Agentic": "Ankr shows your work in one of two modes. In **Desktop
  Mode** you arrange chats and workers in panes. In **Agentic Mode** the conversation has the screen…" Desktop is listed
  *first*, and nothing ranks them.
- The overview (`README.md:44-57`) lists "Multi-pane work" as the first capability and "The desktop / Agentic Mode" third, so
  the pane view reads as the primary experience.
- "Why MK2" (`README.md:70-84`) is the only place Agentic Mode is framed as the new thing, and even there it isn't called the
  main target.
- The TOC entry is "Two modes: Desktop and Agentic". Nowhere does the README say Desktop Mode is the fallback.

**Suggested wording.**

Rename the heading to **"Agentic Mode (and Desktop Mode)"**, or keep the anchor and title it "Two modes: Agentic first,
Desktop as fallback". Then open the section with:

> **Agentic Mode is how Ankr is meant to be used, and where development goes first.** The conversation has the screen and the
> agent's work plays out on a stage beside it. **Desktop Mode** (classic panes you arrange yourself) stays as a fallback for
> when you want direct, manual control over several chats and workers at once. It works and is kept working, but new
> features land in Agentic Mode first. Switch with **Super+A** or **Alt+A** …

In the overview table, put the Agentic row first, e.g.:

> | Agentic Mode | The main way to work: the conversation has the screen and the agent's work plays out on a stage beside it. On KDE Plasma (Wayland) it becomes the desktop's own mode and agents can drive your real windows. |
> | Multi-pane work | Desktop Mode, the fallback: chats and workers side by side in panes you arrange yourself. The lead hands parts of a job to subagents … |

In "Why MK2" (`:76`), start the first bullet with "**Agentic Mode, the primary way to use Ankr.**"

## Prioritized fix list

1. **Choose the public host and fix the clone URL** (`README.md:64`). Then add `repository`/`homepage`/`bugs` to `package.json`.
   (Blocks public use: the current URL needs sign-in.)
2. **Fix the date-dependent `memflow` assertion** (`tests/memflow.test.mjs:172,183`: use `steps: 40`, or assert on
   `/at most 25 steps/`), so `npm test` is green on every day. A contributor following Contributing hits it on the 25th.
3. **Required doc fix: platform scope (§6).** Add a "Platform support" block: desktop integration is KDE Plasma 6 on Wayland
   (Cua Driver, KWin helper, Super+A, push-to-talk), the rest runs on any Linux, and Windows/macOS are not supported yet, still
   open. Tighten `README.md:49`, `:99-102` and `:204` as suggested.
4. **Required doc fix: mode priority (§7).** State that Agentic Mode is the primary target and Desktop Mode the fallback
   (heading `:170`, opening paragraph `:172`, overview table order `:44-57`, Why MK2 `:76`).
5. **`.gitignore` additions (§5), proposed:** first `*.tgz` (the README's backup command drops a tarball full of tokens into
   the current folder), `/.ankr/` `/ankr/` `/node.json`, `.claude/settings.local.json` `CLAUDE.local.md`, `*.pem` `*.key`
   `.npmrc`. Then the hygiene entries (`*.bak/*.orig/*.rej/*.tmp`, OS variants, `result*`, `.direnv/`, `coverage/`).
6. **Commit the working tree as one change**, untracked `server/notices.ts`, `src/components/Inbox.tsx` and
   `tests/proactive.test.mjs` included (the modified files need them to build).
7. **Document push-to-talk** (the Copilot key / "Ankr: Push to talk (hold)" in System Settings → Shortcuts) in README Voice and Keys.
   Say it is KDE-only.
8. Decide whether NInfer/Strata/Basalt are public. If they are, link them; if not, say they're optional and private.
9. Nits: README `:517` NetBird → generic VPN wording; swap `100.101.102.103`/`ninfer-3090` for `192.0.2.10`/`gpu-engine`; optionally
   replace the real CPU string in the two Basalt fixtures; add `license` to `desktop/package.json`; have
   `tests/workers.test.mjs:87` write its `mode` file to a temp dir instead of the tracked `tests/fakebin/mode`.

No secrets or personal data were found in history or in the working tree, so no history rewrite is needed.
