// web_search's built-in metasearch: parsers on real saved result pages (tests/fixtures/websearch/,
// fetched from the engines in December 2026; mojeek.html is a Wayback Machine copy of a 2025 page,
// since Mojeek served this machine a CAPTCHA), merging and ranking, and the robustness rules
// (cache, shared in-flight searches, blocked-engine backoff, partial failure, timeouts, SearXNG
// merge/fallback) against a fake server. Offline: nothing here touches the real engines.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const S = new URL('../server/', import.meta.url).pathname;
const { parse, refusal, unwrap, urlKey, merge, restFor, MetaSearch, ENGINES, DEFAULT_ENGINES } = await import(S + 'websearch.ts');
const { execTool } = await import(S + 'tools.ts');

const FX = new URL('./fixtures/websearch/', import.meta.url).pathname;
const fx = (f) => readFileSync(FX + f, 'utf8');
let n = 0; const ok = (name) => { n++; console.log('ok', name); };

// ── parsers on real pages ──
{
  const ddg = parse.duckduckgoHtml(fx('ddg-html.html'));
  assert.equal(ddg.length, 10);
  assert.deepEqual(ddg[0], { title: 'The Async Ecosystem - Asynchronous Programming in Rust', url: 'https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html', snippet: ddg[0].snippet });
  assert.match(ddg[0].snippet, /^Learn about async runtimes, libraries, and traits/);
  assert.ok(ddg.every((h) => /^https:\/\//.test(h.url) && !/duckduckgo\.com/.test(h.url) && h.title && h.snippet));
  assert.equal(ddg[1].snippet.includes("Rust's async"), true, 'entities decoded');

  const lite = parse.duckduckgoLite(fx('ddg-lite.html'));
  assert.equal(lite.length, 10);
  assert.equal(lite[2].url, 'https://tokio.rs/tokio/tutorial/async');
  assert.equal(lite[2].title, 'Async in depth | Tokio - An asynchronous Rust runtime');
  assert.ok(lite.every((h) => h.snippet.length > 20));

  const bing = parse.bing(fx('bing.html'));
  assert.equal(bing.length, 10);
  assert.ok(bing.every((h) => !/bing\.com/.test(h.url)), 'ck/a redirect links unwrapped');
  assert.equal(bing[1].url, 'https://doc.rust-lang.org/book/ch17-00-async-await.html');
  assert.match(bing[1].title, /^Fundamentals of Asynchronous Programming/);
  assert.ok(bing.every((h) => h.snippet.length > 20 && !/›/.test(h.snippet.slice(0, 40))), 'snippet without the cite breadcrumb');

  const moj = parse.mojeek(fx('mojeek.html'));
  assert.equal(moj.length, 10);
  assert.deepEqual(moj[1], { title: 'GCD :: Series :: Donald Duck & Co', url: 'https://www.comics.org/series/10562/', snippet: moj[1].snippet });
  assert.match(moj[0].snippet, /^There is a running gag in the Donald Duck comics/);

  const marg = parse.marginalia(fx('marginalia.html'));
  assert.ok(marg.length >= 20);
  assert.equal(marg[0].url, 'https://hynek.me/til/sqlite-read-only-wal-locked/');
  assert.equal(marg[0].title, 'SQLite WAL Mode Can Lock Short-Lived Readers', '<wbr> dropped');
  assert.match(marg[0].snippet, /^TIL: SQLite WAL Mode/);

  const mw = parse.mwmbl(fx('mwmbl.json'));
  assert.ok(mw.length > 10);
  assert.equal(mw[1].url, 'https://tokio.rs/');
  assert.equal(mw[1].title, 'Tokio - An asynchronous Rust runtime');

  const wiki = parse.wikipedia(fx('wikipedia.json'));
  assert.equal(wiki[0].url, 'https://en.wikipedia.org/wiki/Tokio_(software)');
  assert.equal(wiki[1].url, 'https://en.wikipedia.org/wiki/Async/await');
  assert.ok(!/<span/.test(wiki[0].snippet));
  ok('parsers: DuckDuckGo html + lite, Bing, Mojeek, Marginalia, Mwmbl, Wikipedia');
}

// Brave served this machine only its CAPTCHA page, so its parser is checked on markup in the shape
// of its result page (div.snippet[data-type=web] > a[href] > div.title, div.content).
{
  const page = `<div class="snippet svelte-1" data-pos="0" data-type="web"><a href="https://tokio.rs/" class="svelte-2 l1"><div class="site-name-content">tokio.rs</div><div class="title search-snippet-title line-clamp-1 svelte-3" title="Tokio">Tokio - An asynchronous <strong>Rust</strong> runtime</div></a><div class="generic-snippet svelte-4"><div class="content desktop-default-regular t-primary line-clamp-dynamic svelte-5">Tokio is a runtime for writing reliable asynchronous applications.</div></div></div>
  <div class="snippet svelte-1" data-type="ad"><a href="https://ads.example/"><div class="title">Ad</div></a></div>
  <div class="snippet svelte-1" data-pos="1" data-type="web"><a href="https://search.brave.com/goggles"></a><a href="https://docs.rs/tokio" class="l1"><div class="title">tokio - Rust</div></a><p class="snippet-description">A runtime for writing reliable network applications.</p></div>`;
  assert.deepEqual(parse.brave(page), [
    { title: 'Tokio - An asynchronous Rust runtime', url: 'https://tokio.rs/', snippet: 'Tokio is a runtime for writing reliable asynchronous applications.' },
    { title: 'tokio - Rust', url: 'https://docs.rs/tokio', snippet: 'A runtime for writing reliable network applications.' },
  ]);
  ok('brave parser (result-page shape; skips ads and brave.com links)');
}

// ── refusals: real block pages, and no false alarms on real result pages ──
{
  assert.equal(refusal(fx('ddg-challenge.html')), 'bot check (CAPTCHA)');
  assert.equal(refusal(fx('mojeek-captcha.html')), 'CAPTCHA');
  assert.equal(refusal(fx('brave-captcha.html')), 'CAPTCHA');
  assert.equal(refusal(fx('marginalia-wait.html')), 'bot wall');
  assert.equal(parse.duckduckgoHtml(fx('ddg-challenge.html')).length, 0);
  assert.equal(parse.mojeek(fx('mojeek-captcha.html')).length, 0);
  assert.equal(parse.marginalia(fx('marginalia-wait.html')).length, 0);
  for (const f of ['ddg-html.html', 'ddg-lite.html', 'bing.html', 'mojeek.html', 'marginalia.html']) assert.equal(refusal(fx(f)), null, f);
  ok('refusal detection: DDG challenge, Mojeek/Brave CAPTCHA, Marginalia bot wall; none on result pages');
}

// ── URLs ──
{
  assert.equal(unwrap('//duckduckgo.com/l/?uddg=https%3A%2F%2Frust%2Dlang.github.io%2Fasync%2Dbook%2F08_ecosystem%2F00_chapter.html&amp;rut=78b73c54'), 'https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html');
  assert.equal(unwrap('https://www.bing.com/ck/a?!&amp;&amp;p=054c&amp;ptn=3&amp;u=a1aHR0cHM6Ly90b2tpby5ycy90b2tpby90dXRvcmlhbC9hc3luYw&amp;ntb=1'), 'https://tokio.rs/tokio/tutorial/async');
  assert.equal(unwrap('https://duckduckgo.com/y.js?ad_domain=x.com&u3=1'), '', 'DDG ad');
  assert.equal(unwrap('https://www.bing.com/aclk?ld=e8'), '', 'Bing ad');
  assert.equal(unwrap('javascript:void(0)'), '');
  assert.equal(urlKey('http://www.Example.com/a/?utm_source=x&b=2&a=1#top'), urlKey('https://example.com/a?a=1&b=2'));
  assert.equal(urlKey('https://example.com/docs/index.html'), urlKey('https://example.com/docs/'));
  assert.notEqual(urlKey('https://example.com/a?id=1'), urlKey('https://example.com/a?id=2'));
  ok('redirect unwrapping (DDG uddg, Bing ck/a), ad links dropped, URL normalisation');
}

// ── merge and rank ──
{
  const h = (u, t = u) => ({ title: t, url: `https://${u}`, snippet: '' });
  const m = merge([
    { id: 'a', weight: 1, hits: [h('solo-top.com'), h('both.com/x', 'Both (a)'), h('a3.com')] },
    { id: 'b', weight: 1, hits: [{ ...h('www.both.com/x/?utm_medium=y', 'Both (b)'), snippet: 'a longer snippet from b' }, h('b2.com'), h('solo-top.com/')] },
  ], 10);
  assert.equal(m[0].url, 'https://both.com/x', 'agreement wins');
  assert.deepEqual(m[0].engines, ['a', 'b']);
  assert.equal(m[0].title, 'Both (b)', 'title from the best position');
  assert.equal(m[0].snippet, 'a longer snippet from b', 'longest snippet');
  assert.equal(m[1].url, 'https://solo-top.com', 'found by both at ranks 1 and 3');
  assert.equal(m.length, 4, 'deduped');
  assert.deepEqual(merge([{ id: 'a', weight: 1, hits: [h('x.com'), h('x.com/'), h('y.com')] }], 10).map((x) => x.url), ['https://x.com', 'https://y.com'], 'dupes within one engine');
  assert.equal(merge([{ id: 'a', weight: 1, hits: Array.from({ length: 30 }, (_, i) => h(`s${i}.com`)) }], 8).length, 8, 'capped');
  // weight: a lower-weight engine's top result ranks below an equal-weight one's
  const w = merge([{ id: 'low', weight: 0.5, hits: [h('low.com')] }, { id: 'hi', weight: 1, hits: [h('hi.com')] }], 5);
  assert.equal(w[0].url, 'https://hi.com');
  ok('merge: cross-engine agreement + position, weights, dedupe, cap');
}

// ── backoff schedule ──
{
  const MIN = 60_000;
  assert.equal(restFor('blocked', 1), 5 * MIN);
  assert.equal(restFor('blocked', 2), 10 * MIN);
  assert.equal(restFor('blocked', 9), 60 * MIN);
  assert.equal(restFor('blocked', 1, 20 * MIN), 20 * MIN, 'Retry-After honoured');
  assert.equal(restFor('error', 1), 0, 'one network error: no rest');
  assert.equal(restFor('error', 2), 30_000);
  assert.equal(restFor('error', 20), 10 * MIN);
  assert.deepEqual(DEFAULT_ENGINES, ['duckduckgo', 'bing', 'brave', 'mojeek']);
  assert.ok(DEFAULT_ENGINES.every((e) => ENGINES[e]));
  ok('backoff schedule and defaults');
}

// ── fake engines ──
// Each engine is routed to /<id>/… on a local server; `mode[id]` picks what it serves.
const mode = {};
const log = [];
const delay = {};
const searx = { results: [{ title: 'From SearXNG', url: 'https://searx-only.example/', content: 'sx' }, { title: 'Tokio', url: 'https://tokio.rs/tokio/tutorial/async', content: '' }] };
const pages = {
  ddg: fx('ddg-html.html'), lite: fx('ddg-lite.html'), bing: fx('bing.html'), mojeek: fx('mojeek.html'),
  brave: `<div class="snippet" data-type="web"><a href="https://tokio.rs/"><div class="title">Tokio</div></a><div class="content">Tokio runtime</div></div>`,
};
const server = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const u = new URL(req.url, 'http://x');
  const id = u.pathname.split('/')[1];
  const sub = u.pathname.split('/')[2];
  const key = id === 'duckduckgo' && sub === 'lite' ? 'lite' : id;
  log.push({ id: key, at: Date.now(), q: u.searchParams.get('q') ?? u.searchParams.get('query') ?? new URLSearchParams(body).get('q'), sst: u.searchParams.get('sst') });
  const m = mode[key] ?? 'ok';
  if (delay[key]) await new Promise((r) => setTimeout(r, delay[key]));
  if (m === 'stall') return; // never answers
  if (m === '429') { res.writeHead(429, { 'retry-after': '120' }); return res.end(fx('brave-captcha.html')); }
  if (m === '500') { res.writeHead(500); return res.end('oops'); }
  if (m === 'captcha') { res.writeHead(202); return res.end(fx('ddg-challenge.html')); }
  if (m === 'mojeek-captcha') return res.end(fx('mojeek-captcha.html'));
  if (m === 'garbage') return res.end('<html><body>something else entirely</body></html>');
  if (key === 'searxng') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(m === 'empty' ? { results: [], unresponsive_engines: [] } : searx)); }
  if (key === 'marginalia') return res.end(u.searchParams.get('sst') ? fx('marginalia.html') : fx('marginalia-wait.html').replace(/data-tr="\d+"/, 'data-tr="0"'));
  res.end(pages[key === 'duckduckgo' ? 'ddg' : key]);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bases = Object.fromEntries(['duckduckgo', 'bing', 'brave', 'mojeek', 'marginalia'].map((id) => [id, `${base}/${id}`]));
