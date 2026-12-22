/** Linux /proc helpers: who listens on a port, process trees, names. All best-effort and read-only. */
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

const read = (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };

export function procName(pid: number): string {
  const cmd = read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
  if (cmd.length) {
    const exe = cmd[0].split('/').pop() ?? cmd[0];
    // Interpreters: show the script instead (python3 server.py → server.py).
    if (/^(python[\d.]*|node|bun|deno|sh|bash)$/.test(exe) && cmd[1]) {
      const script = cmd.slice(1).find((a) => !a.startsWith('-'));
      if (script) return `${exe} ${script.split('/').pop()}`;
    }
    return exe;
  }
  return read(`/proc/${pid}/comm`).trim() || String(pid);
}

function listenInodes(port: number): Set<string> {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const out = new Set<string>();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of read(f).split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length > 9 && c[1].endsWith(`:${hex}`) && c[3] === '0A') out.add(c[9]);
    }
  }
  return out;
}

const pids = () => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);

/** PID listening on a local TCP port (own-user processes only; others' fds are unreadable). */
export function pidForPort(port: number): number | null {
  const inodes = listenInodes(port);
  if (!inodes.size) return null;
  for (const pid of pids()) {
    let fds: string[];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        const m = readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/);
        if (m && inodes.has(m[1])) return pid;
      } catch { /* fd closed mid-scan */ }
    }
  }
  return null;
}

/** pid plus all its descendants (engines like Strata run the model in a child process). */
export function withDescendants(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const pid of pids()) {
    const stat = read(`/proc/${pid}/stat`);
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid)!.push(pid);
  }
  const out: number[] = [];
  const walk = (p: number) => { out.push(p); for (const c of children.get(p) ?? []) walk(c); };
  walk(root);
  return out;
}

/** Command lines that identify an inference server, whatever port it picked. */
const ENGINE_CMD = /ninfer|basalt|llama-server|llama_server|strata|vllm|sglang|ollama|koboldcpp|tabbyapi|lmdeploy|mlc_llm/i;

/**
 * Local TCP listeners owned by processes that look like inference servers. One pass over
 * /proc: listening sockets → inode → owning pid → command line.
 */
export function engineListeners(): { port: number; pid: number; cmd: string }[] {
  const byInode = new Map<string, number>();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of read(f).split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length > 9 && c[3] === '0A') byInode.set(c[9], parseInt(c[1].split(':').pop()!, 16));
    }
  }
  const out: { port: number; pid: number; cmd: string }[] = [];
  const seen = new Set<number>();
  for (const pid of pids()) {
    const cmd = read(`/proc/${pid}/cmdline`).split('\0').join(' ').trim();
    if (!ENGINE_CMD.test(cmd)) continue;
    let fds: string[];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        const m = readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/);
        const port = m && byInode.get(m[1]);
        if (port && !seen.has(port)) { seen.add(port); out.push({ port, pid, cmd }); }
      } catch { /* fd closed mid-scan */ }
    }
  }
  return out;
}
