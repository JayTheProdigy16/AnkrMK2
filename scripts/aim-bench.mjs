#!/usr/bin/env node
/**
 * How well does the desktop tool hit what it aims at? Measures each way of seeing a window
 * (screenshot size, pixel vs 0–1000 coordinates: node.json desktop.view) on pages with known targets, by clicking them for real in a browser window of their own.
 *
 *   node scripts/aim-bench.mjs [--engine http://host:port] [--model name] [--methods a,b,…]
 *                              [--seeds 3] [--targets 10]
 *
 * It opens a Chromium window per page (closed at the end), and moves the real pointer: leave the
 * mouse alone while it runs. Every target on the page ignores clicks except to say, in the window
 * title, which one was hit (or where a click missed), so nothing on the page changes between
 * trials. Results: ~/ankr/aim-bench/<time>.{json,md}.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const { McpStdio } = await import('../server/desktop.ts');

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const ENGINE = arg('engine', 'http://127.0.0.1:8080');
const MODEL = arg('model');
const SEEDS = Number(arg('seeds', 3));
const TARGETS = Number(arg('targets', 10));
const DEBUG = process.argv.includes('--debug');
const node = JSON.parse(readFileSync(join(homedir(), 'ankr', 'node.json'), 'utf8'));
const DRIVER = node.desktop?.driver ?? process.env.ANKR_CUA_DRIVER ?? 'cua-driver';

/** The ways of aiming measured. */
const ALL = {
  'px960':          { px: 960,  coords: 'pixels' },
  'norm960':        { px: 960,  coords: 'norm1000' },
  'px1600':         { px: 1600, coords: 'pixels' },
  'norm1600':       { px: 1600, coords: 'norm1000' },
  'px960+think':    { px: 960,  coords: 'pixels', thinking: true },
};
const METHODS = (arg('methods') ?? Object.keys(ALL).join(',')).split(',').filter((m) => ALL[m]);

// ───────── asking the model ─────────

/** The question for one trial: where the target is, in the method's units. */
function pointPrompt(target, w, h, coords) {
  const units = coords === 'norm1000'
    ? 'x and y from 0 to 1000 (0,0 is the top left corner, 1000,1000 the bottom right)'
    : `pixels of this ${w}x${h} image (0,0 is the top left corner)`;
  return `Where is ${target} in this image? Answer with the point to click on it, its centre, as {"x": X, "y": Y} in ${units}. If it is not in the image, answer {"found": false}.`;
}

/** Ask an OpenAI-compatible vision model for a point. */
async function askPoint(ep, image, prompt) {
  const r = await fetch(`${ep.url.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(60_000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(ep.model ? { model: ep.model } : {}), stream: false, temperature: 0, max_tokens: ep.thinking ? 2048 : 64,
      ...(ep.thinking ? {} : { chat_template_kwargs: { enable_thinking: false } }),
      messages: [
        { role: 'system', content: 'You locate user-interface elements in screenshots. Answer with one point and nothing else.' },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.data}` } }, { type: 'text', text: prompt }] },
      ],
    }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
  const j = await r.json();
  return { text: String(j?.choices?.[0]?.message?.content ?? '') };
}

