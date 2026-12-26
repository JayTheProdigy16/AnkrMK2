/** Shared wire types between ankrd (server/) and the UI (src/). Type-only: no runtime code here. */

export type EngineKind = 'llamacpp' | 'strata' | 'ninfer' | 'basalt' | 'openai';
export type Priority = 'interactive' | 'subagent' | 'background';

export interface EngineConfig {
  id: string;
  url: string;
  kind?: EngineKind | 'auto';
  label?: string;
  apiKey?: string;
  /** Read the API key from this environment variable instead of storing it in the config file. */
  apiKeyEnv?: string;
  /** Hard cap on concurrent requests Ankr sends, below whatever the engine reports. */
  maxConcurrency?: number;
  /** Which jobs may be routed here when the caller says "auto". Default: all. */
  roles?: Priority[];
  /** Set when found by port scan rather than listed in the config. */
  discovered?: boolean;
  /**
   * How tools reach the model. native (default): OpenAI `tools`. prompt: tools described in the
   * system prompt and <tool_call> blocks parsed from the text, for servers without a tool-call
   * parser. Native switches to prompt by itself if the server rejects `tools`.
   */
  toolMode?: 'native' | 'prompt';
  /** Whether the model takes pictures (window screenshots in tool results). Default: asked of the
   *  server (/v1/models input_modalities, /health images, llama.cpp /props modalities). */
  vision?: boolean;
  /**
   * Seconds to wait for the first streamed data (queueing inside the engine plus prefill) before
   * the request counts as stalled. Default 900; 0 disables. Raise it for very slow prefill.
   */
  firstChunkTimeoutS?: number;
  /** Seconds of silence mid-stream before the stream counts as stalled. Default 120; 0 disables. */
  idleTimeoutS?: number;
  /** Basalt: subscribe to its state stream (/api/state/stream) for instant updates. Default true; polling covers gaps. */
  stream?: boolean;
}

export type EngineState = 'up' | 'loading' | 'down' | 'auth';

export interface EngineStatus {
  id: string;
  kind: EngineKind;
  url: string;
  label: string;
  state: EngineState;
  error?: string;
  /** Short human note, e.g. "model unloaded — loads on first request". */
  note?: string;
  discovered: boolean;
  model?: string;
  models: string[];
  ctx?: number;
  version?: string;
  /** Engine-reported lanes: total parallel requests it serves, how many are busy, how many wait inside it. */
  slots: { total: number; busy: number; queued: number };
  /** Effective number of requests Ankr will run here at once. */
  limit: number;
  /** KV cache fill, 0..1, when the engine reports it. */
  kv?: number;
  /** Decode tokens/s over the last few seconds (Ankr's own traffic). */
  tps: number;
  /** Engine-reported prefill tokens/s while a prompt is being read (Basalt). */
  prefillTps?: number;
  /** One engine-specific line, e.g. Basalt's quant, expert residency and draft acceptance. */
  detail?: string;
  latencyMs?: number;
  /** Processes serving this engine (listener + children) and the GPUs they hold memory on. */
  pids: number[];
  gpus: string[];
  vramMiB: number;
  roles: Priority[];
  /** When the engine started serving a different model than before (models swapped on its port). */
  modelSince?: number;
  /** What the engine reports about itself beyond lanes and load (NInfer, Basalt); fields it lacks are absent. */
  telemetry?: EngineTelemetry;
}

/** One GPU as the engine reports it (not necessarily on this host). */
export interface EngineGpu {
  /** The engine's device index or name ("0", "1"). */
  id: string;
  name?: string;
  util?: number;          // %
  memUsedMiB?: number;    // whole card, all processes
  memTotalMiB?: number;
  tempC?: number;
  powerW?: number;
  powerLimitW?: number;
  smClockMHz?: number;
  memClockMHz?: number;
}

