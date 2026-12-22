import assert from 'node:assert/strict';
const L = await import(new URL('../src/lib/layout.ts', import.meta.url).href);
const { place, attach, computeRects, removePane, setViewport, paneIds, MIN_W, MIN_H } = L;
let n = 0; const ok = (m) => { n++; console.log('ok', m); };
const px = (lay, W, H) => Object.fromEntries(Object.entries(computeRects(lay).panes).map(([k, r]) => [k, { w: Math.round(r.w * W), h: Math.round(r.h * H), x: r.x, y: r.y }]));

// 1. Repeated "new chat" (focus on the newest) fills the screen as a grid, no slivers
setViewport(1600, 900);
let lay = null;
for (let i = 1; i <= 6; i++) lay = place(lay, [`c${i}`], i > 1 ? `c${i - 1}` : undefined);
let sizes = px(lay, 1600, 900);
const ws = Object.values(sizes).map((s) => s.w), hs = Object.values(sizes).map((s) => s.h);
assert.ok(Math.min(...ws) >= MIN_W, `narrowest ${Math.min(...ws)}px`);
assert.ok(Math.min(...hs) >= MIN_H, `shortest ${Math.min(...hs)}px`);
assert.ok(Math.max(...ws) / Math.min(...ws) <= 2.01 && Math.max(...hs) / Math.min(...hs) <= 2.01, `even-ish: ${JSON.stringify(sizes)}`);
ok(`6 new chats → no pane under ${MIN_W}×${MIN_H}px, sizes within 2× (${Object.values(sizes).map((s) => `${s.w}×${s.h}`).join(', ')})`);

// 2. The old way for comparison: halving the focused pane side by side 6 times gives slivers
// (documented only: 1600/32 = 50px wide)

// 3. Companion: a wide parent gets a column to the right; a tall narrow one gets it below
setViewport(1600, 900);
lay = place(null, ['main']);
lay = attach(lay, 'main', ['s1', 's2']);
let r = px(lay, 1600, 900);
assert.ok(r.s1.x > r.main.x && r.s1.w < r.main.w, 'subagents to the right of a wide parent');
assert.equal(r.s1.x, r.s2.x, 'subagents stacked in one column');
setViewport(700, 1000);
lay = attach(place(null, ['tall']), 'tall', ['t1']);
r = px(lay, 700, 1000);
assert.ok(r.t1.y > r.tall.y && r.t1.x === r.tall.x, 'tall narrow parent: subagents below');
lay = attach(lay, 'tall', ['t2']);
r = px(lay, 700, 1000);
assert.equal(r.t1.y, r.t2.y, 'more subagents below sit side by side');
ok('companion block: right of a wide parent, below a tall narrow one; later batches join it');

// 4. A new chat never lands inside another chat's group (focus on a subagent)
setViewport(1600, 900);
lay = attach(place(null, ['A']), 'A', ['A.s1', 'A.s2']);
lay = place(lay, ['B'], 'A.s2');
const groupA = (node) => node.t === 'split' && node.side === 'A' ? node : node.t === 'split' ? groupA(node.a) || groupA(node.b) : null;
assert.deepEqual(paneIds(groupA(lay)).sort(), ['A', 'A.s1', 'A.s2'], 'A and its subagents still one block');
assert.ok(!paneIds(groupA(lay)).includes('B'));
ok('new chat placed beside a group, never inside it, even when a subagent had focus');

// 5. Explicit side is honoured; auto avoids the small pane
lay = place(place(null, ['A']), ['B'], 'A', 'col');
r = px(lay, 1600, 900);
assert.ok(r.B.y > r.A.y && r.A.x === r.B.x, 'explicit below');
lay = place(null, ['big']);
lay = place(lay, ['small'], 'big', 'row');
lay = place(lay, ['tiny'], 'small', 'row'); // explicit: user asked
lay = place(lay, ['auto'], 'tiny');       // auto: tiny is too small, goes to the largest
r = px(lay, 1600, 900);
assert.ok(r.auto.w >= MIN_W && r.auto.h >= MIN_H, `auto placement found room: ${JSON.stringify(r.auto)}`);
ok('explicit direction honoured; automatic placement skips panes too small to halve');

// 6. Removing panes collapses cleanly
lay = attach(place(null, ['A']), 'A', ['A.s1']);
lay = removePane(removePane(lay, 'A.s1'), 'nothing');
assert.deepEqual(paneIds(lay), ['A']);
ok('closing the last subagent gives the parent its space back');

// Projection changes only what is visible, even if a divider has been adjusted by hand.
setViewport(1500, 900);
lay = attach(place(null, ['lead']), 'lead', ['worker1', 'worker2']);
lay = L.setRatio(lay, lay.id, 0.68);
const saved = structuredClone(lay);
const project = (w, h, focus, tabs = false, recent = []) => L.displayLayout(lay, focus, tabs, recent, {w,h});
let view = project(1120, 360, 'worker2');
assert.deepEqual(Object.keys(view.panes), ['lead', 'worker2']);
assert.deepEqual(view.groups.worker2, ['worker1', 'worker2']);
assert.equal(view.dividers.length, 1);
assert.ok(Math.round(view.panes.worker2.w * 1120) >= MIN_W);
assert.deepEqual(project(1120, 360, 'lead', false, ['worker2']).groups.worker2, view.groups.worker2);
view = project(420, 320, 'worker1');
assert.deepEqual(view.groups.worker1, paneIds(lay));
assert.equal(view.dividers.length, 0);
assert.deepEqual(project(1500, 900, 'worker2', true).groups.worker2, paneIds(lay));
assert.deepEqual(project(1500, 900, 'lead').panes, computeRects(saved).panes);
assert.deepEqual(lay, saved);
ok('narrow splits use tabs, retain the selected worker and restore original proportions');