/** The point in an answer: {"x":..,"y":..}, a box (its centre) or the first two numbers; null when it says it is not there. */
function parsePoint(text) {
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*?<\/think>/, '').trim();
  try {
    const j = JSON.parse(t.match(/\{[\s\S]*\}/)?.[0] ?? '');
    if (j && (j.found === false || j.x === null)) return null;
    if (Number.isFinite(Number(j?.x)) && Number.isFinite(Number(j?.y))) return { x: Number(j.x), y: Number(j.y) };
    const b = j?.bbox ?? j?.box;
    if (Array.isArray(b) && b.length === 4) return { x: (Number(b[0]) + Number(b[2])) / 2, y: (Number(b[1]) + Number(b[3])) / 2 };
  } catch { /* not JSON */ }
  const n = [...t.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  if (n.length >= 4 && /box|\)\s*,\s*\(|\[\s*-?\d/i.test(t)) return { x: (n[0] + n[2]) / 2, y: (n[1] + n[3]) / 2 };
  return n.length >= 2 ? { x: n[0], y: n[1] } : null;
}

// ───────── pages ─────────

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const WORDS = ['Archive', 'Share', 'Export', 'Rename', 'Duplicate', 'Settings', 'Billing', 'Members', 'Reports', 'Drafts', 'Inbox', 'Starred', 'Post', 'Reply', 'Save', 'Cancel', 'Upload', 'Filter', 'Sort', 'Refresh', 'Publish', 'Schedule', 'Invite', 'Pin', 'Mute', 'Follow', 'Merge', 'Review', 'Approve', 'Deploy', 'Restore', 'Download', 'Tag', 'Move', 'Print', 'Sync', 'Lock', 'Assign', 'Close', 'Open'];
const ICONS = [['gear', '⚙'], ['bell', '🔔'], ['menu', '☰'], ['question mark', '?'], ['star', '★'], ['magnifying glass', '🔍'], ['plus', '+'], ['trash can', '🗑']];

/** One page: its HTML and its targets, each with an id and how a person would name it. */
function page(seed) {
  const r = rng(seed);
  const words = [...WORDS].sort(() => r() - 0.5);
  const take = () => words.pop();
  const targets = [];
  const T = (desc) => { const id = `t${targets.length}`; targets.push({ id, desc }); return id; };
  const icons = [...ICONS].sort(() => r() - 0.5).slice(0, 4);
  const top = icons.map(([name, ch]) => `<button class="icon" data-id="${T(`the ${name} icon in the web page's own toolbar (inside the page, not the browser's tab strip)`)}" title="${name}">${ch}</button>`).join('');
  const tabs = [take(), take(), take()];
  const tabStrip = `<div class="group tabs">${tabs.map((t) => `<span class="tab">${t}<button class="x" data-id="${T(`the × that closes the "${t}" tab`)}">×</button></span>`).join('')}</div>`;
  const links = [take(), take(), take(), take()];
  const side = `<div class="group side">${links.map((l) => `<a href="#" data-id="${T(`the "${l}" link in the side list`)}">${l}</a>`).join('')}</div>`;
  const cards = [0, 1].map(() => { const name = take(), b1 = take(), b2 = take(), pill = take();
    return `<div class="group card"><h3>${name}</h3><p>Lorem ipsum dolor sit amet, ${name.toLowerCase()} consectetur.</p><button data-id="${T(`the "${b1}" button in the "${name}" card`)}">${b1}</button><button class="ghost" data-id="${T(`the "${b2}" button in the "${name}" card`)}">${b2}</button><button class="pill" data-id="${T(`the small "${pill}" button at the bottom right of the "${name}" card`)}">${pill}</button></div>`; }).join('');
  const checks = [take(), take()];
  const boxes = `<div class="group checks">${checks.map((c) => `<label><input type="checkbox" data-id="${T(`the checkbox next to "${c}"`)}"> ${c}</label>`).join('')}</div>`;
  const pages = `<div class="group pager">${[1, 2, 3, 4, 5].map((n) => `<button class="pg" ${n === 3 || n === 5 ? `data-id="${T(`the "${n}" page button in the page numbers`)}"` : ''}>${n}</button>`).join('')}</div>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>AIMBENCH 0 READY</title><style>
body{margin:0;font:13px system-ui,sans-serif;background:#f6f7f9;color:#222;overflow:hidden;height:100vh}
.bar{position:fixed;top:0;left:0;right:0;height:40px;background:#fff;border-bottom:1px solid #ddd;display:flex;align-items:center;gap:6px;padding:0 10px}
.bar input{flex:0 1 260px;margin:0 auto;padding:4px 8px;border:1px solid #ccc;border-radius:14px}
.icon{width:24px;height:24px;border:0;background:none;font-size:14px;padding:0;cursor:pointer}
.group{position:absolute;background:#fff;border:1px solid #e2e2e2;border-radius:6px;padding:8px}
.tabs{display:flex;gap:2px;padding:4px}.tab{padding:4px 6px 4px 10px;background:#eef;border-radius:5px 5px 0 0}
.x{border:0;background:none;font-size:11px;width:14px;height:14px;padding:0;margin-left:4px;color:#666;cursor:pointer}
.side{display:flex;flex-direction:column;gap:6px;width:110px}.side a{color:#235;text-decoration:none}
.card{width:240px}.card h3{margin:0 0 4px;font-size:14px}.card p{margin:0 0 8px;color:#666}
.card button{margin-right:6px;padding:4px 10px;border:1px solid #bbb;border-radius:4px;background:#fafafa}
.card .ghost{border-color:transparent;background:none;color:#357}
.card .pill{float:right;margin:6px 0 0;padding:2px 9px;border-radius:10px;background:#0a66c2;color:#fff;border:0;font-size:12px}
.checks label{display:block;margin:3px 0}.pg{width:22px;height:22px;margin:0 1px;border:1px solid #ccc;background:#fff;border-radius:3px;padding:0;font-size:11px}
</style></head><body><div class="bar">${top}<input placeholder="Search"></div>${tabStrip}${side}${cards}${boxes}${pages}
<script>
let s=${seed}>>>0||1;const r=()=>((s=(s*1664525+1013904223)>>>0)/2**32);
const placed=[];const W=innerWidth,H=innerHeight;
for(const g of document.querySelectorAll('.group')){const b=g.getBoundingClientRect();let x,y,ok,n=0;
 do{x=10+r()*(W-b.width-20);y=50+r()*(H-b.height-60);ok=placed.every(p=>x+b.width+12<p.x||p.x+p.w+12<x||y+b.height+12<p.y||p.y+p.h+12<y);}while(!ok&&++n<400);
 g.style.left=x+'px';g.style.top=y+'px';placed.push({x,y,w:b.width,h:b.height});}
let k=0;const say=(t)=>{document.title='AIMBENCH '+(++k)+' '+t;};
addEventListener('mousedown',(e)=>{const t=e.target.closest('[data-id]');say(t?'HIT '+t.dataset.id:'MISS '+Math.round(e.clientX)+','+Math.round(e.clientY)+(e.target.closest('button,a,input')?' other':''));e.preventDefault();},true);
addEventListener('click',(e)=>e.preventDefault(),true);
</script></body></html>`;
  return { html, targets };
}