/** A finished request, as the engine recorded it (newest first). */
export interface EngineRequest {
  id?: string;
  /** Epoch ms it started. */
  at?: number;
  slot?: number;
  prompt?: number;
  /** Prompt tokens reused from the prefix cache. */
  cached?: number;
  generated?: number;
  ttftS?: number;
  decodeTps?: number;
  durationS?: number;
  finish?: string;
}

/**
 * Engine-measured telemetry, normalized across engines. Rates are the engine's own (all clients),
 * counters are since the engine started. Every field is optional: older builds report less.
 */
export interface EngineTelemetry {
  /** When it was last read (epoch ms), and how: polled, or pushed by the engine's state stream. */
  at: number;
  source: 'poll' | 'stream';
  gpus?: EngineGpu[];
  host?: { cpu?: number; ramUsedMiB?: number; ramTotalMiB?: number };
  /** Live rates, tokens/s: prompt read (prefill) and generation (decode), engine-wide. */
  prefillTps?: number;
  decodeTps?: number;
  /** Best rates the engine has seen (Basalt). */
  best?: { prefillTps?: number; decodeTps?: number };
  /** Speculative decoding: draft tokens offered and accepted; rate = accepted / offered. */
  draft?: { offered: number; accepted: number; rate: number };
  /** Prefix cache: prompt tokens reused instead of recomputed, of all prompt tokens. */
  cache?: { hitTokens: number; promptTokens: number; rate: number };
  /** Request counters. failed/rejected/cancelled/recoveries are the ones to watch; pressure: context-cache evictions/degradations (NInfer). */
  counters?: { requests?: number; failed?: number; rejected?: number; cancelled?: number; recoveries?: number; preemptions?: number; pressure?: number };
  /** The scheduler now: requests waiting for a lane, reading their prompt, generating; queue depth; rows per decode step. */
  sched?: { waiting?: number; prefilling?: number; decoding?: number; queueDepth?: number; decodeBatch?: number };
  recent?: EngineRequest[];
  /** Rolling rates for sparklines, oldest first (one sample per second on Basalt, per poll on NInfer). */
  history?: { prefill: number[]; decode: number[] };
  /** Since the engine (or its counters) started. */
  totals?: { since?: number; requests?: number; promptTokens?: number; cachedTokens?: number; generatedTokens?: number; prefillS?: number; decodeS?: number };
}

export interface GpuProc { pid: number; name: string; memMiB: number; engine?: string }

export interface GpuInfo {
  id: string;            // "nvidia:0", "amd:card2"
  vendor: 'nvidia' | 'amd';
  name: string;
  memUsedMiB: number;
  memTotalMiB: number;
  util: number;          // %
  tempC?: number;
  powerW?: number;
  /** Integrated GPU sharing system RAM (memory figures are the GTT pool). */
  shared?: boolean;
  procs: GpuProc[];
  /** Busy with work that is not one of Ankr's engines (a game, a render, someone else's model). */
  foreign: boolean;
}

export interface HostInfo {
  at: number;
  cpu: { model: string; threads: number; util: number; load1: number };
  ram: { totalMiB: number; availMiB: number; swapUsedMiB: number };
  gpus: GpuInfo[];
  /** Real filesystems (one per device), sampled every 30 s. */
  disks?: DiskInfo[];
}

export interface DiskInfo { mount: string; fs: string; totalGiB: number; usedGiB: number; usedPct: number }

export interface JobInfo {
  id: string;
  paneId?: string;
  title?: string;
  priority: Priority;
  engineId?: string;
  model?: string;
  state: 'queued' | 'running';
  /** It asked for a pool of engines (routing) but none was up, so it went to another engine. */
  fallback?: boolean;
  /** Its pool was busy, so it went to an idle engine outside the pool (routing spread). */
  spread?: boolean;
  /** Why a queued job is held back. */
  reason?: string;
  position?: number;
  enqueuedAt: number;
  startedAt?: number;
  tokens: number;
}

