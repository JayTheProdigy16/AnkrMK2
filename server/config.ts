/** Node config: <ANKR_HOME>/node.json (or $ANKR_CONFIG). Created with defaults on first run. */
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, lstatSync, renameSync, copyFileSync, unlinkSync, symlinkSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { EngineConfig, Policy } from './types.ts';
import type { MemoryConfig } from './memory.ts';

/**
 * Engine routing. Each pool lists engines, most preferred first, by id, label, URL or port
 * ("ninfer-main", "GPU box", "8081"). A request waits for its pool while those engines are
 * busy; it uses another engine only when none of them is up. Empty or unset pools: any engine.
 */
export interface Routing {
  /** The orchestrator (the pilot of each chat), including scheduled runs. */
  pilot?: string[];
  /** Capable subagents and QC reviewers. */
  capable?: string[];
  /** Lightweight subagents and background chores (memory summaries, Dream). */
  light?: string[];
  /** Which tier subagents get: "choose" (default): the orchestrator picks per job (light unless it asks for capable); or always "light" / "capable". */
  subagents?: 'choose' | 'light' | 'capable';
  /** false: never leave a pool, even when all its engines are down (wait instead). Default true. */
  fallback?: boolean;
  /** When a subagent's engines are all busy and another engine is completely idle, use the idle one
   *  (self-hosted engines split their speed across parallel requests). "light" (default): only
   *  lightweight work moves (capable work stays on the stronger model); "all": any subagent work; "off".
   *  Engines that serve the same model (as detected from the engines themselves) are interchangeable
   *  unless this is "off" or fallback is false: any tier's work may use an idle one, and a request that
   *  has waited ~10 s for its own engine may move to one. Engines with different models never are. */
  spread?: 'light' | 'all' | 'off';
}