// ───────── the desktop ─────────

const drv = new McpStdio(DRIVER, ['mcp', '--direct', '--legacy-mcp'], { ...process.env, CUA_DRIVER_RS_ENABLE_WAYLAND: process.env.WAYLAND_DISPLAY ? '1' : '0' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function windows() { const r = await drv.call('list_windows', {}); return (r.structured?.windows ?? []).map((w) => ({ pid: w.pid, id: w.window_id, title: String(w.title ?? ''), x: w.bounds?.x ?? w.x, y: w.bounds?.y ?? w.y, w: w.bounds?.width ?? w.width, h: w.bounds?.height ?? w.height })); }
/** The bench window as it is now. On KWin a window id is its place in the list, so ids move when
 *  windows come and go: find it by its title every time, never keep an id. */
let lastBench;
async function benchWin() {
  let all = await windows();
  let w = all.filter((x) => /^AIMBENCH \d+ /.test(x.title));
  if (!w.length && lastBench) {
    // A click opened a new tab in the bench window (its "+"): close that tab, and the page is back.
    const tab = all.filter((x) => x.pid === lastBench.pid && x.x === lastBench.x && x.y === lastBench.y && /^New Tab/.test(x.title));
    if (tab.length === 1) {
      await drv.call('hotkey', { pid: tab[0].pid, window_id: tab[0].id, keys: ['ctrl', 'w'], delivery_mode: 'foreground' });
      await sleep(800);
      all = await windows();
      w = all.filter((x) => /^AIMBENCH \d+ /.test(x.title));
    }
  }
  if (w.length !== 1) throw new Error(`expected one bench window, found ${w.length}`);
  lastBench = w[0];
  return w[0];
}
async function titleOf() { return (await benchWin()).title; }

async function openPage(file) {
  spawn('chromium', ['--new-window', `file://${file}`], { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const w = (await windows()).find((x) => /^AIMBENCH 0 READY/.test(x.title));
    if (w) return w;
  }
  throw new Error('the bench page did not open in Chromium');
}

/** Read what the last click did: the page's title counter moves on every press. */
async function outcome(before) {
  for (let i = 0; i < 12; i++) {
    const t = await titleOf();
    const m = t.match(/^AIMBENCH (\d+) (.*?)(?: - Chromium)?$/);
    if (m && Number(m[1]) > before) return { n: Number(m[1]), what: m[2] };
    await sleep(150);
  }
  return { n: before, what: 'NO CLICK' };
}

// ───────── one trial ─────────

async function trial(method, target, counter) {
  const m = ALL[method];
  const win = await benchWin();
  const t0 = Date.now();
  const st = await drv.call('get_window_state', { pid: win.pid, window_id: win.id, include_screenshot: true, include_accessibility_tree: false, max_image_dimension: m.px });
  const img = st.images[0];
  const sw = Number(st.structured?.screenshot_width), sh = Number(st.structured?.screenshot_height);
  if (!img || !sw) return { ok: false, what: `no screenshot (${st.error ?? ''})`, ms: Date.now() - t0 };
  let a;
  try { a = await askPoint({ url: ENGINE, model: MODEL, thinking: !!m.thinking }, img, pointPrompt(target.desc, sw, sh, m.coords)); } catch (e) { return { ok: false, what: `engine: ${e.message}`, ms: Date.now() - t0 }; }
  const p = parsePoint(a.text);
  if (!p) return { ok: false, what: `no point (${a.text.slice(0, 60)})`, ms: Date.now() - t0 };
  const norm = m.coords === 'norm1000';
  const x = norm ? (p.x / 1000) * sw : p.x, y = norm ? (p.y / 1000) * sh : p.y;
  if (DEBUG) { const n = `${out}/dbg-${Date.now()}`; writeFileSync(`${n}-shot.png`, Buffer.from(img.data, 'base64')); writeFileSync(`${n}.json`, JSON.stringify({ method, target: target.desc, sw, sh, answer: a.text, px: { x, y } }, null, 1)); }
  const now = await benchWin();
  if (now.id !== win.id) return { ok: false, what: 'the window moved in the list mid-trial: skipped', ms: Date.now() - t0 };
  const c = await drv.call('click', { pid: win.pid, window_id: win.id, x, y, capture_id: st.structured?.capture_id, delivery_mode: 'foreground' });
  if (c.error) return { ok: false, what: `click: ${c.error}`, ms: Date.now() - t0 };
  const o = await outcome(counter.n);
  counter.n = o.n;
  return { ok: o.what === `HIT ${target.id}`, what: o.what, ms: Date.now() - t0 };
}

// ───────── run ─────────

const out = join(homedir(), 'ankr', 'aim-bench');
mkdirSync(out, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const rows = [];
console.log(`aim bench: ${METHODS.join(', ')} · ${SEEDS} pages × up to ${TARGETS} targets · engine ${ENGINE}${MODEL ? ` (${MODEL})` : ''}`);
for (let seed = 1; seed <= SEEDS; seed++) {
  const { html, targets } = page(seed * 7919);
  const file = join(out, `page-${seed}.html`);
  writeFileSync(file, html);
  await openPage(file);
  const counter = { n: 0 };
  const pick = targets.filter((_, i) => i % Math.max(1, Math.floor(targets.length / TARGETS)) === 0).slice(0, TARGETS);
  try {
    for (const target of pick) for (const method of METHODS) {
      const r = await trial(method, target, counter).catch((e) => ({ ok: false, what: `error: ${e.message}`, ms: 0 }));
      rows.push({ seed, method, target: target.desc, ...r });
      console.log(`${r.ok ? 'HIT ' : 'miss'}  ${method.padEnd(15)} ${String(r.ms).padStart(6)} ms  ${target.desc}${r.ok ? '' : `  → ${r.what}`}`);
    }
  } finally {
    const w = await benchWin().catch(() => undefined);
    if (w) await drv.call('hotkey', { pid: w.pid, window_id: w.id, keys: ['ctrl', 'w'], delivery_mode: 'foreground' });
  }
}
const table = METHODS.map((m) => {
  const rs = rows.filter((r) => r.method === m);
  const hits = rs.filter((r) => r.ok).length;
  const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
  return { method: m, hits, n: rs.length, rate: rs.length ? hits / rs.length : 0, medianMs: ms[Math.floor(ms.length / 2)] ?? 0 };
}).sort((a, b) => b.rate - a.rate || a.medianMs - b.medianMs);
const md = [`# Aim bench ${stamp}`, '', `Engine ${ENGINE}${MODEL ? ` (${MODEL})` : ''}; ${SEEDS} pages, ${rows.length / METHODS.length} targets each method.`, '',
  '| method | hits | rate | median time |', '|---|---|---|---|',
  ...table.map((t) => `| ${t.method} | ${t.hits}/${t.n} | ${(t.rate * 100).toFixed(0)}% | ${(t.medianMs / 1000).toFixed(1)} s |`),
  '', '## Misses', '', ...rows.filter((r) => !r.ok).map((r) => `- ${r.method}: ${r.target} → ${r.what}`)].join('\n');
writeFileSync(join(out, `${stamp}.json`), JSON.stringify({ engine: ENGINE, model: MODEL, methods: METHODS, rows, table }, null, 1));
writeFileSync(join(out, `${stamp}.md`), md);
console.log(`\n${md.split('## Misses')[0]}\nwritten: ${join(out, `${stamp}.md`)}`);
process.exit(0);
