/**
 * Built-in metasearch behind web_search: several free, keyless search engines queried in parallel
 * straight from their public HTML/JSON pages, then merged and ranked. Nothing to install, no API
 * keys. SearXNG (node.json "searxng") is optional: an extra source ("merge") or a last resort
 * ("fallback").
 *
 * Staying unblocked is most of the work. Each engine has a node-wide gate (requests spaced out, one
 * or two at a time, with jitter), a per-search time budget, and health with backoff: a CAPTCHA,
 * consent or rate-limit page (or HTTP 429/403) rests the engine for minutes, repeated network errors
 * for less; it is tried again when the rest ends. A search succeeds as long as one engine answers.
 * Identical queries share one search and are cached for a few minutes.
 */
import { Buffer } from 'node:buffer';

export interface SearchConfig {
  /** Built-in engines to query (see ENGINES). Default DEFAULT_ENGINES; [] leaves only SearXNG. */
  engines?: string[];
  /** How the node.json "searxng" endpoints take part: "merge" (queried alongside the engines),
   *  "fallback" (only when the engines return nothing) or "off". Default: "merge" when "searxng"
   *  is set, otherwise "fallback" (to http://127.0.0.1:8888, in case one runs there). */
  searxng?: 'merge' | 'fallback' | 'off';
  /** Seconds one engine has to answer a search. Default 6. */
  timeoutS?: number;
  /** Minutes the same query's results are reused. Default 10. */
  cacheMin?: number;
}

export interface Hit { title: string; url: string; snippet: string }

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface Ctx {
  signal: AbortSignal;
  fetch: Fetch;
  /** Base URL override (tests point engines at a fake server). */
  base?: string;
  /** Epoch ms by which this engine must be done. */
  deadline: number;
}

interface Engine {
  id: string;
  /** Weight in the merged ranking. */
  weight: number;
  /** Minimum ms between two request starts, node-wide (plus jitter). */
  gapMs: number;
  /** Requests in flight at once, node-wide. */
  concurrency: number;
  search(q: string, ctx: Ctx): Promise<Hit[]>;
}

/** An engine failure. "blocked": it is refusing us (CAPTCHA, rate limit) and should rest a while. */
export class EngineError extends Error {
  kind: 'blocked' | 'error';
  retryAfterMs?: number;
  constructor(kind: 'blocked' | 'error', message: string, retryAfterMs?: number) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

// ───────── HTML helpers ─────────

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsaquo: '›', lsaquo: '‹', raquo: '»', laquo: '«', middot: '·', hellip: '…', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', bull: '•' };
export const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  }
  return NAMED[e.toLowerCase()] ?? m;
});
/** Visible text of an HTML fragment. */
export const text = (html: string) => decode(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<\/?(?:b|strong|em|i|u|span|a|mark|small|sup|sub|code|wbr)\b[^>]*>/gi, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
/** One attribute's value from an opening tag. */
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? '') : '';
};
/** Split a page into result blocks, each starting at a match of `start`. */
const blocks = (html: string, start: RegExp) => {
  const at: number[] = [];
  const re = new RegExp(start.source, start.flags.includes('g') ? start.flags : start.flags + 'g');
  for (let m; (m = re.exec(html));) at.push(m.index);
  return at.map((i, k) => html.slice(i, at[k + 1] ?? html.length));
};
const hit = (title: string, url: string, snippet: string): Hit | null => {
  const u = unwrap(url);
  const t = text(title);
  return u && t ? { title: t, url: u, snippet: text(snippet).replace(/^[·•|–—-]\s*/, '') } : null;
};
const hits = (xs: (Hit | null)[]) => xs.filter((x): x is Hit => !!x);
/** Inner HTML of the first <tag> whose class list has `cls` as a whole token. */
const byClass = (html: string, tag: string, cls: string) =>
  new RegExp(`<(?:${tag})\\b[^>]*class="(?:[^"]*\\s)?${cls}(?:\\s[^"]*)?"[^>]*>([\\s\\S]*?)</(?:${tag})>`).exec(html)?.[1];

// ───────── URLs ─────────

