/** Binary tiling tree. `row` = children side by side, `col` = stacked. */
export type Dir = 'row' | 'col';
export type Layout =
  | { t: 'leaf'; pane: string }
  | {
      t: 'split'; id: string; dir: Dir; ratio: number; a: Layout; b: Layout;
      /** Root of a chat's companion group. The first pane is the lead. */
      side?: string;
      /** Ratio follows pane weights (rebalance) until the user drags the divider. */
      auto?: boolean;
      /** Automatic placement may change direction as the available space changes. */
      adaptive?: boolean;
      /** Preserve the extra space assigned to reports and other non-chat content. */
      weighted?: boolean;
    };

/** How much height a pane gets in a companion column, relative to a chat (1). */
export type Weight = (pane: string) => number;

/** Share of the width the agent's own chat keeps when its companion column opens. */
const MAIN_SHARE = 0.6;

// Restored split IDs survive reloads, so a session-local counter alone can collide.
let n = 0;
const sid = () => 's' + Date.now().toString(36) + '-' + (n++).toString(36);

export const leaf = (pane: string): Layout => ({ t: 'leaf', pane });

export function stack(panes: string[], dir: Dir): Layout {
  if (panes.length === 1) return leaf(panes[0]);
  return { t: 'split', id: sid(), dir, ratio: 1 / panes.length, a: leaf(panes[0]), b: stack(panes.slice(1), dir), auto: true };
}

const contains = (node: Layout, pane: string): boolean =>
  node.t === 'leaf' ? node.pane === pane : contains(node.a, pane) || contains(node.b, pane);

// ───────── pixel-aware placement ─────────

/** The pane area's size in pixels (PaneArea keeps it current), so splits can respect real sizes. */
let viewport = { w: 1400, h: 850 };
export function setViewport(w: number, h: number) { if (w > 0 && h > 0) viewport = { w, h }; }
/** Smallest pane worth making: narrower or shorter than this and a split goes elsewhere. */
export const MIN_W = 380;
export const MIN_H = 240;

const perp = (d: Dir): Dir => (d === 'row' ? 'col' : 'row');
const px = (r: Rect) => ({ w: r.w * viewport.w, h: r.h * viewport.h });
/** Split a block along its longer side (in pixels): wide → side by side, tall → stacked. */
const longer = (r: Rect): Dir => { const p = px(r); return p.w >= p.h * 1.15 ? 'row' : 'col'; };
const fits = (r: Rect, d: Dir) => { const p = px(r); return d === 'row' ? p.w / 2 >= MIN_W : p.h / 2 >= MIN_H; };

/**
 * A layout's units: each top-level pane together with its companion block (a `side` split) counts
 * as one block that new panes go beside, never inside, so an agent and what it opened stay together.
 */
function units(node: Layout, r: Rect = { x: 0, y: 0, w: 1, h: 1 }, out: { node: Layout; r: Rect }[] = []) {
  if (node.t === 'leaf' || node.side) { out.push({ node, r }); return out; }
  if (node.dir === 'row') {
    units(node.a, { ...r, w: r.w * node.ratio }, out);
    units(node.b, { ...r, x: r.x + r.w * node.ratio, w: r.w * (1 - node.ratio) }, out);
  } else {
    units(node.a, { ...r, h: r.h * node.ratio }, out);
    units(node.b, { ...r, y: r.y + r.h * node.ratio, h: r.h * (1 - node.ratio) }, out);
  }
  return out;
}

const replace = (node: Layout, target: Layout, by: Layout): Layout =>
  node === target ? by : node.t === 'leaf' ? node : { ...node, a: replace(node.a, target, by), b: replace(node.b, target, by) };

/**
 * Place `panes` (new top-level panes: chats, resources, artifacts) as a new block beside a unit.
 * With `dir` (the user asked: "to the right", "below") it goes beside the unit holding `near` in
 * that direction. Without, Ankr picks: the unit holding `near` unless it is much smaller than the
 * largest or too small to halve, else the largest unit; split along its longer side, so panes stay
 * usable instead of halving one spot into slivers.
 */
