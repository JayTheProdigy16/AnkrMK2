/**
 * ssh_command: agents run commands on machines the user listed in node.json under "ssh.hosts".
 * It is the one deliberate way past the "no LAN, no Tailscale" rule the other tools enforce, so it
 * only reaches listed hosts, by alias. It runs outside the sandbox, as the user, with their keys
 * and ssh-agent; there is no per-command approval (the user chose the allowlist as the guard).
 *
 *   "ssh": { "hosts": {
 *     "homelab": { "host": "100.101.102.103", "user": "admin", "note": "Ubuntu 24.04, docker, media server" },
 *     "laptop": "me@laptop.tailnet.ts.net:22"
 *   } }
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_PATH } from './config.ts';
import { Output } from './tools.ts';

export interface SshHost { host: string; user?: string; port?: number; identityFile?: string; note?: string }

let cache: { mtime: number; hosts: Record<string, SshHost> } | null = null;

/** Configured hosts by alias. Re-read when node.json changes, so edits apply without a restart. */
export function sshHosts(): Record<string, SshHost> {
  let mtime = 0;
  try { mtime = statSync(CONFIG_PATH).mtimeMs; } catch { return {}; }
  if (cache?.mtime === mtime) return cache.hosts;
  const hosts: Record<string, SshHost> = {};
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))?.ssh?.hosts ?? {};
    for (const [alias, v] of Object.entries<any>(raw)) {
      if (!/^[\w.-]+$/.test(alias)) continue;
      if (typeof v === 'string') {
        const m = v.trim().match(/^(?:([^@\s]+)@)?([^:\s]+)(?::(\d+))?$/);
        if (m) hosts[alias] = { user: m[1], host: m[2], port: m[3] ? Number(m[3]) : undefined };
      } else if (v && typeof v.host === 'string') {
        hosts[alias] = { host: v.host, user: v.user, port: v.port ? Number(v.port) : undefined, identityFile: v.identityFile, note: v.note };
      }
    }
  } catch (e) {
    console.error(`[ankrd] ssh hosts in ${CONFIG_PATH}: ${(e as Error).message}`);
  }
  cache = { mtime, hosts };
  return hosts;
}

/** What an ssh failure (exit 255) means, in words the agent can pass on accurately. */
function diagnose(out: string, alias: string, h: SshHost) {
  const copyId = `ssh-copy-id ${h.port ? `-p ${h.port} ` : ''}${where({ ...h, port: undefined })}`;
  if (/Permission denied|Too many authentication failures|no mutual signature/i.test(out))
    return `ssh reached ${alias} but authentication failed: this node has no key the host accepts. The user can set it up with: ${copyId} (on this node, after creating a key with ssh-keygen if there is none).`;
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(out))
    return `${alias}'s host key does not match the one this node knows. That can mean the machine was reinstalled, or something is intercepting the connection. Do not work around it; tell the user.`;
  if (/Could not resolve hostname|Name or service not known/i.test(out))
    return `the address for ${alias} (${h.host}) does not resolve: wrong name in node.json, or the network (e.g. Tailscale) is down on this node.`;
  if (/Connection refused/i.test(out))
    return `${alias} refused the connection on port ${h.port ?? 22}: the machine is up but no SSH server is listening there (wrong port, or sshd not running).`;
  if (/timed out|No route to host|Network is unreachable/i.test(out))
    return `${alias} could not be reached: the machine is off, asleep, or not on a network this node can reach.`;
  return `ssh could not run the command on ${alias} (exit 255: an ssh error, or the remote command itself exited 255).`;
}

const where = (h: SshHost) => `${h.user ? `${h.user}@` : ''}${h.host}${h.port ? `:${h.port}` : ''}`;

/** The tool definition, listing the hosts so the model knows what it can reach. Null when none are configured. */
export function sshTool() {
  const hosts = sshHosts();
  const names = Object.keys(hosts);
  if (!names.length) return null;
  const list = names.map((n) => `${n} (${where(hosts[n])}${hosts[n].note ? `: ${hosts[n].note}` : ''})`).join('; ');
  return {
    type: 'function',
    function: {
      name: 'ssh_command',
      description: `Run a shell command on another machine over SSH, as the configured user. Real machines, not a sandbox. Hosts: ${list}. Non-interactive (no TTY, no password prompts): use non-interactive flags (apt -y, sudo -n). To write a remote file, pass its content as stdin with a command like "cat > path".`,
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', enum: names, description: 'Host alias' },
          command: { type: 'string', description: 'Shell command, run by the remote login shell' },
          stdin: { type: 'string', description: 'Optional data piped to the command' },
          timeout: { type: 'integer', description: 'Seconds, default 60, max 900' },
        },
        required: ['host', 'command'],
      },
    },
  };
}

