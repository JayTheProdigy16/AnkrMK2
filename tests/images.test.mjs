// Pictures in tool results: held in memory behind markers, turned into image parts only on the wire,
// only for the newest views (the line moves in batches, so the prompt cache holds), and only for
// engines that take pictures.
import assert from 'node:assert/strict';
const { putImage, wireImages, withoutImages, hasImages, treeSection } = await import('../server/images.ts');
let checks = 0;

const view = (i) => ({ role: 'tool', tool_call_id: `c${i}`, content: `Window ${i}:\n${putImage('image/png', `DATA${i}`)}${treeSection(`\n[1] button "B${i}"`)}` });
const kinds = (m) => (Array.isArray(m.content) ? m.content.map((p) => p.type).join(',') : 'string');
const msgs = [{ role: 'system', content: 'sys' }, ...[0, 1, 2, 3].map(view), { role: 'user', content: 'go on' }];
const wire = wireImages(msgs, true);
assert.equal(wire[0], msgs[0], 'messages without pictures pass through as they are'); checks++;
assert.equal(wire[5], msgs[5]); checks++;
for (const i of [1, 2, 3, 4]) assert.equal(kinds(wire[i]), 'text,image_url,text', `four views: all are kept (${i})`);
checks++;
assert.equal(wire[4].content[1].image_url.url, 'data:image/png;base64,DATA3'); checks++;
assert.ok(wire[1].content[2].text.includes('"B0"') && !wire[1].content[2].text.includes('⟦'), 'controls kept, unwrapped'); checks++;
assert.ok(hasImages(msgs[1].content), 'the stored history is unchanged'); checks++;

// Eight views: the line has moved twice; the newest two keep their pictures and controls.
const seven = [{ role: 'system', content: 'sys' }, ...[0, 1, 2, 3, 4, 5, 6, 7].map(view)];
const w7 = wireImages(seven, true);
assert.deepEqual(w7.slice(1).map(kinds), ['string', 'string', 'string', 'string', 'string', 'string', 'text,image_url,text', 'text,image_url,text']); checks++;
assert.match(w7[1].content, /earlier screenshot, no longer shown/); checks++;
assert.match(w7[1].content, /controls from this earlier view omitted/); checks++;

// Step after step, each request extends the previous one exactly, except where the line moves.
const conv = [{ role: 'system', content: 'sys' }];
let prev, moves = 0;
for (let i = 0; i < 22; i++) {
  conv.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'desktop', arguments: '{}' } }] }, view(100 + i));
  const now = JSON.stringify(wireImages(conv, true));
  if (prev && !now.startsWith(prev.slice(0, -1))) moves++;
  const kept = wireImages(conv, true).filter((m) => Array.isArray(m.content)).length;
  assert.ok(kept >= Math.min(2, i + 1) && kept <= 4, `between 2 and 4 pictures on the wire (${kept} at view ${i + 1})`);
  prev = now;
}
assert.equal(moves, 6, 'over 22 views the line moved 6 times (at views 5, 8, 11, 14, 17, 20)'); checks += 2;

const text = wireImages(msgs, false);
assert.ok(text.every((m) => typeof m.content === 'string' && !hasImages(m.content))); checks++;
assert.match(text[4].content, /takes text only/); checks++;

const gone = wireImages([{ role: 'tool', tool_call_id: 'x', content: 'old ⟦image:zzzz⟧' }], true);
assert.match(gone[0].content, /no longer available/); checks++;
// An earlier view reads the same whether or not its picture is still held: the prompt cache depends on it.
const held = [{ role: 'system', content: 'sys' }, ...[0, 1, 2, 3, 4].map(view)];
const evicted = held.map((m, i) => (i === 1 ? { ...m, content: m.content.replace(/⟦image:\w+⟧/, '⟦image:gone0⟧') } : m));
assert.equal(JSON.stringify(wireImages(evicted, true)[1]), JSON.stringify(wireImages(held, true)[1])); checks++;
const m0 = putImage('image/png', 'X');
assert.equal(withoutImages(`a ${m0} b`), 'a [screenshot] b'); checks++;
assert.equal(withoutImages(`view 1${treeSection('\n[1] button "B1"')}`), 'view 1\n[1] button "B1"'); checks++;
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