export interface Policy {
  /** Max requests Ankr runs at once, all engines together. */
  maxActive: number;
  /** Max concurrent subagent + background requests. */
  maxSubagents: number;
  /** Lanes per engine kept free for interactive requests (the chat you are typing in): subagent and
   *  background work fills an engine only up to its limit minus this. Never more than limit − 1. Default 1. */
  interactiveReserve?: number;
  /** Hold non-interactive work while a GPU an engine uses is busy with something else. */
  yieldToForeign: boolean;
  /** Treat a GPU as busy above this utilisation %. */
  gpuBusyPct: number;
  /** Hold non-interactive work when available RAM drops below this %. */
  ramFloorPct: number;
  /** Hold non-interactive work while CPU utilisation is above this %. */
  cpuBusyPct: number;
  /** The heartbeat reports a disk this full or fuller (no model call until it trips). Default 90. */
  diskWarnPct?: number;
}

export interface Snapshot {
  host: HostInfo | null;
  engines: EngineStatus[];
  jobs: JobInfo[];
  policy: Policy;
  /** Global reasons non-interactive work is currently held (empty = clear). */
  pressure: string[];
}

/** Events on POST /api/chat's SSE stream. */
export type ChatEvent =
  | { type: 'queued'; position: number; reason?: string }
  | { type: 'start'; engine: string; model?: string }
  | { type: 'token'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'done'; tokens: number; ms: number }
  | { type: 'error'; message: string };

export interface ToolCallMsg { id: string; type: 'function'; function: { name: string; arguments: string } }

/** OpenAI chat message, including tool calls and tool results. */
export type Turn =
  | { role: 'system' | 'user'; content: string }
  /** reasoning: the model's thinking on this turn, kept so engines that take it back (NInfer) see it again. */
  | { role: 'assistant'; content: string; tool_calls?: ToolCallMsg[]; reasoning?: string }
  | { role: 'tool'; content: string; tool_call_id: string };

export interface ChatRequest {
  messages: Turn[];
  /** OpenAI tool definitions, passed straight to the engine. */
  tools?: unknown[];
  priority?: Priority;
  engine?: string; // engine id or 'auto'
  /** Engines this request should run on, most preferred first (routing: pilot / capable / light).
   *  It waits for one of them while they are busy; only when none is up does it use any engine. */
  pool?: string[];
  /** With pool: never use another engine, even when none of the pool is up (routing.fallback false). */
  poolStrict?: boolean;
  /** With pool: when every engine in it is busy, an engine outside it that is completely idle may take
   *  the job instead (a self-hosted engine splits its speed across parallel requests). */
  spread?: boolean;
  /** The engine this request's conversation already runs on (its prefix cache, and its model, are
   *  there). Used whenever it is up, even if that means waiting for it; pool and spread apply only
   *  when it is down or benched (then the conversation moves for good). */
  prefer?: string;
  paneId?: string;
  title?: string;
  maxTokens?: number;
  temperature?: number;
  /** 'off' asks the chat template to skip reasoning (Qwen-style enable_thinking), e.g. for summaries. */
  thinking?: 'off';
  /** Cap on reasoning tokens for this turn (sent as thinking_budget, to NInfer engines only). */
  thinkingBudget?: number;
  /** How hard the model should think, for engines that take OpenAI's reasoning_effort (those that
   *  list supported efforts in /v1/models). Other engines never get the field. */
  effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  /** Engines serving the same model (as detected) are interchangeable for this request: after a short
   *  wait it may move to an idle one outside its pool, and busy-pool work may spread to one at once.
   *  Never across different models. */
  pooled?: boolean;
}

/** Edits to existing notes include the exact version displayed when editing began. */
export type MemoryChange =
  | { action: 'create' | 'append'; path: string; text: string }
  | { action: 'update'; path: string; original: string; text: string }
  | { action: 'delete'; path: string; original: string };