const fresh = () => new MetaSearch({ bases });
const sig = () => new AbortController().signal;
const reset = () => { for (const k of Object.keys(mode)) delete mode[k]; for (const k of Object.keys(delay)) delete delay[k]; log.length = 0; };
const ENG = ['duckduckgo', 'bing', 'brave', 'mojeek'];

// All answer; results merged, the engines named.
{
  reset();
  const ms = fresh();
  const r = await ms.search('rust async runtime', 8, sig(), { engines: ENG });
  const lines = r.split('\n');
  assert.match(lines[0], /^1\. /);
  assert.equal(lines.filter((l) => /^\d+\. /.test(l)).length, 8, 'count respected');
  assert.match(r, /\n\nAnswered by: duckduckgo \(10\), bing \(10\), brave \(1\), mojeek \(10\)\.$/);
  // tokio.rs/tokio/tutorial/async is in DDG and Bing at rank 3: agreement puts it near the top
  const pos = lines.findIndex((l) => l.trim() === 'https://tokio.rs/tokio/tutorial/async');
  assert.ok(pos > 0 && pos < 12, 'agreed result ranks high');
  assert.ok(!/bing\.com\/ck|duckduckgo\.com\/l/.test(r), 'no redirect links');
  ok('fake engines: merged answer names the engines that answered');
}

