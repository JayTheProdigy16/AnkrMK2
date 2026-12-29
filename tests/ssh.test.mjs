// ssh_command: a stand-in `ssh` whose background child keeps the output pipes open, as the shared
// connection (ControlPersist) does while a remote command is still running. The tool must answer
// once ssh itself exits, and after a timeout, instead of waiting for pipes that never close.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'ankr-ssh-'));
writeFileSync(join(dir, 'node.json'), JSON.stringify({ ssh: { hosts: { box: { host: '192.0.2.1', user: 'me' } } } }));
process.env.ANKR_CONFIG = join(dir, 'node.json');
const bin = join(dir, 'bin');
await import('node:fs').then((fs) => fs.mkdirSync(bin));
// The last argument is the remote command: "quick" exits at once, "hang" waits until killed.
writeFileSync(join(bin, 'ssh'), `#!/bin/sh
for a; do cmd=$a; done
sleep 4 &
echo "ran $cmd"
[ "$cmd" = hang ] && exec sleep 30
exit 3
`);
chmodSync(join(bin, 'ssh'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { sshCommand } = await import(new URL('../server/ssh.ts', import.meta.url).pathname);
let checks = 0;

let t = Date.now();
const quick = await sshCommand({ host: 'box', command: 'quick' }, new AbortController().signal);
assert.match(quick, /^exit 3\nran quick/);
assert.ok(Date.now() - t < 2500, `answered ${Date.now() - t} ms after start, not when the pipes closed`); checks++;

t = Date.now();
const hung = await sshCommand({ host: 'box', command: 'hang', timeout: 1 }, new AbortController().signal);
assert.match(hung, /ran hang/);
assert.match(hung, /killed after 1s/);
assert.match(hung, /may still be running on box/);
assert.ok(Date.now() - t < 3500, `a timed-out command answered after ${Date.now() - t} ms`); checks++;

const stop = new AbortController();
t = Date.now();
const stopped = sshCommand({ host: 'box', command: 'hang', timeout: 60 }, stop.signal);
setTimeout(() => stop.abort(), 300);
assert.match(await stopped, /ran hang/);
assert.ok(Date.now() - t < 2500, 'a stopped run answers at once'); checks++;

console.log(`ssh: ${checks} checks passed`);
