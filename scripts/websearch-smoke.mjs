// Live check of web_search's built-in metasearch against the real engines (not part of `npm test`).
// Usage: node scripts/websearch-smoke.mjs [query…]
// Asks each engine once on its own (its status), then runs merged searches the way agents do.
const { MetaSearch, ENGINES, DEFAULT_ENGINES } = await import(new URL('../server/websearch.ts', import.meta.url).pathname);

const queries = process.argv.slice(2).length ? process.argv.slice(2) : ['rust async runtime', 'sqlite wal checkpoint', 'node.js 24 release notes'];
const all = Object.keys(ENGINES);
const sig = () => AbortSignal.timeout(60_000);

console.log(`engines: ${all.join(', ')} (default: ${DEFAULT_ENGINES.join(', ')})\n`);
const probe = new MetaSearch();
const status = {};
await Promise.all(all.map(async (id) => {
  const t0 = Date.now();
  const r = await probe.search(queries[0], 10, sig(), { engines: [id] });
  const m = /Answered by: \w+ \((\d+)\)/.exec(r);
  status[id] = m ? `ok, ${m[1]} results in ${Date.now() - t0} ms` : `FAILED: ${(/\((?:\w+ \()?(.*)\)\)/.exec(r) ?? [, r])[1]}`;
}));
for (const id of all) console.log(`${(DEFAULT_ENGINES.includes(id) ? '* ' : '  ') + id.padEnd(11)} ${status[id]}`);

const ms = new MetaSearch();
for (const q of queries) {
  const t0 = Date.now();
  const r = await ms.search(q, 5, sig(), { engines: DEFAULT_ENGINES });
  console.log(`\n── "${q}" (default engines, ${Date.now() - t0} ms)\n${r}`);
}
const t0 = Date.now();
await ms.search(queries[0], 5, sig(), { engines: DEFAULT_ENGINES });
console.log(`\nrepeat of "${queries[0]}": ${Date.now() - t0} ms (cache)`);