/** WebSocket protocol on /api/ws: one connection per UI per node, multiplexing everything. */
export type ClientMsg =
  | { t: 'hello'; token?: string }
  | { t: 'chat'; id: string; req: ChatRequest }
  | { t: 'cancel'; id: string }
  | { t: 'policy'; patch: Partial<Policy> }
  | { t: 'run'; req: RunRequest }
  | { t: 'stop'; runId: string }
  | { t: 'control'; runId: string; action: 'pause' | 'resume' | 'priority'; priority?: number }
  /** Add direction to a running agent without stopping it. Answered with { t: 'steer', id, ok }. */
  | { t: 'steer'; id: string; runId: string; message: string }
  /** After reconnecting: replay events past `seen` for each run this UI follows. */
  | { t: 'resume'; runs: Record<string, number> }
  /** Answer an agent's question. Answered with { t: 'answer', id, ok }. Empty answer = "use your judgment". */
  | { t: 'answer'; id: string; runId: string; questionId: string; answer: string }
  /** The user deleted a chat: drop its history and task list on the node. */
  | { t: 'forget'; threadId: string; workspace?: string }
  /** Artifacts pane: list a workspace's files, or read one. */
  | { t: 'files'; id: string; workspace: string }
  | { t: 'file'; id: string; workspace: string; path: string }
  /** A memory command (/memory, /compact, /dream, /dream-log, /dream-restore, /dream-prompt). Answered with { t: 'memory', id, text | error }. */
  | { t: 'memory'; id: string; op: string; arg?: string; threadId?: string }
  /** Fetch a run's events to show its conversation again (e.g. a finished subagent). */
  | { t: 'runlog'; id: string; runId: string }
  /** After connecting: the current task lists of these chats. Answered with { t: 'tasksFor', id, lists }. */
  | { t: 'getTasks'; id: string; chats: { threadId: string; workspace: string }[] }
  /** Memory pane: list files and versions, read a file, show a version's diff, restore to before a version. */
  | { t: 'mem'; id: string; op: 'browse' | 'view' | 'diff' | 'restore'; arg?: string }
  | { t: 'mem'; id: string; op: 'change'; change: MemoryChange }
  /** Scheduled jobs from the sidebar: pause, resume, run now, delete. Answered with { t: 'schedOp', id, ok, error? }. */
  | { t: 'schedOp'; id: string; op: 'pause' | 'resume' | 'run' | 'delete'; jobId: string }
  /** Agentic Mode and the node's own desktop (desktop.ts): its windows, their pictures, bringing one
   *  forward or onto the stage, and giving staged windows back. For stage, `rect` is the stage's
   *  frame in the UI's viewport (CSS px) and `view` the viewport's size, mapped onto the screen by
   *  Ankr's own window (without `view`, `rect` is in desktop coordinates). `mode` reports the UI's
   *  mode; `presented` answers a 'present' (ref) once the window is placed (ok) or was declined. */
  | { t: 'desktop'; id: string; op: 'windows' | 'shot' | 'screen' | 'front' | 'stage' | 'restore' | 'mode' | 'presented'; pid?: number; window?: number; max?: number; rect?: { x: number; y: number; w: number; h: number }; view?: { w: number; h: number }; activate?: boolean; mode?: 'agentic' | 'desktop'; ref?: string; ok?: boolean; error?: string }
  /** Dictation: a WAV clip (base64) for the node's Whisper server, and what it is for (final when
   *  unset; see ClipKind). Answered with { t: 'transcribe', id, text | error }. With cancel, the
   *  clip of that id is no longer wanted (no answer comes). */
  | { t: 'transcribe'; id: string; audio?: string; kind?: 'final' | 'early' | 'partial'; cancel?: boolean }
  /** Mark notices read: these ids, everything about a chat, or all of them. Every window's inbox follows. */
  | { t: 'noticeRead'; ids?: string[]; threadId?: string; all?: boolean }
  /** Is someone at this window (visible, with input lately)? Decides "away" pushes to the phone. */
  | { t: 'presence'; active: boolean };

