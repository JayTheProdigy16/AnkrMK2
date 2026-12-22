import assert from 'node:assert/strict';
import { followBottom } from '../src/lib/followBottom.ts';

// Drive the same out-of-order scroll and resize notifications that Electron delivers.
let observer;
globalThis.ResizeObserver = class {
  observed = new Set();
  constructor(callback) { this.resize = callback; observer = this; }
  observe(element) { this.observed.add(element); }
  disconnect() { this.observed.clear(); }
};
class View extends EventTarget {
  clientHeight = 300;
  scrollHeight = 300;
  top = 0;
  get scrollTop() { return Math.min(this.top, this.scrollHeight - this.clientHeight); }
  set scrollTop(value) { this.top = Math.min(value, this.scrollHeight - this.clientHeight); }
  scroll() { this.dispatchEvent(new Event('scroll')); }
}

const view = new View(), transcript = {}, changes = [];
const tracker = followBottom(view, transcript, away => changes.push(away));
assert.deepEqual([...observer.observed], [view, transcript]);
view.dispatchEvent(new Event('wheel')); // short transcript or nested output consumed the wheel
view.scrollHeight = 1200;
observer.resize();
assert.equal(view.scrollTop, 900);
view.clientHeight = 200;
view.scroll(); // queued event from the previous jump, after the composer grew
observer.resize();
assert.equal(view.scrollTop, 1000);
assert.deepEqual(changes, []);

view.scrollTop = 740;
view.scroll();
view.scrollHeight += 500;
observer.resize();
assert.equal(view.scrollTop, 740, 'streaming preserves the reading position');
view.scrollTop = 1500;
view.scrollHeight += 140;
view.scroll();
observer.resize();
assert.equal(view.scrollTop, 1640, 'returning to the end and receiving text in one frame');
assert.deepEqual(changes, [true, false]);

view.scrollTop = 200;
view.scroll();
tracker.jump();
assert.equal(view.scrollTop, 1640);
view.scrollTop = 300;
view.scroll();
view.scrollHeight = 260;
observer.resize(); // folding a tool reveals the end
view.scrollHeight = 800;
observer.resize();
assert.equal(view.scrollTop, 600);
assert.deepEqual(changes, [true, false, true, false, true, false]);
tracker.disconnect();
view.scrollTop = 50;
view.scroll();
assert.equal(changes.length, 6);
assert.equal(observer.observed.size, 0);
console.log('ok scroll follow, nested input, layout changes, same-frame streaming and jumps');

// A worker may already have streamed output by the time the layout places its pane.
function mountStream(height) {
  const view = new View();
  view.scrollHeight = height;
  const tracker = followBottom(view, {});
  const resize = observer.resize;
  return { view, resize, ...tracker };
}
const parent = mountStream(900);
parent.view.scrollTop = 80;
parent.view.scroll();
const worker = mountStream(1200);
const reasoning = mountStream(800);
assert.equal(worker.view.scrollTop, 900);
assert.equal(reasoning.view.scrollTop, 500);
reasoning.view.scrollHeight += 250;
reasoning.resize();
assert.equal(reasoning.view.scrollTop, 750, 'reasoning follows after its viewport stops growing');
reasoning.view.scrollTop = 100;
reasoning.view.scroll();
for (const panel of [parent, worker, reasoning]) {
  panel.view.scrollHeight += 200;
  panel.resize();
}
assert.equal(parent.view.scrollTop, 80, 'spawning does not move the parent');
assert.equal(worker.view.scrollTop, 1100, 'reading nested output does not pause the worker');
assert.equal(reasoning.view.scrollTop, 100);
reasoning.view.scrollTop = 950;
reasoning.view.scroll();
reasoning.view.scrollHeight += 150;
reasoning.resize();
assert.equal(reasoning.view.scrollTop, 1100, 'returning to the bottom resumes nested follow');
for (const panel of [parent, worker, reasoning]) panel.disconnect();
console.log('ok independent auto-follow for newly spawned panes and nested streams');