export function place(root: Layout | null, panes: string[], near?: string, dir?: Dir): Layout {
  if (!root) return stack(panes, 'row');
  const all = units(root);
  const area = (u: { r: Rect }) => { const p = px(u.r); return p.w * p.h; };
  const largest = all.reduce((a, b) => (area(b) > area(a) ? b : a));
  let target = near ? all.find((u) => contains(u.node, near)) : undefined;
  let d = dir;
  if (!d) {
    const ok = (u: { r: Rect }) => fits(u.r, longer(u.r));
    if (!target || !ok(target) || area(target) < 0.75 * area(largest)) target = largest;
    d = longer(target.r);
    if (!fits(target.r, d) && fits(target.r, perp(d))) d = perp(d);
  }
  target ??= largest;
  const group = stack(panes, perp(d));
  return replace(root, target.node, { t: 'split', id: sid(), dir: d, adaptive: !dir, ratio: 1 - panes.length / (panes.length + 1), a: target.node, b: group });
}

/**
 * Put `panes` (what an agent opened: subagents, a report) in `parent`'s companion block, created on
 * first use: to the right of a wide parent, below a tall one, so the parent keeps most of its space
 * and everything it spawned shares the rest. `top` puts them before what is already there.
 * Returns null if `parent` isn't in the layout.
 */
export function attach(root: Layout, parent: string, panes: string[], top = false): Layout | null {
  if (!contains(root, parent)) return null;
  const rect = computeRects(root).panes[parent];
  const walk = (node: Layout): Layout => {
    if (node.t === 'leaf') {
      if (node.pane !== parent) return node;
      const d = rect && !fits(rect, 'row') && fits(rect, 'col') ? 'col' : rect ? longer(rect) : 'row';
      return { t: 'split', id: sid(), dir: d, ratio: MAIN_SHARE, a: node, b: stack(panes, perp(d)), side: parent };
    }
    if (node.side === parent) {
      const inner = perp(node.dir);
      const group = stack(panes, inner);
      const b: Layout = { t: 'split', id: sid(), dir: inner, ratio: 0.5, a: top ? group : node.b, b: top ? node.b : group, auto: true };
      return { ...node, b };
    }
    return { ...node, a: walk(node.a), b: walk(node.b) };
  };
  return walk(root);
}

/** Re-split auto splits by the weight of the panes on each side, so a column shares its space fairly. */
export function rebalance(node: Layout, weight: Weight): Layout {
  if (node.t === 'leaf') return node;
  const a = rebalance(node.a, weight);
  const b = rebalance(node.b, weight);
  if (!node.auto) return { ...node, a, b };
  const left = paneIds(a), right = paneIds(b);
  const wa = left.reduce((n, p) => n + weight(p), 0);
  const wb = right.reduce((n, p) => n + weight(p), 0);
  return { ...node, a, b, weighted: wa !== left.length || wb !== right.length, ratio: wa + wb > 0 ? wa / (wa + wb) : 0.5 };
}

export function insertAt(node: Layout, target: string, insert: Layout, dir: Dir): Layout {
  if (node.t === 'leaf') return node.pane === target ? { t: 'split', id: sid(), dir, ratio: 0.5, a: node, b: insert } : node;
  return { ...node, a: insertAt(node.a, target, insert, dir), b: insertAt(node.b, target, insert, dir) };
}

export function removePane(node: Layout, pane: string): Layout | null {
  if (node.t === 'leaf') return node.pane === pane ? null : node;
  const a = removePane(node.a, pane);
  const b = removePane(node.b, pane);
  if (!a) return b;
  if (!b) return node.side && a.t === 'split' ? { ...a, side: node.side } : a;
  return { ...node, a, b };
}

/** Commit the visible arrangement only when a divider is dragged. */
export function setRatio(node: Layout, id: string, ratio: number, size = viewport): Layout {
  return updateRatio(arrange(node, size, id), id, ratio);
}

function updateRatio(node: Layout, id: string, ratio: number): Layout {
  if (node.t === 'leaf') return node;
  if (node.id === id) return { ...node, ratio, auto: false, adaptive: false };
  return { ...node, a: updateRatio(node.a, id, ratio), b: updateRatio(node.b, id, ratio) };
}

export function paneIds(node: Layout): string[] {
  return node.t === 'leaf' ? [node.pane] : [...paneIds(node.a), ...paneIds(node.b)];
}

export interface Rect { x: number; y: number; w: number; h: number }
export interface DividerRect extends Rect { id: string; dir: Dir; pos: number }