/** The real target of an engine's redirect link (DDG /l/?uddg=, Bing ck/a), or '' for ads and internal links. */
export function unwrap(raw: string): string {
  let s = decode(raw.trim());
  if (s.startsWith('//')) s = `https:${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return ''; }
  const host = u.hostname.replace(/^www\./, '');
  if (host.endsWith('duckduckgo.com')) {
    if (u.pathname.startsWith('/l/')) return unwrap(u.searchParams.get('uddg') ?? '');
    return ''; // y.js (ads) and DDG's own pages
  }
  if (host.endsWith('bing.com')) {
    const p = u.searchParams.get('u');
    if (u.pathname.startsWith('/ck/') && p?.startsWith('a1')) {
      try { return unwrap(Buffer.from(p.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { return ''; }
    }
    return ''; // aclk (ads) and Bing's own pages
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  return u.href;
}

const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|yclid|_hsenc|_hsmi|ref_src|igshid)$/i;
/** Dedupe key: scheme, www., default ports, fragment, tracking parameters and a trailing slash don't matter. */
export function urlKey(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { return ''; }
  const params = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => a.localeCompare(b));
  const q = params.length ? `?${new URLSearchParams(params)}` : '';
  const path = decodeURIComponentSafe(u.pathname).replace(/\/+$/, '').replace(/\/index\.html?$/i, '');
  return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.port && u.port !== '80' && u.port !== '443' ? `:${u.port}` : ''}${path}${q}`;
}
const decodeURIComponentSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

// ───────── parsers (exported for the fixture tests) ─────────

export const parse = {
  /** html.duckduckgo.com/html/ */
  duckduckgoHtml(html: string): Hit[] {
    return hits(blocks(html, /<div class="result\s+results_links[^"]*"/).filter((b) => !/^<div class="[^"]*result--ad/.test(b)).map((b) => {
      const a = /<a\b[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/.exec(b);
      if (!a) return null;
      const sn = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/.exec(b);
      return hit(a[1], attr(a[0], 'href'), sn?.[1] ?? '');
    }));
  },
  /** lite.duckduckgo.com/lite/ */
  duckduckgoLite(html: string): Hit[] {
    return hits(blocks(html, /<a\b[^>]*class=['"]result-link['"]/).map((b) => {
      const a = /^<a\b[^>]*>([\s\S]*?)<\/a>/.exec(b);
      if (!a) return null;
      const sn = /<td class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/.exec(b);
      return hit(a[1], attr(a[0], 'href'), sn?.[1] ?? '');
    }));
  },
  /** www.bing.com/search */
  bing(html: string): Hit[] {
    return hits(blocks(html, /<li class="b_algo"/).map((b) => {
      const a = /<h2\b[^>]*>\s*(<a\b[^>]*>)([\s\S]*?)<\/a>/.exec(b);
      if (!a) return null;
      const rest = b.slice(a.index + a[0].length);
      const sn = /<p\b[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(rest)
        ?? /<div class="b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(rest)
        ?? /<p\b[^>]*>([\s\S]*?)<\/p>/.exec(rest);
      return hit(a[2], attr(a[1], 'href'), (sn?.[1] ?? '').replace(/<cite\b[\s\S]*?<\/cite>/g, '').replace(/<a\b[^>]*class="b_algoReadMore"[\s\S]*?<\/a>/g, '').replace(/<span class="news_dt">[\s\S]*?<\/span>/g, ''));
    }));
  },
  /** search.brave.com/search: web results are <div class="snippet …" data-type="web">. */
  brave(html: string): Hit[] {
    return hits(blocks(html, /<div\b[^>]*class="snippet(?:\s[^"]*)?"/).map((b) => {
      const open = /^<div\b[^>]*>/.exec(b)?.[0] ?? '';
      const type = attr(open, 'data-type');
      if (type && type !== 'web') return null;
      const a = [...b.matchAll(/<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>/g)].find((m) => !/^https?:\/\/[^/]*brave\.com\//.test(m[1]));
      if (!a) return null;
      const tt = byClass(b, 'div', 'title') ?? byClass(b, 'span', 'snippet-title');
      const sn = byClass(b, 'div|p', 'snippet-description') ?? byClass(b, 'div|p', 'content') ?? byClass(b, 'div', 'generic-snippet');
      return hit(tt ?? '', a[1], sn ?? '');
    }));
  },
  /** www.mojeek.com/search */
  mojeek(html: string): Hit[] {
    const list = /<ul class="results-standard[^"]*">([\s\S]*?)<\/ul>\s*<\/div>/.exec(html)?.[1] ?? html;
    return hits(blocks(list, /<li\b[^>]*class="r\d+"/).map((b) => {
      const a = /<a\b[^>]*class="title"[^>]*>([\s\S]*?)<\/a>/.exec(b);
      if (!a) return null;
      const sn = /<p class="s"[^>]*>([\s\S]*?)<\/p>/.exec(b);
      return hit(a[1], attr(a[0], 'href'), sn?.[1] ?? '');
    }));
  },
  /** marginalia-search.com/search */
  marginalia(html: string): Hit[] {
    return hits(blocks(html, /<h2 class="text-md/).map((b) => {
      const a = /<a\b[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
      if (!a) return null;
      const sn = /<p class="mt-2[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(b);
      return hit(a[2], a[1], sn?.[1] ?? '');
    }));
  },
  /** api.mwmbl.org (JSON; title and extract come in bold/plain runs). */
  mwmbl(json: string): Hit[] {
    const runs = (v: unknown) => Array.isArray(v) ? v.map((r) => String((r as { value?: string })?.value ?? '')).join('') : String(v ?? '');
    const arr = JSON.parse(json) as { url?: string; title?: unknown; extract?: unknown }[];
    return hits((Array.isArray(arr) ? arr : []).map((r) => r.url ? hit(runs(r.title).replace(/</g, '&lt;'), r.url, runs(r.extract).replace(/</g, '&lt;')) : null));
  },
  /** en.wikipedia.org API list=search. */
  wikipedia(json: string): Hit[] {
    const j = JSON.parse(json) as { query?: { search?: { title: string; snippet?: string }[] } };
    return hits((j.query?.search ?? []).map((r) => hit(r.title.replace(/</g, '&lt;'), `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_')).replace(/%2F/g, '/').replace(/%3A/g, ':')}`, r.snippet ?? '')));
  },
};