/** ssh_fanout: the same command on several hosts at once (offered when there are at least two). */
export function sshFanoutTool() {
  const names = Object.keys(sshHosts());
  if (names.length < 2) return null;
  return {
    type: 'function',
    function: {
      name: 'ssh_fanout',
      description: `Run one shell command on several SSH hosts at once (in parallel) and get each host's result: fleet-wide checks like disk usage, failed services, pending updates or versions, in one step instead of one ssh_command per host. Read-only by default: a command that changes things is refused unless write is true. Hosts: ${names.join(', ')}.`,
      parameters: {
        type: 'object',
        properties: {
          hosts: { type: 'array', items: { type: 'string', enum: names }, description: 'Host aliases; leave out for all of them' },
          command: { type: 'string', description: 'Shell command, run by each remote login shell' },
          write: { type: 'boolean', description: 'Allow a command that changes things on every host. Only when the user asked for that change on all of them.' },
          timeout: { type: 'integer', description: 'Seconds per host, default 60, max 900' },
        },
        required: ['command'],
      },
    },
  };
}

/** Run a command on a configured host. Output like run_command: "exit N" then the combined output. */
export function sshCommand(a: Record<string, any>, signal: AbortSignal, onOutput?: (text: string) => void): Promise<string> {
  const hosts = sshHosts();
  const alias = String(a.host ?? '');
  const h = hosts[alias];
  if (!h) return Promise.reject(new Error(`unknown host "${alias}"; configured: ${Object.keys(hosts).join(', ') || 'none'}`));
  const command = String(a.command ?? '');
  if (!command.trim()) return Promise.reject(new Error('command is required'));
  const timeout = Math.min(Math.max(Number(a.timeout) || 60, 1), 900) * 1000;
  // One shared connection per host for a minute, so a burst of commands doesn't redo the handshake.
  const control = join(homedir(), '.cache', 'ankr', 'ssh');
  mkdirSync(control, { recursive: true, mode: 0o700 });
  const args = [
    '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=15', '-o', 'ControlMaster=auto', '-o', `ControlPath=${control}/%C`, '-o', 'ControlPersist=60',
    ...(h.port ? ['-p', String(h.port)] : []),
    ...(h.identityFile ? ['-i', h.identityFile.replace(/^~(?=\/)/, homedir()), '-o', 'IdentitiesOnly=yes'] : []),
    '--', where({ ...h, port: undefined }), command,
  ];
  const stdin = a.stdin != null ? String(a.stdin) : null;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), LANG: process.env.LANG ?? 'C.UTF-8' };
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  return new Promise((done) => {
    const p = spawn('ssh', args, { env, stdio: [stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = new Output();
    // Bounded (start + rolling end) like run_command; long output is saved to a file by the caller.
    p.stdout!.setEncoding('utf8').on('data', (d: string) => { out.add(d); onOutput?.(d); });
    p.stderr!.setEncoding('utf8').on('data', (d: string) => { out.add(d); onOutput?.(d); });
    if (stdin != null) { p.stdin!.on('error', () => {}); p.stdin!.end(stdin); }
    const kill = () => { try { p.kill('SIGKILL'); } catch { /* gone */ } };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; kill(); out.add(`\n[killed after ${timeout / 1000}s]`); }, timeout);
    signal.addEventListener('abort', kill, { once: true });
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      const body = out.text();
      // 255 is ssh's own failure (connection, auth), not the remote command's.
      const hint = code === 255 ? `\n[${diagnose(body, alias, h)}]` : '';
      const left = timedOut ? `\n[the remote command may still be running on ${alias}: ssh without a terminal does not stop it. Bound waits with \`timeout\` or counts.]` : '';
      done(`exit ${code ?? 'killed'}\n${body.trimEnd() || '(no output)'}${hint}${left}`);
    };
    p.on('close', (code) => finish(code));
    // The shared connection (ControlPersist) runs in the background with this ssh's output pipes,
    // and keeps them open while the remote command lives: after a timeout 'close' could wait
    // forever, and the run with it. Half a second after ssh itself exits, the answer is what came.
    p.on('exit', (code) => setTimeout(() => {
      if (finished) return;
      p.stdout?.destroy();
      p.stderr?.destroy();
      finish(code);
    }, 500).unref());
    p.on('error', (e) => { if (finished) return; finished = true; clearTimeout(timer); signal.removeEventListener('abort', kill); done(`failed to start ssh: ${e.message}`); });
  });
}