export type ServerMsg =
  /** `ui`: the UI build this node serves (see uiBuild in index.ts). */
  | { t: 'ready'; node: { name: string; hostname: string; platform: string; version: string; ui?: string; capabilities: string[] } }
  | { t: 'snap'; snap: Snapshot }
  | { t: 'chat'; id: string; ev: ChatEvent }
  /** `seq` is the event's index in the run, for resume. */
  | { t: 'run'; runId: string; seq: number; ev: RunEvent }
  /** ok: false means the run had already finished: send the message as a new run instead. */
  | { t: 'steer'; id: string; ok: boolean }
  /** ok: false means the question was already answered, or the run ended. */
  | { t: 'answer'; id: string; ok: boolean }
  | { t: 'files'; id: string; files?: FileEntry[]; error?: string }
  | { t: 'file'; id: string; file?: FileContent; error?: string }
  | { t: 'memory'; id: string; text?: string; error?: string }
  /** A run's events (a subagent's conversation), from memory or its saved log. `seq`: events the node holds, for following a live run on. */
  | { t: 'runlog'; id: string; events?: RunEvent[]; title?: string; live?: boolean; seq?: number; error?: string }
  /** A chat's task list changed (sent to every window, whichever run changed it), or the lists asked for with getTasks. */
  | { t: 'tasks'; threadId: string; tasks: Task[] }
  | { t: 'tasksFor'; id: string; lists: Record<string, Task[]> }
  /** All scheduled jobs (on connect and whenever they change). */
  | { t: 'schedules'; jobs: Job[] }
  /** A scheduled run started (follow it by runId) / finished (notify, mark unread). */
  | { t: 'schedRun'; job: Job; run: JobRun }
  | { t: 'schedDone'; job: Job; run: JobRun }
  | { t: 'schedOp'; id: string; ok: boolean; error?: string }
  | { t: 'mem'; id: string; data?: unknown; error?: string }
  | { t: 'desktop'; id: string; ok: boolean; windows?: DesktopWindow[]; image?: string; error?: string }
  | { t: 'transcribe'; id: string; text?: string; error?: string }
  /** An agent's speak tool: say this (the window's speech voices) or play this audio. */
  | { t: 'speak'; text?: string; voice?: string; audio?: { format: 'wav' | 'pcm'; data: string } }
  /** Where the user watches the agent's computer use: Agentic Mode with `window` on its stage, or
   *  out of fullscreen on the real desktop. Answered with a desktop 'presented' whose ref is id. */
  | { t: 'present'; id: string; where: 'stage' | 'desktop'; window?: DesktopWindow; activate?: boolean }
  /** The inbox (newest last): on connect and whenever read state changes. */
  | { t: 'notices'; items: Notice[] }
  /** One new notice, live: windows alert (toast, popup) only for these. */
  | { t: 'notice'; item: Notice }
  | { t: 'error'; message: string };

/** A real window on the desktop the node owns (desktop.ts). */
export interface DesktopConfig {
  /** Path to cua-driver. Default: $ANKR_CUA_DRIVER, else `cua-driver` on PATH. */
  driver?: string;
  /** Use the driver's native Wayland backend (default true under Wayland). */
  wayland?: boolean;
  /** Windows of these apps are left off the shelf (Ankr's own window always is). */
  hideApps?: string[];
  /** How agents see windows: measure with scripts/aim-bench.mjs. */
  view?: DesktopViewConfig;
}

export interface DesktopViewConfig {
  /** Long edge of a window screenshot, px (default 960). Bigger reads small controls better; each costs every request time. */
  px?: number;
  /** How x/y are given: "pixels" of the screenshot (default), or "norm1000": 0–1000 across its width and down its height, as many vision models were trained. */
  coords?: 'pixels' | 'norm1000';
}

export interface DesktopWindow {
  /** "pid:window_id", stable while the window lives. */
  key: string;
  pid: number;
  id: number;
  title: string;
  app: string;
  x: number; y: number; w: number; h: number;
  z: number | null;
  onScreen: boolean;
}

