// Dev: UI (vite) + local node (ankrd), rebuilt and restarted whenever server/ changes.
import { spawn, execFile } from 'node:child_process';
import { watch } from 'node:fs';

const bin = (n) => `node_modules/.bin/${n}`;
const log = (tag, color, line) => console.log(`\x1b[${color}m${tag}\x1b[0m ${line}`);
const pipe = (p, tag, color) => {
  const out = (d) => d.toString().split('\n').filter(Boolean).forEach((l) => log(tag, color, l));
  p.stdout.on('data', out);
  p.stderr.on('data', out);
};

const ui = spawn(bin('vite'), [], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FORCE_COLOR: '1' } });
pipe(ui, 'ui   ', '36');

let node = null;
function startNode() {
  const prev = node;
  const launch = () => {
    node = spawn(process.execPath, ['dist-node/ankrd.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
    pipe(node, 'ankrd', '33');
    node.on('exit', (code, sig) => sig !== 'SIGTERM' && log('ankrd', '33', `exited (${code ?? sig})`));
  };
  if (prev && prev.exitCode === null) { prev.once('exit', launch); prev.kill('SIGTERM'); } else launch();
}

let building = false, again = false;
function build() {
  if (building) { again = true; return; }
  building = true;
  execFile(bin('vite'), ['build', '-c', 'vite.node.config.ts', '--logLevel', 'warn', '--bypass-lock'], (err, out, errOut) => {
    building = false;
    if (err) log('build', '90', `failed\n${(errOut || out).trim()}`);
    else { log('build', '90', 'node rebuilt'); startNode(); }
    if (again) { again = false; build(); }
  });
}

build();
let timer;
// Not recursive: Node's recursive watcher on Linux drops events, and server/ is flat.
watch('server', (_, file) => {
  if (!file?.endsWith('.ts')) return;
  clearTimeout(timer);
  timer = setTimeout(build, 150);
});

const stop = () => { ui.kill('SIGTERM'); node?.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