/** Why a page that yielded no results looks like a refusal, or null. Only consulted when nothing parsed. */
export function refusal(body: string): string | null {
  if (/bots use DuckDuckGo|confirm this search was made by a human|anomaly-modal/i.test(body)) return 'bot check (CAPTCHA)';
  if (/Wait (?:A|For A) Moment[\s\S]{0,400}bot/i.test(body)) return 'bot wall';
  if (/<title>\s*Captcha|g-recaptcha|h-captcha|hcaptcha\.com|class="cf-turnstile"|\/captcha\b|captcha-delivery|page:"\/captcha"/i.test(body)) return 'CAPTCHA';
  if (/unusual traffic|automated (?:queries|requests)|are you a (?:robot|human)|verify (?:that )?you are (?:a )?human|suspicious activity/i.test(body)) return 'bot check';
  if (/Just a moment\.\.\.|cf-chl-|challenge-platform|Anubis|<title>[^<]*Firewall/i.test(body)) return 'browser challenge';
  if (/consent\.(?:google|yahoo)\.com|Before you continue|<title>[^<]*consent/i.test(body)) return 'consent page';
  return null;
}

// ───────── fetching ─────────

const FIREFOX = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};
// DuckDuckGo's html/lite pages exist for text browsers; a desktop-browser UA there without the
// JavaScript a desktop browser would run is what its bot check flags.
const TEXT_BROWSER = { 'User-Agent': 'Lynx/2.9.0dev.12 libwww-FM/2.14 SSL-MM/1.4.1 GNUTLS/3.7.8', Accept: 'text/html, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.5' };
const JSON_ACCEPT = { 'User-Agent': 'Ankr/0.1 (self-hosted agent node; web_search)', Accept: 'application/json' };

const retryAfter = (r: Response) => {
  const v = r.headers.get('retry-after');
  if (!v) return undefined;
  const s = Number(v);
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(v) - Date.now();
  return ms > 0 ? Math.min(ms, 6 * 3600_000) : undefined;
};