export interface FileEntry { path: string; size: number; mtime: number }
/** Text files come as `text`, images as a data URL; anything else only as metadata. */
export interface FileContent { path: string; size: number; mime: string; text?: string; dataUrl?: string; truncated?: boolean }

/**
 * An agent run: the node loops model turn → tool calls → model turn until the model answers
 * without tools. Runs live on the node, so they keep going when the UI disconnects.
 */
export interface RunRequest {
  /** Client-chosen id, so the UI can route events before the node acknowledges. */
  runId: string;
  /** Conversation the run continues. The node keeps the history, so the UI sends only the new message. */
  threadId: string;
  /** Workspace name: its folder is where file and command tools work. */
  workspace: string;
  message: string;
  title?: string;
  priority?: Priority;
  /** When this request must be finished (ms since epoch). Also read from the message itself
   *  ("time budget: 10 minutes", "deadline 14:30", "ending at <ISO time>"). */
  deadline?: number;
  offline?: boolean;
  deliverables?: string[];
  resumeWorker?: string;
  workerEvidence?: string;
}

export interface WorkerResult {
  status: 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled' | 'interrupted';
  summary: string;
  findings: string[];
  filesChanged: string[];
  checksPerformed: string[];
  unresolved: string[];
  nextSteps: string[];
  elapsedMs: number;
  tokensUsed: number;
}

export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked' | 'failed';
/** One item of the orchestrator's task list (set_tasks / update_task), shown in the tasks pane. */
/** `runId`: the subagent working on it, so the task list can open its conversation. */
export interface Task {
  id: string; title: string; status: TaskStatus; note?: string; runId?: string;
  /** Ids of tasks that must be done before this one can start. */
  after?: string[];
  priority?: number;
  /** When it was added and last changed (ms). */
  created?: number;
  updated?: number;
}

export interface RunMetrics {
  started: number; turns: number; prompt: number; cached: number; output: number;
  queueMs: number; firstTokenMs: number; generationMs: number; migrations: number;
  migrationUncached?: number; migrationFirstTokenMs?: number;
  failures: number; tools: number; redundant: number; idle: number; engine: string;
  firstEditMs?: number; firstCheckMs?: number; firstArtifactMs?: number;
}
export type RunEvent =
  | { type: 'metrics'; runId: string; kind: string; stats: RunMetrics }
  | { type: 'handoff'; result: WorkerResult }
  | { type: 'workerState'; state: 'paused' | 'queued' | 'running'; priority: number }
  | { type: 'queued'; position: number; reason?: string }
  | { type: 'start'; engine: string; model?: string }
  | { type: 'token'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; callId: string; name: string; args: string; state: 'running' }
  | { type: 'tool'; callId: string; name: string; args: string; state: 'done' | 'error'; result: string; ms: number }
  /** A subagent started; its own events arrive under `runId`. */
  | { type: 'spawn'; runId: string; title: string; task: string; callId?: string; background?: boolean; profile?: string; deadline?: number }
  | { type: 'report'; title: string; markdown: string }
  /** Older history is being summarized to fit the context window. */
  /** The orchestrator's task list changed (the whole list). */
  | { type: 'tasks'; tasks: Task[] }
  /** QC: a reviewer is checking this (sub)agent's answer against its task. */
  | { type: 'review'; state: 'running' }
  | { type: 'review'; state: 'done'; verdict: 'accept' | 'revise' | 'error'; notes: string; round: number }
  /** Something the user should know about the run that isn't an error (e.g. an output cut-off retried). */
  | { type: 'notice'; text: string }
  /** Live output of a running command (run_command, ssh_command), in batches. */
  | { type: 'toolOutput'; callId: string; text: string }
  /** The agent answered but stays open, waiting on background subagents (messages still reach it). */
  | { type: 'waiting'; text: string }
  /** The agent asked the user something (ask_user) and is waiting for the answer. */
  /** `waiting`: how many more questions in this chat are queued behind this one. */
  | { type: 'question'; id: string; question: string; options?: string[]; multiSelect?: boolean; context?: string; waiting?: number }
  /** The question was answered (skipped: the user left it to the agent's judgment). */
  | { type: 'answered'; id: string; answer: string; skipped?: boolean }
  /** Messages the user sent mid-run were handed to the agent. */
  | { type: 'steered'; count: number; skipped: number }
  | { type: 'compacting'; reason: 'threshold' | 'overflow' | 'manual' }
  | { type: 'compacted'; summarized: number; kept: number; tokensBefore: number; tokensAfter: number; error?: string }
  /** Local-model tokens for this request so far (the run, its subagents and reviewers): sent (prompt
   *  tokens over all model calls; each call re-sends the conversation), cached (the part of those the
   *  engine reused from its KV cache), received (generated), ms since it started, and the highest
   *  tokens/second in any one second. */
  | { type: 'usage'; sent: number; received: number; ms: number; peak: number; cached: number }
  | { type: 'done'; text: string; turns: number }
  | { type: 'error'; message: string };