/** Flatten the tree into fractional rects so panes can be absolutely positioned (and animate between layouts). */
export function computeRects(node: Layout, r: Rect = { x: 0, y: 0, w: 1, h: 1 }, panes: Record<string, Rect> = {}, dividers: DividerRect[] = []) {
  if (node.t === 'leaf') {
    panes[node.pane] = r;
  } else if (node.dir === 'row') {
    const aw = r.w * node.ratio;
    computeRects(node.a, { ...r, w: aw }, panes, dividers);
    computeRects(node.b, { ...r, x: r.x + aw, w: r.w - aw }, panes, dividers);
    dividers.push({ ...r, id: node.id, dir: 'row', pos: r.x + aw });
  } else {
    const ah = r.h * node.ratio;
    computeRects(node.a, { ...r, h: ah }, panes, dividers);
    computeRects(node.b, { ...r, y: r.y + ah, h: r.h - ah }, panes, dividers);
    dividers.push({ ...r, id: node.id, dir: 'col', pos: r.y + ah });
  }
  return { panes, dividers };
}

/** A tab strip takes 34px out of the pane below it. */
export const TAB_H = 34;
type Size = { w: number; h: number };
type Split = Extract<Layout, { t: 'split' }>;

/** An automatic group can reflow until it hits a dragged divider, an explicit split,
 * a weighted report, or a different chat's companion group. */
function flexible(node: Layout, root = true): boolean {
  if (node.t === 'leaf') return true;
  if (node.side && (!root || node.auto === false)) return false;
  if (!node.side && !node.auto && !node.adaptive) return false;
  return !node.weighted && flexible(node.a, false) && flexible(node.b, false);
}

/** Compare rows and columns of tiles. Keep a whole strip for the lead when it fits
 * comfortably. A compact 2×2 workspace can instead show the lead and three workers. */
function chooseGrid(total: number, companion: boolean, { w, h }: Size) {
  const cols = Math.max(1, Math.floor((w + 1e-6) / MIN_W));
  const rows = Math.max(1, Math.floor((h + 1e-6) / MIN_H));
  const overflow = cols * rows < total;
  // If the tabs cost us a row, only shorten the last column. The other workers
  // can still use the full height (e.g. three rows at 720px).
  const tabRows = Math.max(1, Math.floor((h + 1e-6) / (MIN_H + TAB_H)));
  const dense = overflow && tabRows < rows;
  const count = dense ? (cols - 1) * rows + tabRows : Math.min(total, cols * rows);
  if (count === 1) return null;
  let best: { dir: Dir; sizes: number[]; share: number; cost: number } | undefined;
  if (dense) {
    const sizes = Array<number>(cols).fill(rows);
    sizes[cols - 1] = tabRows;
    return { dir: 'row' as const, sizes, share: 1 / cols, count, singles: Math.max(companion ? 1 : 0, count - tabRows) };
  }
  for (const dir of ['row', 'col'] as const) {
    const row = dir === 'row';
    const limit = row ? cols : rows;
    const across = row ? rows : cols;
    const min = row ? MIN_W / w : (overflow ? MIN_H + TAB_H : MIN_H) / h;
    for (let strips = 1; strips <= Math.min(limit, count); strips++) {
      if (strips * across < count) continue;
      const lead = companion && strips > 1 && (strips - 1) * across >= count - 1;
      // A dedicated lead gets 1.5 times the space of each worker strip.
      const share = lead ? Math.min(1 - min * (strips - 1), 1.5 / (strips + 0.5)) : 1 / strips;
      const sizes: number[] = [];
      let cost = 0;
      for (let i = 0, left = count; i < strips; i++) {
        const n = !i && lead ? 1 : Math.floor(left / (strips - i));
        sizes.push(n);
        left -= n;
        const fraction = !i ? share : (1 - share) / (strips - 1);
        const aspect = row ? (w * fraction) / (h / n) : (w / n) / (h * fraction);
        // Prefer readable line lengths and discourage very tall or very flat tiles.
        cost += n * Math.log(aspect / 1.45) ** 2;
      }
      if (companion && !lead) cost += count * 0.45;
      if (companion && row !== (w >= h * 1.15)) cost += count * 0.16;
      if (!best || cost < best.cost) best = { dir, sizes, share, cost };
    }
  }

  return { ...best!, count, singles: companion ? 1 : 0 };
}