// Cache and shared in-flight searches.
{
  reset();
  const ms = fresh();
  const [a, b] = await Promise.all([ms.search('shared query', 5, sig(), { engines: ENG }), ms.search('Shared   QUERY', 5, sig(), { engines: ENG })]);
  assert.equal(a, b);
  assert.equal(log.length, 4, 'two identical searches at once = one request per engine');
  const c = await ms.search('shared query', 5, sig(), { engines: ENG });
  assert.equal(c, a);
  assert.equal(log.length, 4, 'cached');
  await ms.search('shared query', 6, sig(), { engines: ENG });
  assert.equal(log.length, 8, 'a different count is a different search');
  ok('cache for identical queries; concurrent identical searches share one');
}

// A blocked engine rests: skipped on the next search, tried again when its rest is over.
{
  reset();
  const ms = fresh();
  mode.brave = '429';
  mode.mojeek = 'mojeek-captcha';
  const r = await ms.search('q1', 5, sig(), { engines: ENG });
  assert.match(r, /Answered by: duckduckgo \(10\), bing \(10\)\. Not answering: brave \(refusing: HTTP 429, CAPTCHA; resting 5 min\), mojeek \(refusing: CAPTCHA; resting 5 min\)\.$/);
  assert.ok(!/^No results/.test(r));
  log.length = 0;
  const r2 = await ms.search('q2', 5, sig(), { engines: ENG });
  assert.deepEqual(log.map((l) => l.id).sort(), ['bing', 'duckduckgo'], 'resting engines not asked');
  assert.match(r2, /Not answering: brave \(HTTP 429, CAPTCHA; resting, retry in 5 min\), mojeek \(CAPTCHA; resting, retry in 5 min\)/);
  assert.match(ms.status().brave, /^resting 5 min \(HTTP 429/);
  // rest over (simulated): asked again, and a success clears its record
  ms.health.get('brave').until = 0; ms.health.get('mojeek').until = 0;
  delete mode.brave; delete mode.mojeek;
  log.length = 0;
  const r3 = await ms.search('q3', 5, sig(), { engines: ENG });
  assert.equal(log.length, 4);
  assert.match(r3, /Answered by: duckduckgo \(10\), bing \(10\), brave \(1\), mojeek \(10\)\.$/);
  assert.equal(ms.status().brave, 'ok');
  // blocked twice in a row: a longer rest
  mode.bing = '429';
  await ms.search('q4', 5, sig(), { engines: ENG });
  ms.health.get('bing').until = 0;
  const r5 = await ms.search('q5', 5, sig(), { engines: ENG });
  assert.match(r5, /bing \(refusing: HTTP 429, CAPTCHA; resting 10 min\)/);
  ok('blocked engines (429, CAPTCHA page) rest with backoff, then are retried');
}

// Partial failure, unknown pages, DDG lite fallback.
{
  reset();
  const ms = fresh();
  mode.bing = '500';
  mode.mojeek = 'garbage';
  mode.duckduckgo = 'captcha';
  const r = await ms.search('partial', 5, sig(), { engines: ENG });
  assert.match(r, /Answered by: duckduckgo \(10\), brave \(1\)\. Not answering: bing \(HTTP 500\), mojeek \(no results found on the page \(layout changed\?\)\)\.$/);
  assert.deepEqual(log.filter((l) => l.id === 'duckduckgo' || l.id === 'lite').map((l) => l.id), ['duckduckgo', 'lite'], 'html challenged, lite answered');
  assert.equal(ms.status().bing, 'ok, last failure: HTTP 500', 'one error: no rest yet');
  await ms.search('partial 2', 5, sig(), { engines: ENG });
  assert.match(ms.status().bing, /^resting (2\d|30) s \(HTTP 500\)/, 'second error in a row: short rest (30 s)');
  ok('partial failure still answers; layout change reported; DDG lite fallback');
}

// Every engine refusing: the failure text agents.ts detects, and no caching of it.
{
  reset();
  const ms = fresh();
  for (const e of ['duckduckgo', 'lite', 'bing', 'brave', 'mojeek']) mode[e] = '429';
  const r = await ms.search('all down', 5, sig(), { engines: ENG });
  assert.match(r, /^No results: all search engines failed \(duckduckgo \(refusing: HTTP 429, CAPTCHA; resting 5 min\), bing/);
  assert.match(r, /The search engines are refusing requests: Search less, or fetch_url known sites directly\.$/);
  assert.match(r, /^No results: .*failed/i, 'agents.ts failed() contract');
  // all resting: the one whose rest ends first is probed instead of giving up without trying
  for (const e of Object.keys(mode)) delete mode[e];
  ms.health.get('mojeek').until = Date.now() + 1000;
  log.length = 0;
  const r2 = await ms.search('all down', 5, sig(), { engines: ENG });
  assert.deepEqual(log.map((l) => l.id), ['mojeek']);
  assert.match(r2, /Answered by: mojeek \(10\)\. Not answering: duckduckgo \(HTTP 429/);
  ok('all engines refusing: failure text, then a probe of the soonest-rested engine');
}

// Timeouts, the grace cut for slow engines, cancellation.
{
  reset();
  const ms = fresh();
  ms.graceMs = 150;
  mode.mojeek = 'stall';
  delay.brave = 3000;
  const t0 = Date.now();
  const r = await ms.search('slow ones', 5, sig(), { engines: ENG, timeoutS: 1 });
  const took = Date.now() - t0;
  assert.ok(took < 900, `cut after the grace period, not the timeout (${took} ms)`);
  assert.match(r, /brave \(too slow, skipped\), mojeek \(too slow, skipped\)/);
  assert.equal(ms.status().brave, 'ok, last failure: too slow, skipped', 'cut once: no rest yet');
  // cut every time (a hanging SearXNG, say): it rests like any failing engine
  const r1b = await ms.search('slow ones again', 5, sig(), { engines: ENG, timeoutS: 1 });
  assert.match(r1b, /brave \(too slow, skipped; resting 30 s\)/);
  assert.match(ms.status().brave, /^resting \d+ s \(too slow, skipped\)/);
  // alone, a stalled engine times out (a fresh node: the cut request above still holds mojeek's pacing slot)
  const ms2 = fresh();
  const r2 = await ms2.search('stall alone', 5, sig(), { engines: ['mojeek'], timeoutS: 0.4 });
  assert.match(r2, /^No results: all search engines failed \(mojeek \(timed out after 0\.4 s\)\)/);
  assert.ok(!/refusing requests/.test(r2));
  // the caller's AbortSignal stops the search
  const ctl = new AbortController();
  const p = fresh().search('cancel me', 5, ctl.signal, { engines: ['mojeek'] });
  setTimeout(() => ctl.abort(new Error('stopped')), 50);
  await assert.rejects(p, /stopped/);
  ok('per-engine timeout, slow engines cut once two answered, AbortSignal respected');
}

// Pacing: one engine's requests are spaced node-wide, even for different queries.
{
  reset();
  const ms = fresh();
  await Promise.all([ms.search('pace a', 5, sig(), { engines: ['duckduckgo'] }), ms.search('pace b', 5, sig(), { engines: ['duckduckgo'] })]);
  const at = log.filter((l) => l.id === 'duckduckgo').map((l) => l.at);
  assert.equal(at.length, 2);
  assert.ok(at[1] - at[0] >= ENGINES.duckduckgo.gapMs - 50, `spaced ${at[1] - at[0]} ms`);
  ok('per-engine rate limit spaces requests');
}

// Marginalia's countdown page: wait, then pass its token.
{
  reset();
  const ms = fresh();
  const r = await ms.search('sqlite wal mode', 5, sig(), { engines: ['marginalia'] });
  assert.deepEqual(log.map((l) => !!l.sst), [false, true]);
  assert.match(r, /^1\. SQLite WAL Mode Can Lock Short-Lived Readers\n {3}https:\/\/hynek\.me\/til\/sqlite-read-only-wal-locked\//);
  ok('marginalia countdown page followed');
}

// SearXNG: merged in, or only as a fallback.
{
  reset();
  const ms = fresh();
  const urls = [`${base}/searxng`];
  const r = await ms.search('tokio', 8, sig(), { engines: ['bing'], searxng: 'merge', searxngUrls: urls });
  assert.match(r, /Answered by: bing \(10\), searxng \(2\)\./);
  assert.match(r, /searx-only\.example/);
  log.length = 0;
  const r2 = await ms.search('tokio fb', 8, sig(), { engines: ['bing'], searxng: 'fallback', searxngUrls: urls });
  assert.deepEqual(log.map((l) => l.id), ['bing'], 'fallback unused while the engines answer');
  assert.ok(!/searxng/.test(r2));
  mode.bing = '500';
  log.length = 0;
  const r3 = await ms.search('tokio fb2', 8, sig(), { engines: ['bing'], searxng: 'fallback', searxngUrls: urls });
  assert.deepEqual(log.map((l) => l.id), ['bing', 'searxng']);
  assert.match(r3, /Answered by: searxng \(2\)\. Not answering: bing \(HTTP 500\)\./);
  const r4 = await ms.search('tokio off', 8, sig(), { engines: ['bing'], searxng: 'off', searxngUrls: urls });
  assert.match(r4, /^No results: all search engines failed \(bing/);
  // several endpoints: a dead one hands over to the next
  delete mode.bing;
  const r5 = await ms.search('tokio failover', 8, sig(), { engines: [], searxng: 'merge', searxngUrls: ['http://127.0.0.1:9', ...urls] });
  assert.match(r5, /Answered by: searxng \(2\)\./);
  mode.searxng = 'empty';
  const r6 = await ms.search('nothing at all', 8, sig(), { engines: [], searxng: 'merge', searxngUrls: urls });
  assert.match(r6, /^No results\. \(Answered by: searxng \(0\)\.\)$/);
  assert.ok(!/^No results: .*failed/i.test(r6), 'an honest empty answer is not a failure');
  ok('SearXNG: merge, fallback, off, endpoint failover');
}

// The tool itself, through execTool (SearXNG only, so it stays offline).
{
  reset();
  const root = mkdtempSync(join(tmpdir(), 'ankr-ws-'));
  const env = { root, searxng: [`${base}/searxng`], search: { engines: [], searxng: 'merge' }, signal: sig() };
  const r = await execTool('web_search', { query: 'via the tool', count: 3 }, env);
  assert.match(r, /^1\. From SearXNG\n {3}https:\/\/searx-only\.example\/\n {3}sx\n2\. Tokio/);
  assert.match(r, /Answered by: searxng \(2\)\.$/);
  const empty = await execTool('web_search', { query: '   ' }, env);
  assert.match(empty, /^No results: no query given/);
  ok('execTool web_search uses the metasearch');
}

server.close();
console.log(`websearch: ${n} checks passed`);