// ───────── scheduled work (see schedule.ts) ─────────

export type When =
  | { kind: 'cron'; expr: string }
  | { kind: 'every'; minutes: number }
  | { kind: 'at'; time: number }
  /** Runs only when triggered (POST /api/trigger), never on a clock. */
  | { kind: 'manual' };

export interface JobRun { runId: string; at: number; status: 'running' | 'ok' | 'attention' | 'quiet' | 'error'; summary?: string; catchUp?: boolean }

export interface Job {
  id: string;
  title: string;
  /** What to do each time: written to stand alone, since nobody is watching when it runs. */
  prompt: string;
  when: When;
  /** always: report every run; problems: only when something needs the user ("NOTHING TO REPORT" otherwise). */
  notify: 'always' | 'problems';
  threadId: string;
  workspace: string;
  paused?: boolean;
  createdAt: number;
  /** Next time it is due (ms), or null when it won't run again (a one-off that ran). */
  nextRun: number | null;
  /** The chat it was created from, if any. */
  createdIn?: string;
  /** heartbeat: HEARTBEAT.md's standing checks. checkin: Ankr looks for something worth bringing up (proactive.checkInMin). */
  builtin?: 'heartbeat' | 'checkin';
  /** chat: each report is posted into the chat the job was created in (createdIn), as Ankr's message
   *  (reminders, follow-ups). Unset: reports stay in the job's own chat under Scheduled. */
  deliver?: 'chat';
  /** Triggered prompts waiting for the current run to finish (kept across restarts: at-least-once). */
  queue?: string[];
  /** Heartbeat: which checks were failing when last reported, and when (to report changes, not repeats). */
  alertKey?: string;
  alertAt?: number;
  /** Recent runs, newest last. */
  runs: JobRun[];
}

// ───────── the inbox (see notices.ts) ─────────

/** Something Ankr told the user. Kept on the node, so every window shows the same inbox and read state. */
export interface Notice {
  id: string;
  at: number;
  /** message: Ankr started (or continued) a conversation on its own. result: a scheduled or triggered
   *  run's report. question: an agent is waiting for an answer. alert: about the node itself. */
  kind: 'message' | 'result' | 'question' | 'alert';
  title: string;
  /** A preview, plain text. */
  body: string;
  urgent?: boolean;
  /** The chat it is about: opening the notice opens it. */
  threadId?: string;
  jobId?: string;
  /** What it came from: "Check-in", a job's title, a chat's title. */
  source?: string;
  /** message: what Ankr wrote in full, the chat's title and workspace, and whether it started that chat. */
  text?: string;
  chat?: string;
  workspace?: string;
  fresh?: boolean;
  /** When the user read it (in any window). */
  read?: number;
  /** Arrived in quiet hours: pushed in the digest when they end, unless read by then. */
  held?: boolean;
}