function tile(node: Split, size: Size): Layout {
  const ids = paneIds(node);
  const grid = chooseGrid(ids.length, !!node.side, size);
  if (!grid) return node;
  const { dir, sizes, share, count, singles } = grid;

  // Each existing split separates two consecutive panes in reading order. Reuse
  // that boundary's ID so dragging a projected divider addresses the right panes.
  const boundaries: string[] = [];
  function visit(t: Layout) {
    if (t.t === 'leaf') return;
    visit(t.a);
    boundaries.push(t.id);
    visit(t.b);
  }
  visit(node);
  const split = (a: Layout, b: Layout, dir: Dir, ratio: number, at: number, adaptive = false): Split =>
    ({ t: 'split', a, b, dir, ratio, id: boundaries[at - 1], adaptive });
  let next = 0;
  function strip(n: number, remaining: number): Layout {
    // Spread overflow across the last slots. Each tab group retains every pane.
    const start = next;
    next += start < singles ? 1 : Math.floor((ids.length - next) / remaining);
    let slot = leaf(ids[next - 1]);
    for (let i = next - 2; i >= start; i--) slot = split(leaf(ids[i]), slot, 'row', 0.5, i + 1, true);
    const at = next;
    return n === 1 ? slot : split(slot, strip(n - 1, remaining - 1), perp(dir), 1 / n, at);
  }
  function build(i: number, remaining: number): Layout {
    const first = strip(sizes[i], remaining);
    const at = next;
    return i === sizes.length - 1 ? first
      : split(first, build(i + 1, remaining - sizes[i]), dir, i === 0 ? share : 1 / (sizes.length - i), at);
  }
  const result = build(0, count) as Split;
  return node.side ? { ...result, side: node.side } : result;
}

/** A single row needs extra height only when it has to show a tab bar. */
function rowWidth(node: Layout): number {
  if (node.t === 'leaf') return MIN_W;
  return node.dir === 'row' ? rowWidth(node.a) + rowWidth(node.b) : Infinity;
}

function fitRatio(node: Split, w: number, h: number) {
  const row = node.dir === 'row';
  const span = row ? w : h;
  const minimum = (child: Layout) => row ? MIN_W : MIN_H + (rowWidth(child) > w + 1e-6 ? TAB_H : 0);
  const a = minimum(node.a), b = minimum(node.b);
  if (span + 1e-6 < a + b) return null;
  return Math.max(a / span, Math.min(1 - b / span, node.ratio));
}

function hasDivider(node: Layout, id: string): boolean {
  return node.t === 'split' && (node.id === id || hasDivider(node.a, id) || hasDivider(node.b, id));
}

function arrange(node: Layout, size: Size, dragged?: string): Layout {
  if (node.t === 'leaf') return node;
  // A drag commits just its grid. Other automatic groups remain free to reflow.
  if (dragged && !hasDivider(node, dragged)) return node;
  if (flexible(node)) return tile(node, size);
  if (node.id === dragged) return node;
  const row = node.dir === 'row';
  const span = row ? size.w : size.h;
  const ratio = fitRatio(node, size.w, size.h);
  if (ratio === null) return node;
  const child = (f: number) => row ? { ...size, w: span * f } : { ...size, h: span * f };
  return { ...node, a: arrange(node.a, child(ratio), dragged), b: arrange(node.b, child(1 - ratio), dragged) };
}

/** Adapt the saved split tree to the available pixels without rewriting user ratios.
 * Only the branches that don't fit become tabs. Resizing back restores the same splits. */
export function displayLayout(root: Layout, focus: string | null, tabs = false, recent: string[] = [], size = viewport) {
  const groups: Record<string, string[]> = {};
  function fit(node: Layout, width: number, height: number): Layout {
    if (node.t === 'leaf') return node;
    const row = node.dir === 'row';
    const ratio = tabs ? null : fitRatio(node, width, height);
    if (ratio === null) {
      const ids = paneIds(node);
      const active = (focus && ids.includes(focus) ? focus : recent.find(id => ids.includes(id))) ?? ids[0];
      groups[active] = ids;
      return leaf(active);
    }
    return { ...node, ratio,
      a: fit(node.a, row ? width * ratio : width, row ? height : height * ratio),
      b: fit(node.b, row ? width * (1 - ratio) : width, row ? height : height * (1 - ratio)) };
  }
  return { ...computeRects(fit(tabs ? root : arrange(root, size), size.w, size.h)), groups };
}