async function get(ctx: Ctx, url: string, init: RequestInit = {}): Promise<string> {
  let r: Response;
  try {
    r = await ctx.fetch(url, { redirect: 'follow', ...init, signal: ctx.signal });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    const c = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new EngineError('error', c?.code ?? c?.message ?? (e as Error).message);
  }
  const body = await r.text();
  if (r.status === 429 || r.status === 403 || r.status === 451) throw new EngineError('blocked', `HTTP ${r.status}${refusal(body) ? `, ${refusal(body)}` : ''}`, retryAfter(r));
  if (r.status >= 400) throw new EngineError('error', `HTTP ${r.status}`);
  return body;
}

/** Parse a page; an empty parse is a refusal, an honest "no results", or a page we don't understand. */
function judge(body: string, found: Hit[], empty: RegExp): Hit[] {
  if (found.length) return found;
  const why = refusal(body);
  if (why) throw new EngineError('blocked', why);
  if (empty.test(body)) return [];
  throw new EngineError('error', 'no results found on the page (layout changed?)');
}

const enc = encodeURIComponent;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
  if (signal.aborted) return rej(signal.reason);
  const t = setTimeout(() => { signal.removeEventListener('abort', ab); res(); }, ms);
  const ab = () => { clearTimeout(t); rej(signal.reason); };
  signal.addEventListener('abort', ab, { once: true });
});

// ───────── engines ─────────

const NO_RESULTS = /no results|did not match any|no pages found|nothing found|There are no results for|class="b_no"/i;