export interface NodeConfig {
  /** Display name for this node in the UI. */
  name: string;
  /** Bind address. Loopback by default; anything else requires a token. */
  host: string;
  port: number;
  token?: string;
  /** Browser origins allowed to call this node (the UI's address). */
  allowOrigins: string[];
  engines: EngineConfig[];
  /** Local ports probed for inference servers that are not listed in `engines`. */
  scanPorts: number[];
  policy: Policy;
  /** Where agent workspaces live (one folder per Ankr workspace). Default ~/ankr/workspaces. */
  workspaceRoot?: string;
  /** SearXNG base URL for web_search, or several: later ones are tried when earlier ones fail. Optional:
   *  web_search has its own metasearch (see `search`); a configured SearXNG is merged into it. */
  searxng?: string | string[];
  /** web_search's built-in metasearch: { engines: [...], searxng: "merge" | "fallback" | "off", timeoutS, cacheMin } (all optional; see websearch.ts). */
  search?: import('./websearch.ts').SearchConfig;
  /** Give agent shell commands network access (also exposes this machine's local services to them). */
  commandNetwork?: boolean;
  /** Long-term memory: { "dream": true, "dreamIntervalH": 2, "archive": true } (all optional). */
  memory?: MemoryConfig;
  /** "adaptive" (default): the main agent does focused work (one deliverable, one fix) itself and delegates large independent parts. "strict": it delegates all command, file-writing and SSH work to subagents. "prefer": it may work directly but is told to delegate. */
  delegation?: 'strict' | 'prefer' | 'adaptive';
  performance?: import('./performance.ts').PerformancePolicy;
  /**
   * "off": agent commands run directly on this machine as you (real home, sudo), so they can
   * install software and change system config. Default: a bubblewrap sandbox confined to the workspace.
   */
  sandbox?: 'workspace' | 'off';
  /** Minutes between heartbeat checks (HEARTBEAT.md in ANKR_HOME); 0 turns the heartbeat off. Default 30. */
  heartbeatMin?: number;
  /** Which engines do what (see Routing). Unset: any engine, least busy first. */
  routing?: Routing;
  /** Where notices go beyond Ankr's windows: phone (ntfy), webhook, desktop popups; quiet hours, links (see notify.ts, notices.ts). */
  notify?: import('./notify.ts').NotifyConfig;
  /**
   * Ankr speaking first. checkInMin: minutes between check-ins, where Ankr looks over recent chats and
   * memory for one thing worth bringing up (a follow-up, a reminder, a finding) and starts a chat about
   * it if there is; 0 turns them off. Default 180. maxPerDay: most check-in messages a day (default 3).
   * Check-ins keep to notify.quietHours, or 22:00-08:00 when none are set.
   */
  proactive?: { checkInMin?: number; maxPerDay?: number };
  /** Model thinking (reasoning) per kind of agent: "on" (default) or "off". Off answers sooner and
   *  generates fewer tokens, at some cost to judgment; applies within seconds of editing node.json. */
  thinking?: Partial<Record<'orchestrator' | 'subagent' | 'reviewer', 'on' | 'off'>>;
  /** Shell commands run on events, with the details in ANKR_* environment variables: runEnd (a chat's run finished), toolDone (any tool call finished). */
  hooks?: { runEnd?: string; toolDone?: string };
  /** POST /api/trigger: the bearer token callers must send (generated on first start). */
  triggers?: { token?: string };
  /** External coding agents the orchestrator can hand work to: { claude: {...}, codex: {...} } (see workers.ts). */
  workers?: Record<string, import('./workers.ts').WorkerConfig>;
  /** This node owns a desktop (its display): real windows in Agentic Mode, through Cua Driver (see desktop.ts). */
  /** Speech: whisper-server's address and language for dictation and the transcribe tool (see voice.ts). */
  voice?: import('./voice.ts').VoiceConfig;
  desktop?: import('./types.ts').DesktopConfig & {
    /** Let UIs connected from other machines (with the token) see and move this desktop's windows. Default false. */
    remote?: boolean;
  };
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

export const DEFAULT_POLICY: Policy = {
  maxActive: 8,
  maxSubagents: 6,
  interactiveReserve: 1,
  yieldToForeign: true,
  gpuBusyPct: 70,
  ramFloorPct: 10,
  cpuBusyPct: 90,
  diskWarnPct: 90,
};

/**
 * Everything that makes this node itself lives in one folder: its config, memory, chats, workspaces,
 * the UI's saved workspace and its log. Copy the folder to back Ankr up or move it to another machine.
 * Default ~/ankr; set ANKR_HOME to put it elsewhere.
 */
export const ANKR_HOME = process.env.ANKR_HOME ?? join(homedir(), 'ankr');

export const CONFIG_PATH = process.env.ANKR_CONFIG ?? join(ANKR_HOME, 'node.json');

/** Earlier versions kept the config in ~/.config/ankr: move it home once, leaving a link behind. */
function moveLegacyConfig() {
  const old = join(homedir(), '.config', 'ankr', 'node.json');
  if (process.env.ANKR_CONFIG || existsSync(CONFIG_PATH)) return;
  try { if (lstatSync(old).isSymbolicLink()) return; } catch { return; /* none */ }
  mkdirSync(ANKR_HOME, { recursive: true });
  const move = (from: string, to: string) => {
    try { renameSync(from, to); } catch { copyFileSync(from, to); unlinkSync(from); } // across filesystems
  };
  move(old, CONFIG_PATH);
  chmodSync(CONFIG_PATH, 0o600);
  // Its backups come along too.
  for (const b of readdirSync(dirname(old)).filter((n) => n.startsWith('node.json.bak'))) {
    mkdirSync(join(ANKR_HOME, 'config-backups'), { recursive: true });
    move(join(dirname(old), b), join(ANKR_HOME, 'config-backups', b));
  }
  try { symlinkSync(CONFIG_PATH, old); } catch { /* not fatal */ }
  console.log(`[ankrd] moved the config to ${CONFIG_PATH} (${old} now links to it)`);
}
moveLegacyConfig();

export const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1';

export function loadConfig(): NodeConfig {
  const defaults: NodeConfig = {
    name: hostname(),
    host: '127.0.0.1',
    port: 7420,
    allowOrigins: ['http://127.0.0.1:5173', 'http://localhost:5173'],
    engines: [],
    scanPorts: [...range(8080, 8090), ...range(8000, 8010), 1234, 5000, 5001, 11434, 30000],
    policy: DEFAULT_POLICY,
  };
  let file: Partial<NodeConfig> = {};
  if (existsSync(CONFIG_PATH)) {
    try { file = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); }
    catch (e) { throw new Error(`${CONFIG_PATH}: ${(e as Error).message}`); }
  }
  const cfg: NodeConfig = { ...defaults, ...file, policy: { ...DEFAULT_POLICY, ...file.policy } };
  if (process.env.ANKR_HOST) cfg.host = process.env.ANKR_HOST;
  if (process.env.ANKR_PORT) cfg.port = Number(process.env.ANKR_PORT);
  if (process.env.ANKR_TOKEN) cfg.token = process.env.ANKR_TOKEN;
  cfg.scanPorts = cfg.scanPorts.filter((p) => p !== cfg.port);

  // Reachable from the network → must have a token. Make one rather than refuse to start.
  if (!isLoopback(cfg.host) && !cfg.token) {
    cfg.token = randomBytes(24).toString('base64url');
    saveConfig({ ...file, token: cfg.token });
    console.log(`[ankrd] listening beyond loopback: generated an access token and saved it to ${CONFIG_PATH}`);
  }
  if (!existsSync(CONFIG_PATH)) saveConfig({ name: cfg.name, engines: [], policy: cfg.policy });
  return cfg;
}

export function saveConfig(patch: Partial<NodeConfig>) {
  let cur: Partial<NodeConfig> = {};
  // Only a missing file is a new one. A file that does not parse (a stray comma while the user edits
  // it) must not be replaced by the patch alone: that would drop engines, tokens and keys.
  try { cur = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${CONFIG_PATH} could not be read, so it was left as it is: ${(e as Error).message}`);
  }
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  // Atomic: a crash mid-write must not leave a half file the node can't start from.
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ ...cur, ...patch }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, CONFIG_PATH);
}
