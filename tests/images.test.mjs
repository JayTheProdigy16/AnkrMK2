// Pictures in tool results: held in memory behind markers, turned into image parts only on the wire,
// only the newest few, and only for engines that take pictures.
import assert from 'node:assert/strict';
const { putImage, wireImages, withoutImages, hasImages } = await import('../server/images.ts');
let checks = 0;

const marks = [1, 2, 3, 4].map((n) => putImage('image/png', `DATA${n}`));
const msgs = [
  { role: 'system', content: 'sys' },
  ...marks.map((m, i) => ({ role: 'tool', tool_call_id: `c${i}`, content: `Window ${i}:\n${m}\nControls` })),
  { role: 'user', content: `not a tool ${putImage('image/png', 'U')}` },
];
const wire = wireImages(msgs, true);
assert.equal(wire[0], msgs[0], 'messages without pictures pass through as they are'); checks++;
assert.equal(typeof wire[2].content, "string"); assert.equal(typeof wire[1].content, 'string', 'the oldest picture is past the newest two'); checks++;
assert.match(wire[1].content, /earlier screenshot, no longer shown/); checks++;
for (const i of [3, 4]) {
  const parts = wire[i].content;
  assert.ok(Array.isArray(parts)); 
  assert.deepEqual(parts.map((p) => p.type), ['text', 'image_url', 'text']);
  assert.equal(parts[1].image_url.url, `data:image/png;base64,DATA${i}`);
  checks++;
}
assert.equal(typeof wire[5].content, 'string', 'only tool results carry pictures'); checks++;
assert.ok(hasImages(msgs[1].content), 'the stored history is unchanged'); checks++;

const text = wireImages(msgs, false);
assert.ok(text.every((m) => typeof m.content === 'string' && !hasImages(m.content))); checks++;
assert.match(text[4].content, /takes text only/); checks++;

const gone = wireImages([{ role: 'tool', tool_call_id: 'x', content: 'old ⟦image:zzzz⟧' }], true);
assert.match(gone[0].content, /from before a restart/); checks++;
assert.equal(withoutImages(`a ${marks[0]} b`), 'a [screenshot] b'); checks++;
// Controls of a view: only the newest two views keep them on the wire; the UI sees them without markers.
const { treeSection } = await import('../server/images.ts');
const views = [1, 2, 3].map((n) => ({ role: 'tool', tool_call_id: `v${n}`, content: `view ${n}${treeSection(`\n[1] button "B${n}"`)}` }));
const tw = wireImages(views, true);
assert.match(tw[0].content, /^view 1\(controls from this earlier view omitted/); checks++;
assert.ok(tw[1].content.includes('"B2"') && tw[2].content.includes('"B3"') && !tw[2].content.includes('⟦')); checks++;
assert.equal(withoutImages(views[0].content), 'view 1\n[1] button "B1"'); checks++;
console.log(`images: ${checks} checks passed`);

// An engine that says it takes images gets the picture as an image part; one that doesn't, a line.
import http from 'node:http';
const { Engine } = await import('../server/engines.ts');
for (const vision of [true, false]) {
  let body;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'm', architecture: { input_modalities: vision ? ['text', 'image'] : ['text'] } }] }) : '{}');
    let b = ''; for await (const c of req) b += c;
    body = JSON.parse(b);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const e = new Engine({ id: 'v', url: `http://127.0.0.1:${server.address().port}`, kind: 'openai' });
  e.status.model = 'm';
  const messages = [{ role: 'user', content: 'look' }, { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'desktop', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c', content: `Window:\n${putImage('image/png', 'PIX')}` }];
  for await (const _ of e.chat({ messages, tools: [{ type: 'function', function: { name: 'desktop', parameters: { type: 'object' } } }] }, new AbortController().signal));
  const tool = body.messages.find((m) => m.role === 'tool');
  if (vision) assert.equal(tool.content.find((p) => p.type === 'image_url')?.image_url.url, 'data:image/png;base64,PIX');
  else assert.match(tool.content, /takes text only/);
  checks++;
  server.close(); e.close?.();
}
console.log(`images: ${checks} checks passed (with engines)`);
process.exit(0);