export const ENGINES: Record<string, Engine> = {
  duckduckgo: {
    id: 'duckduckgo', weight: 1, gapMs: 1500, concurrency: 1,
    async search(q, ctx) {
      const base = ctx.base ?? 'https://html.duckduckgo.com';
      const lite = ctx.base ?? 'https://lite.duckduckgo.com';
      const form = { method: 'POST', headers: { ...TEXT_BROWSER, 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${base}/` } };
      try {
        const body = await get(ctx, `${base}/html/`, { ...form, body: `q=${enc(q)}&b=` });
        return judge(body, parse.duckduckgoHtml(body), /class="no-results"|No\s+results\./);
      } catch (e) {
        // The lite page is a separate frontend: worth one try when the html one fails, time permitting.
        if (ctx.signal.aborted || Date.now() > ctx.deadline - 2000) throw e;
        try {
          const body = await get(ctx, `${lite}/lite/`, { ...form, headers: { ...form.headers, Referer: `${lite}/` }, body: `q=${enc(q)}` });
          return judge(body, parse.duckduckgoLite(body), /No\s+(?:more\s+)?results\./);
        } catch (e2) {
          if (ctx.signal.aborted) throw e2;
          const a = e as EngineError, b = e2 as EngineError;
          throw new EngineError(a.kind === 'blocked' || b.kind === 'blocked' ? 'blocked' : 'error', a.message === b.message ? a.message : `${a.message}; lite: ${b.message}`, a.retryAfterMs ?? b.retryAfterMs);
        }
      }
    },
  },
  bing: {
    id: 'bing', weight: 1, gapMs: 1000, concurrency: 2,
    async search(q, ctx) {
      const body = await get(ctx, `${ctx.base ?? 'https://www.bing.com'}/search?q=${enc(q)}&setlang=en`, { headers: FIREFOX });
      return judge(body, parse.bing(body), NO_RESULTS);
    },
  },
  brave: {
    id: 'brave', weight: 1, gapMs: 2000, concurrency: 1,
    async search(q, ctx) {
      const body = await get(ctx, `${ctx.base ?? 'https://search.brave.com'}/search?q=${enc(q)}&source=web`, { headers: FIREFOX });
      return judge(body, parse.brave(body), /Not many great matches|no results/i);
    },
  },
  mojeek: {
    id: 'mojeek', weight: 0.9, gapMs: 1500, concurrency: 1,
    async search(q, ctx) {
      const body = await get(ctx, `${ctx.base ?? 'https://www.mojeek.com'}/search?q=${enc(q)}`, { headers: FIREFOX });
      return judge(body, parse.mojeek(body), /No pages found|no results/i);
    },
  },
  marginalia: {
    id: 'marginalia', weight: 0.6, gapMs: 2000, concurrency: 1,
    async search(q, ctx) {
      const url = `${ctx.base ?? 'https://marginalia-search.com'}/search?query=${enc(q)}`;
      let body = await get(ctx, url, { headers: FIREFOX });
      // Under load it shows a short countdown page first; the token it gives lets the search through.
      const sst = /[?&;]sst=(S[A-Z]?-[0-9a-f]+)/.exec(body)?.[1];
      if (/Wait (?:A|For A) Moment/i.test(body) && sst) {
        const wait = Math.min(5, Number(/data-tr="(\d+)"/.exec(body)?.[1] ?? 2)) * 1000 + 300;
        if (Date.now() + wait + 1500 > ctx.deadline) throw new EngineError('blocked', 'bot wall (countdown longer than the time budget)');
        await sleep(wait, ctx.signal);
        body = await get(ctx, `${url}&sst=${sst}`, { headers: { ...FIREFOX, Referer: url, 'Sec-Fetch-Site': 'same-origin' } });
      }
      return judge(body, parse.marginalia(body), /No search results|no results/i);
    },
  },
  mwmbl: {
    id: 'mwmbl', weight: 0.5, gapMs: 500, concurrency: 2,
    async search(q, ctx) {
      const body = await get(ctx, `${ctx.base ?? 'https://api.mwmbl.org'}/api/v1/search/?s=${enc(q)}`, { headers: JSON_ACCEPT });
      try { return parse.mwmbl(body); } catch { throw new EngineError('error', 'unreadable response'); }
    },
  },
  wikipedia: {
    id: 'wikipedia', weight: 0.6, gapMs: 200, concurrency: 2,
    async search(q, ctx) {
      const body = await get(ctx, `${ctx.base ?? 'https://en.wikipedia.org'}/w/api.php?action=query&list=search&srsearch=${enc(q)}&format=json&srlimit=5&utf8=1`, { headers: JSON_ACCEPT });
      try { return parse.wikipedia(body); } catch { throw new EngineError('error', 'unreadable response'); }
    },
  },
};

/** Queried when node.json has no "search.engines". The others (marginalia, mwmbl, wikipedia) are opt-in. */
export const DEFAULT_ENGINES = ['duckduckgo', 'bing', 'brave', 'mojeek'];

type SearxResult = { results?: { title: string; url: string; content?: string }[]; unresponsive_engines?: [string, string][] };

/** SearXNG as one more source: its endpoints are tried in order. */
function searxngEngine(bases: string[]): Engine {
  return {
    id: 'searxng', weight: 1.2, gapMs: 1200, concurrency: 1,
    async search(q, ctx) {
      const problems: string[] = [];
      for (const [i, base] of bases.entries()) {
        const name = bases.length > 1 ? `endpoint ${i + 1}: ` : '';
        let j: SearxResult;
        try {
          j = JSON.parse(await get(ctx, `${base}/search?format=json&q=${enc(q)}`, { headers: { Accept: 'application/json' } })) as SearxResult;
        } catch (e) {
          if (ctx.signal.aborted) throw e;
          problems.push(`${name}${(e as Error).message}`);
          continue;
        }
        const res = hits((j.results ?? []).map((r) => hit(String(r.title ?? '').replace(/</g, '&lt;'), String(r.url ?? ''), String(r.content ?? '').replace(/</g, '&lt;'))));
        if (res.length) return res;
        const down = (j.unresponsive_engines ?? []).map(([en, why]) => `${en}: ${why}`).join('; ');
        if (!down) return [];
        problems.push(`${name}its upstream engines are refusing requests (${down})`);
      }
      throw new EngineError('error', problems.join('; ') || 'no endpoint configured');
    },
  };
}

// ───────── gates and health ─────────

const JITTER_MS = 300;

/** Node-wide pacing for one engine: request starts at least gapMs apart, at most `max` in flight. */
class Gate {
  gapMs: number;
  max: number;
  active = 0;
  nextStart = 0;
  waiters: (() => void)[] = [];
  constructor(gapMs: number, max: number) { this.gapMs = gapMs; this.max = max; }
  async enter(signal: AbortSignal): Promise<() => void> {
    while (this.active >= this.max) {
      await new Promise<void>((res, rej) => {
        const wake = () => { signal.removeEventListener('abort', ab); res(); };
        const ab = () => { this.waiters = this.waiters.filter((w) => w !== wake); rej(signal.reason); };
        if (signal.aborted) return rej(signal.reason);
        this.waiters.push(wake);
        signal.addEventListener('abort', ab, { once: true });
      });
    }
    this.active++;
    let left = false;
    const leave = () => { if (left) return; left = true; this.active--; this.waiters.shift()?.(); };
    const start = Math.max(Date.now(), this.nextStart);
    this.nextStart = start + this.gapMs + Math.random() * JITTER_MS;
    try { if (start > Date.now()) await sleep(start - Date.now(), signal); } catch (e) { leave(); throw e; }
    return leave;
  }
}

interface Health { fails: number; until: number; why: string; okAt?: number }

const MIN = 60_000;
/** How long an engine rests after its n-th failure in a row. */
export function restFor(kind: 'blocked' | 'error', fails: number, retryAfterMs = 0) {
  if (kind === 'blocked') return Math.max(retryAfterMs, Math.min(5 * MIN * 2 ** (fails - 1), 60 * MIN));
  return fails < 2 ? 0 : Math.min(30_000 * 2 ** (fails - 2), 10 * MIN);
}

interface Outcome { id: string; hits?: Hit[]; why?: string; kind?: 'blocked' | 'error' | 'busy' | 'slow' | 'resting'; ms: number }

const mins = (ms: number) => ms < 90_000 ? `${Math.max(1, Math.ceil(ms / 1000))} s` : `${Math.ceil(ms / MIN)} min`;

// ───────── merging ─────────

export interface Merged extends Hit { score: number; engines: string[] }

/** Reciprocal-rank fusion with engine weights: agreement between engines and a high position both count. */
export function merge(lists: { id: string; weight: number; hits: Hit[] }[], limit: number): Merged[] {
  const K = 8;
  const by = new Map<string, Merged & { best: number }>();
  for (const { id, weight, hits } of lists) {
    const seen = new Set<string>();
    hits.forEach((h, i) => {
      const key = urlKey(h.url);
      if (!key || seen.has(key)) return;
      seen.add(key);
      const s = weight / (K + i + 1);
      const m = by.get(key);
      if (!m) { by.set(key, { ...h, score: s, engines: [id], best: i }); return; }
      m.score += s;
      m.engines.push(id);
      if (i < m.best) { m.best = i; m.title = h.title; }
      if (h.snippet.length > m.snippet.length) m.snippet = h.snippet;
      if (m.url.startsWith('http:') && h.url.startsWith('https:')) m.url = h.url;
    });
  }
  return [...by.values()].sort((a, b) => b.score - a.score || a.best - b.best).slice(0, limit).map(({ best: _best, ...m }) => m);
}

// ───────── the search ─────────

export interface SearchOptions extends SearchConfig {
  /** SearXNG endpoints (node.json "searxng"), already normalised. */
  searxngUrls?: string[];
}

export class MetaSearch {
  private fetch: Fetch;
  private bases: Record<string, string>;
  private health = new Map<string, Health>();
  private gates = new Map<string, Gate>();
  private cache = new Map<string, { at: number; ttl: number; text: string }>();
  private inflight = new Map<string, { p: Promise<string>; ctl: AbortController; waiters: number }>();
  /** ms an engine still gets once two others have answered. */
  graceMs = 1500;

  constructor(opts: { fetch?: Fetch; bases?: Record<string, string> } = {}) {
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i));
    this.bases = opts.bases ?? {};
  }

  /** Each engine's state, for ankr_info. */
  status() {
    const now = Date.now();
    return Object.fromEntries([...this.health].map(([id, h]) => [id, h.until > now ? `resting ${mins(h.until - now)} (${h.why})` : h.fails ? `ok, last failure: ${h.why}` : 'ok']));
  }

  async search(query: string, count: number, signal: AbortSignal, opts: SearchOptions = {}): Promise<string> {
    const q = query.replace(/\s+/g, ' ').trim();
    if (!q) return 'No results: no query given.';
    signal.throwIfAborted();
    const n = Math.max(1, Math.min(count || 8, 20));
    const engines = (opts.engines ?? DEFAULT_ENGINES).filter((e) => ENGINES[e]);
    const mode = opts.searxng ?? 'fallback';
    const sx = mode === 'off' ? [] : opts.searxngUrls ?? [];
    const key = `${q.toLowerCase()}|${n}|${engines.join(',')}|${mode}:${sx.join(',')}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < cached.ttl) return cached.text;
    // Identical searches in flight (parallel subagents) share one; it stops only when all callers have.
    let f = this.inflight.get(key);
    if (!f) {
      const ctl = new AbortController();
      const p = this.run(q, n, ctl.signal, engines, mode, sx, opts).then((r) => {
        if (r.cacheMs) {
          this.cache.set(key, { at: Date.now(), ttl: r.cacheMs, text: r.text });
          if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
        }
        return r.text;
      }).finally(() => { if (this.inflight.get(key) === mine) this.inflight.delete(key); });
      const mine = { p, ctl, waiters: 0 };
      f = mine;
      this.inflight.set(key, f);
    }
    const flight = f;
    flight.waiters++;
    let onAbort = () => {};
    try {
      return await Promise.race([flight.p, new Promise<never>((_, rej) => {
        onAbort = () => {
          // The last caller gone: stop it, and let a new identical search start afresh rather than join
          // this one and fail with its abort.
          if (--flight.waiters <= 0) { flight.ctl.abort(signal.reason); if (this.inflight.get(key) === flight) this.inflight.delete(key); }
          rej(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })]);
    } finally {
      if (!signal.aborted) flight.waiters--;
      signal.removeEventListener('abort', onAbort);
    }
  }

  private gate(e: Engine) {
    let g = this.gates.get(e.id);
    if (!g) this.gates.set(e.id, (g = new Gate(e.gapMs, e.concurrency)));
    return g;
  }

  private async run(q: string, n: number, signal: AbortSignal, ids: string[], mode: string, sx: string[], opts: SearchOptions) {
    const timeoutMs = Math.max(0.2, opts.timeoutS ?? 6) * 1000;
    const now = Date.now();
    const searx = sx.length ? searxngEngine(sx) : null;
    const pick = (id: string) => id === 'searxng' ? searx! : ENGINES[id];
    const sources: Engine[] = [];
    const out: Outcome[] = [];
    const candidates = [...ids, ...(searx && mode === 'merge' ? ['searxng'] : [])];
    for (const id of candidates) {
      const h = this.health.get(id);
      if (h && h.until > now) out.push({ id, kind: 'resting', why: `${h.why}; resting, retry in ${mins(h.until - now)}`, ms: 0 });
      else sources.push(pick(id));
    }
    // Everything resting: probe the one whose rest ends first rather than not search at all.
    if (!sources.length && candidates.length) {
      const id = candidates.reduce((a, b) => (this.health.get(a)?.until ?? 0) <= (this.health.get(b)?.until ?? 0) ? a : b);
      sources.push(pick(id));
      out.splice(out.findIndex((o) => o.id === id), 1);
    }
    out.push(...await this.gather(q, sources, signal, timeoutMs));
    if (searx && mode === 'fallback' && !out.some((o) => o.hits?.length)) out.push(...await this.gather(q, [searx], signal, timeoutMs));
    signal.throwIfAborted();

    const order = new Map([...ids, 'searxng'].map((id, i) => [id, i]));
    out.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
    const answered = out.filter((o) => o.hits);
    const missing = out.filter((o) => !o.hits);
    const merged = merge(answered.map((o) => ({ id: o.id, weight: pick(o.id).weight, hits: o.hits! })), n);
    const notAnswering = missing.map((o) => `${o.id} (${o.why})`).join(', ');
    const sources_ = `Answered by: ${answered.map((o) => `${o.id} (${o.hits!.length})`).join(', ') || 'none'}.${notAnswering ? ` Not answering: ${notAnswering}.` : ''}`;
    if (merged.length) {
      const text = merged.map((x, k) => `${k + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet.slice(0, 300)}`).join('\n') + `\n\n${sources_}`;
      // A degraded answer is kept for less time: the failing engines may be back soon.
      const degraded = missing.some((o) => o.kind !== 'resting');
      return { text, cacheMs: (degraded ? 2 : opts.cacheMin ?? 10) * MIN };
    }
    if (answered.length) return { text: `No results. (${sources_})`, cacheMs: 0 };
    const refused = missing.some((o) => o.kind === 'blocked' || o.kind === 'resting');
    return {
      text: `No results: all search engines failed (${notAnswering || 'none configured'}).${refused ? ' The search engines are refusing requests:' : ''} Search less, or fetch_url known sites directly.`,
      cacheMs: 0,
    };
  }

  /** Query the sources in parallel; each ends answered, failed, busy (its queue too long) or slow (cut after the others answered). */
  private gather(q: string, sources: Engine[], signal: AbortSignal, timeoutMs: number): Promise<Outcome[]> {
    if (!sources.length) return Promise.resolve([]);
    const ctls = sources.map(() => new AbortController());
    const done = sources.map(() => false);
    let answered = 0;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const tasks = sources.map(async (e, i): Promise<Outcome> => {
      const t0 = Date.now();
      const cut = ctls[i].signal;
      const sig = AbortSignal.any([signal, cut]);
      const queueTimer = setTimeout(() => ctls[i].abort('busy'), timeoutMs * 2);
      let reqTimer: ReturnType<typeof setTimeout> | undefined;
      let leave: (() => void) | undefined;
      try {
        leave = await this.gate(e).enter(sig);
        clearTimeout(queueTimer);
        reqTimer = setTimeout(() => ctls[i].abort('timeout'), timeoutMs);
        const found = await e.search(q, { signal: sig, fetch: this.fetch, base: this.bases[e.id], deadline: Date.now() + timeoutMs });
        this.health.set(e.id, { fails: 0, until: 0, why: '', okAt: Date.now() });
        if (found.length && ++answered >= 2 && !grace && done.filter((d) => !d).length > 1) {
          grace = setTimeout(() => ctls.forEach((c, k) => { if (!done[k]) c.abort('slow'); }), this.graceMs);
        }
        return { id: e.id, hits: found, ms: Date.now() - t0 };
      } catch (err) {
        if (signal.aborted) return { id: e.id, kind: 'error', why: 'cancelled', ms: Date.now() - t0 };
        const reason = cut.aborted ? String(cut.reason) : '';
        if (reason === 'busy') return { id: e.id, kind: 'busy', why: 'busy: too many searches at once', ms: Date.now() - t0 };
        const ee = reason === 'slow' ? new EngineError('error', 'too slow, skipped')
          : reason === 'timeout' ? new EngineError('error', `timed out after ${timeoutMs / 1000} s`)
          : err instanceof EngineError ? err : new EngineError('error', (err as Error)?.message ?? String(err));
        const fails = (this.health.get(e.id)?.fails ?? 0) + 1;
        const rest = restFor(ee.kind, fails, ee.retryAfterMs);
        this.health.set(e.id, { fails, until: rest ? Date.now() + rest : 0, why: ee.message, okAt: this.health.get(e.id)?.okAt });
        // Cut for slowness is a soft failure: an engine that is always cut rests too (a hanging SearXNG costs every search the grace period).
        if (reason === 'slow') return { id: e.id, kind: 'slow', why: `too slow, skipped${rest ? `; resting ${mins(rest)}` : ''}`, ms: Date.now() - t0 };
        return { id: e.id, kind: ee.kind, why: `${ee.kind === 'blocked' ? 'refusing: ' : ''}${ee.message}${rest ? `; resting ${mins(rest)}` : ''}`, ms: Date.now() - t0 };
      } finally {
        done[i] = true;
        clearTimeout(queueTimer);
        clearTimeout(reqTimer);
        leave?.();
      }
    });
    return Promise.all(tasks).finally(() => clearTimeout(grace));
  }
}

/** The node's search: engine health, pacing and the cache are shared by every agent on it. */
export const nodeSearch = new MetaSearch();