// Cover arbitrary combinations of user-created and automatic splits.
for (let i = 0; i < 10; i++) lay = place(lay, ['chat' + i], 'lead', i % 2 ? 'col' : 'row');
for (const [w, h] of [[420, 310], [960, 720], [1280, 800], [1920, 1080]]) {
  for (const id of paneIds(lay)) {
    const { panes, groups } = project(w, h, id);
    assert.ok(panes[id]);
    assert.deepEqual(Object.keys(panes).flatMap(k => groups[k] ?? [k]).sort(), paneIds(lay).sort());
    for (const [key, rect] of Object.entries(panes)) {
      assert.ok(Math.round(rect.w * w) >= MIN_W);
      assert.ok(Math.round(rect.h * h) - (groups[key] ? 34 : 0) >= MIN_H);
    }
  }
}
ok('every pane stays reachable and the focused pane is visible after resizing');

// A batch can arrive over several frames. Its display should depend on the available
// space and the number of workers, not which ones happened to arrive together.
lay = attach(attach(L.leaf('lead'), 'lead', ['one']), 'lead', ['two', 'three']);
const laptop = project(1128, 660, 'lead');
assert.equal(Object.keys(laptop.panes).length, 4);
assert.ok(Object.values(laptop.panes).every(r => r.w === 0.5 && r.h === 0.5));
lay = L.rebalance(attach(lay, 'lead', ['four']), () => 1);
const wide = project(1600, 900, 'lead');
assert.equal(wide.panes.lead.h, 1);
assert.equal(wide.panes.one.h, 0.5);
assert.equal(wide.panes.four.h, 0.5);
assert.ok(wide.panes.lead.w > wide.panes.one.w);
assert.ok(wide.panes.one.x < wide.panes.four.x);
assert.deepEqual(project(1128, 660, 'four').groups.four, ['three','four']);
assert.deepEqual(project(1600, 900, 'lead'), wide);
const tall = project(700, 1250, 'lead');
assert.equal(Object.keys(tall.panes).length, 5);
assert.ok(Object.values(tall.panes).every(r => r.w === 1));
lay = removePane(lay, 'two');
assert.deepEqual(project(1128, 660, 'lead').groups, {});
ok('workers use multiple columns, reflow on rotation and reclaim space after cancellation');

for (let count = 2; count <= 12; count++) {
  const ids = Array.from({length:count}, (_,i) => 'p'+i);
  lay = attach(L.leaf('p0'), 'p0', ids.slice(1));
  for (const [w,h] of [[440,480],[440,720],[760,548],[1128,660],[1280,720],[1600,900],[1900,1080]]) {
    const screen = project(w,h,ids.at(-1));
    const shown = Object.keys(screen.panes);
    assert.ok(screen.panes[ids.at(-1)]);
    assert.deepEqual(shown.flatMap(id=>screen.groups[id] ?? [id]), ids);
    const capacity = Math.floor(w / MIN_W) * Math.floor(h / MIN_H);
    if (count <= capacity) assert.equal(shown.length, count);
    if (shown.length > 1) assert.ok(screen.panes.p0 && !screen.groups.p0);
    for (const [id,r] of Object.entries(screen.panes)) {
      assert.ok(Math.round(w*r.w) >= MIN_W);
      assert.ok(Math.round(h*r.h) - (screen.groups[id] ? L.TAB_H : 0) >= MIN_H);
    }
    for (const d of screen.dividers) {
      const ratio = d.dir === 'row' ? (d.pos-d.x)/d.w : (d.pos-d.y)/d.h;
      const dragged = L.setRatio(lay,d.id,ratio,{w,h});
      const after = L.displayLayout(dragged, ids.at(-1), false, [], {w,h});
      assert.deepEqual(after.groups,screen.groups);
      for (const id of shown) for (const k of ['x','y','w','h'])
        assert.ok(Math.abs(screen.panes[id][k] - after.panes[id][k]) < 1e-6, 'grabbing a divider must not reshuffle panes');
    }
  }
}
ok('automatic grids use available slots, preserve focus and stay stable when dragging');

lay = null;
for (let i=0; i<6; i++) lay = place(lay,['chat'+i]);
assert.equal(Object.keys(project(1200,620,'chat4').panes).length,6);
lay = place(L.leaf('left'),['right'],'left','row');
assert.ok(project(800,1100,'right').panes.right.x > 0, 'keep explicit horizontal split on tall screens');
ok('automatic chats fill the available grid while explicit splits retain their direction');

console.log(`${n} layout checks passed`);
