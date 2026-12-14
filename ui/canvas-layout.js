// The canvas's default placement and its edge routing (#流水线:#42 ③, shangxinha
// f9460d61): a flow opens as a straight, vertical top-to-bottom drawing. Rows are the
// topological depth of each node (the entry first), one row per step, nodes of one
// depth side by side; a back edge is one straight dashed line, every other edge is
// one straight line from a node's border to the next node's border. Nothing here
// reaches into the page: pure functions over {nodes: [{id}], edges: [{from, to}]}.
//
// Positions are the view's, never the file's (#42 ②): the canvas keeps them in memory
// only.
export const NODE_W = 190;
export const NODE_H = 60;
export const GAP_X = 70; // between two nodes of one row
export const GAP_Y = 70; // between two rows
export const MARGIN = 30;

// Topological depth: the entry is 0; every other node is 1 + the least depth of the
// nodes with an edge into it. A pointer settled earlier makes the graph acyclic (a
// back edge, or a node in a cycle, cannot lower a depth already fixed), so the walk
// always terminates; with no entry the depth starts at the sources in file order.
export function depths({ nodes = [], edges = [] } = {}, entry = null) {
  const ids = nodes.map((n) => n.id);
  const preds = new Map(ids.map((id) => [id, []]));
  for (const e of edges) if (preds.has(e.to) && preds.has(e.from)) preds.get(e.to).push(e.from);
  const depth = new Map();
  if (entry && ids.includes(entry)) depth.set(entry, 0);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of ids) {
      if (id === entry && depth.has(id)) continue;
      const known = preds.get(id).filter((p) => depth.has(p)).map((p) => depth.get(p) + 1);
      if (!known.length) {
        if (!depth.has(id) && !preds.get(id).length) { depth.set(id, 0); changed = true; }
        continue;
      }
      const d = Math.min(...known);
      if (depth.get(id) !== d) { depth.set(id, d); changed = true; }
    }
  }
  // nodes no path reaches (a pure cycle with no source): after the deepest node
  const fallback = depth.size ? Math.max(...depth.values()) + 1 : 0;
  for (const id of ids) if (!depth.has(id)) depth.set(id, fallback);
  return depth;
}

// #96 (shangxinha: 「画布节点太多就看不到下面的节点了」): a layer with many nodes wraps.
// One row per depth stays the rule, but a row no longer grows without bound: past
// MAX_PER_ROW nodes it folds into a grid inside the same layer (rows of up to
// MAX_PER_ROW, all sharing the layer's centre line). A layer of 8 nodes is two rows
// of 4; a flow of 12 layers is narrower than the old single-row-per-layer drawing.
// `perRow` defaults to MAX_PER_ROW; a caller may pass fewer (a narrower viewport).
export const MAX_PER_ROW = 4;
export const ZOOM_MIN = 0.15; // 适应全图 may shrink this far; the ± buttons stop at 0.4
export const ZOOM_MAX = 2;

export function layout({ nodes = [], edges = [] } = {}, entry = null, opts = {}) {
  const depth = depths({ nodes, edges }, entry);
  const perRow = Math.max(1, Math.floor(Number(opts?.perRow) || MAX_PER_ROW));
  const all = new Map();
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0;
    if (!all.has(d)) all.set(d, []);
    all.get(d).push(n.id);
  }
  const order = [...all.keys()].sort((a, b) => a - b);
  // each layer's nodes split into stripes of `perRow`
  const stripes = [];
  for (const d of order) {
    const ids = all.get(d);
    for (let i = 0; i < ids.length; i += perRow) stripes.push({ depth: d, ids: ids.slice(i, i + perRow) });
  }
  const widest = Math.max(1, ...stripes.map((s) => s.ids.length));
  const rowW = widest * NODE_W + (widest - 1) * GAP_X;
  const pos = new Map();
  stripes.forEach((s, stripe) => {
    const ids = s.ids;
    const w = ids.length * NODE_W + (ids.length - 1) * GAP_X;
    const left = MARGIN + (rowW - w) / 2;
    const y = MARGIN + stripe * (NODE_H + GAP_Y);
    ids.forEach((id, i) => pos.set(id, { x: Math.round(left + i * (NODE_W + GAP_X)), y, row: stripe, col: i, depth: s.depth }));
  });
  const outDepth = {};
  for (const [d, ids] of all) for (const id of ids) outDepth[id] = d;
  return { pos: Object.fromEntries(pos), depth: outDepth, rowCount: stripes.length, layerCount: order.length, perRow };
}

// The bounding box of every placed box: {x, y, w, h} (null for no positions).
export function bounds(pos) {
  const ps = Object.values(pos ?? {}).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!ps.length) return null;
  const x = Math.min(...ps.map((p) => p.x));
  const y = Math.min(...ps.map((p) => p.y));
  const x2 = Math.max(...ps.map((p) => p.x + NODE_W));
  const y2 = Math.max(...ps.map((p) => p.y + NODE_H));
  return { x, y, w: x2 - x, h: y2 - y };
}

// #96 viewport geometry, pure: the canvas is `view.w × view.h` px on screen; graph
// coordinates map to screen as sx = pan.x + x·zoom, sy = pan.y + y·zoom. `zoom` is
// clamped to [min, max]; `pan` is rounded to whole pixels so DOM rects stay exact.
export const clampZoom = (z, min = ZOOM_MIN, max = ZOOM_MAX) => Math.min(max, Math.max(min, Number.isFinite(z) ? z : 1));
export const toScreen = (pan, zoom, p) => ({ x: pan.x + p.x * zoom, y: pan.y + p.y * zoom });
export const toGraph = (pan, zoom, p) => ({ x: (p.x - pan.x) / zoom, y: (p.y - pan.y) / zoom });

// Drag the empty canvas by (dx, dy) screen pixels: the drawing moves with the pointer.
export function panBy(pan, dx, dy) {
  return { x: Math.round(pan.x + dx), y: Math.round(pan.y + dy) };
}

// Zoom to `nextZoom` keeping the graph point under `at` (a screen point) where it is:
// at = pan' + graph·nextZoom. The graph point is taken with the current pan/zoom, so
// the anchor never drifts; pan is rounded, the graph point under the pointer stays
// within half a pixel.
export function zoomAt(pan, zoom, nextZoom, at, { min = ZOOM_MIN, max = ZOOM_MAX } = {}) {
  const z = clampZoom(nextZoom, min, max);
  const g = toGraph(pan, zoom, at);
  return { zoom: z, pan: { x: Math.round(at.x - g.x * z), y: Math.round(at.y - g.y * z) } };
}

// 适应全图: the zoom and pan that put `box` (the graph's bounding box) inside a
// `view.w × view.h` viewport with `pad` px on every side. Never zooms in past 1
// (a small flow is not blown up by the button; opening a flow keeps 1.0 too); may go
// down to `min` (ZOOM_MIN) for a large graph. The box is centred in the viewport.
export function fitView(box, view, { pad = 24, min = ZOOM_MIN, max = ZOOM_MAX } = {}) {
  const cur = { zoom: 1, pan: { x: 0, y: 0 } };
  if (!box || !(box.w > 0) || !(box.h > 0) || !(view?.w > 0) || !(view?.h > 0)) return cur;
  const availW = Math.max(1, view.w - 2 * pad);
  const availH = Math.max(1, view.h - 2 * pad);
  const zoom = clampZoom(Math.min(1, Math.abs(availW / box.w), Math.abs(availH / box.h)), min, Math.min(max, 1));
  const pan = {
    x: Math.round((view.w - box.w * zoom) / 2 - box.x * zoom),
    y: Math.round((view.h - box.h * zoom) / 2 - box.y * zoom),
  };
  return { zoom, pan };
}

// Does every node's screen rectangle lie inside the viewport [0, view.w] × [0, view.h]?
export function allInside(pos, pan, zoom, view, { pad = 0 } = {}) {
  return Object.values(pos ?? {}).every((p) => {
    const a = toScreen(pan, zoom, p);
    return a.x >= pad - 0.5 && a.y >= pad - 0.5 && a.x + NODE_W * zoom <= view.w - pad + 0.5 && a.y + NODE_H * zoom <= view.h - pad + 0.5;
  });
}

// The minimap: the whole graph's box fitted into a map of `map.w × map.h`, and the
// current viewport (in graph coordinates: from toGraph(pan, zoom, {0,0}) to
// toGraph(pan, zoom, view)) mapped into that same box, clamped to it.
export function minimap(pos, pan, zoom, view, map, { pad = 6 } = {}) {
  const box = bounds(pos);
  const out = { box, scale: 1, offset: { x: 0, y: 0 }, viewport: null, map };
  if (!box || !(map?.w > 0) || !(map?.h > 0)) return out;
  const scale = Math.min((map.w - 2 * pad) / box.w, (map.h - 2 * pad) / box.h);
  const offset = { x: (map.w - box.w * scale) / 2 - box.x * scale, y: (map.h - box.h * scale) / 2 - box.y * scale };
  out.scale = scale;
  out.offset = offset;
  const g1 = toGraph(pan, zoom, { x: 0, y: 0 });
  const g2 = toGraph(pan, zoom, { x: view.w, y: view.h });
  const x = offset.x + g1.x * scale;
  const y = offset.y + g1.y * scale;
  out.viewport = { x: Math.max(0, x), y: Math.max(0, y), w: Math.max(1, Math.min(map.w, offset.x + g2.x * scale) - Math.max(0, x)), h: Math.max(1, Math.min(map.h, offset.y + g2.y * scale) - Math.max(0, y)) };
  return out;
}

// Clicking the minimap at (mx, my): the pan that puts that graph point in the middle
// of the viewport (the graph point is read with the same map it was drawn on).
export function minimapPan(pos, zoom, view, map, click, { pad = 6 } = {}) {
  const m = minimap(pos, { x: 0, y: 0 }, zoom, view, map, { pad });
  if (!m.box) return { x: 0, y: 0 };
  const gx = (click.x - m.offset.x) / m.scale;
  const gy = (click.y - m.offset.y) / m.scale;
  return { x: Math.round(view.w / 2 - gx * zoom), y: Math.round(view.h / 2 - gy * zoom) };
}

const boxOf = (p) => (p ? { x: p.x, y: p.y, w: NODE_W, h: NODE_H } : null);
const centreX = (b) => b.x + b.w / 2;

// Which edges are back edges (straight, dashed)? A forward edge runs from its
// source's row to a later row; every other one is a back edge: a return to an
// earlier row, or an edge inside one row. `pitch` is how far one hop travels
// downwards, which is what a back edge's return has to clear once it has dropped
// below the boxes (see `routeEdges`).
export function backEdgeFlags({ edges = [] } = {}, pos) {
  return edges.map((e) => {
    const a = pos[e.from];
    const b = pos[e.to];
    if (!a || !b) return false;
    // #96: with a layer's `depth` known, a forward hop is into a strictly later layer;
    // a drop to a lower stripe of the SAME layer (a wrapped grid) is not a return.
    // Without depth (bare x/y boxes, #54) the stripe row is the only row there is.
    if (Number.isInteger(a.depth) && Number.isInteger(b.depth)) return b.depth < a.depth;
    return b.row <= a.row;
  });
}

// Every edge as straight segments (#42 ③). A forward edge is ONE line from the lower
// box's bottom edge to the upper box's top edge; the two points are kept on the side
// that holds both boxes' centres (left of a box's left edge, or right of its right
// edge) so the line passes over no node of a row in between. A back edge is the one
// dashed route: down from its source's bottom edge, then straight up into its
// target's bottom edge along a lane outside every box the return passes. Nothing
// curves; every end sits on a border.
export const BACK_GAP = 28;

// Where a straight line may cross a box's top or bottom edge without running over
// any box: it may be anywhere on the edge but must not enter the box's row. A
// horizontal move is no move at all, so the test is the intersection of the segment's
// x-range with each row's boxes.
// `pos` is one box per node id ({x, y, row?, col?}). A caller that only has x/y (the
// canvas places nodes by dragging) still gets a route: a box whose row is not given
// shares the row of the box at the same y, or else ranks by y among all boxes. Before
// this, such a box made every row lookup undefined and every segment `null` —
// `Infinity` straight into the SVG path (PR #83-era: the canvas never finished
// loading because of it).
function withRows(pos) {
  // #96: a wrapped layer is a grid of stripes — a box's stripe (its `row`) and its
  // layer (`depth`) are different things. A forward edge runs from a lower layer to
  // a higher one; an edge that merely drops to a lower stripe of the SAME layer is
  // neither a forward hop (it comes off a box's bottom edge and lands on the top of a
  // side-by-side neighbour one stripe down) nor a back edge. `routeEdges` needs the
  // boxes' stripe rows (to avoid crossing them) and, for `backEdgeFlags`, the layer.
  const out = {};
  // a layout's boxes all carry a stripe row; bare {x, y} boxes (#54) carry none
  const laid = Object.values(pos).length > 0 && Object.values(pos).every((p) => p && Number.isInteger(p.row));
  if (laid) return Object.fromEntries(Object.entries(pos).map(([id, p]) => [id, p]));
  const stripes = new Map(); // y -> stripe row
  if (!stripes.size) {
    const ys = [...new Set(Object.values(pos).filter((p) => p && Number.isFinite(p.y)).map((p) => p.y))].sort((a, b) => a - b);
    ys.forEach((y, i) => stripes.set(y, i));
  } else {
    const ys = [...stripes.keys()].sort((a, b) => a - b);
    for (const p of Object.values(pos)) {
      if (!p || Number.isInteger(p.row)) continue;
      const near = [...ys].reverse().find((y) => y <= p.y);
      stripes.set(p.y, near === undefined ? 0 : stripes.get(near));
    }
  }
  for (const [id, p] of Object.entries(pos)) {
    out[id] = p && Number.isInteger(p.row) && Number.isInteger(p.depth)
      ? p
      : { ...p, row: p && Number.isInteger(p.row) ? p.row : (stripes.get(p?.y) ?? 0), col: p?.col ?? 0 };
  }
  return out;
}

export function routeEdges(flow = {}, rawPos = {}) {
  const pos = withRows(rawPos);
  const back = backEdgeFlags(flow, pos);
  const rows = new Map(); // row → [x1, x2] of its boxes
  const rowY = new Map(); // row → the boxes' top
  for (const p of Object.values(pos)) {
    if (!rows.has(p.row)) rows.set(p.row, []);
    rows.get(p.row).push([p.x, p.x + NODE_W]);
    rowY.set(p.row, p.y);
  }
  // a straight segment from (x1, y1) to (x2, y2) enters a row's band in an x-range;
  // that range must stay clear of every box in the row
  const clearOf = (x1, x2, y1, y2) => {
    const lo = Math.min(y1, y2);
    const hi = Math.max(y1, y2);
    for (const [row, boxes] of rows) {
      // the row's band: from any box's y to y + NODE_H
      const yTop = rowY.get(row);
      const yBot = yTop + NODE_H;
      const a = Math.max(lo, yTop);
      const b = Math.min(hi, yBot);
      if (b <= a) continue;
      const t1 = (a - y1) / (y2 - y1);
      const t2 = (b - y1) / (y2 - y1);
      const xa = x1 + (x2 - x1) * t1;
      const xb = x1 + (x2 - x1) * t2;
      const s = Math.min(xa, xb);
      const e = Math.max(xa, xb);
      for (const [bx1, bx2] of boxes) {
        if (e > bx1 + 2 && s < bx2 - 2) return false;
      }
    }
    return true;
  };
  const segs = (flow.edges ?? []).map((e, i) => {
    const a = pos[e.from];
    const b = pos[e.to];
    if (!a || !b) return [];
    const yTop = a.y + NODE_H;
    const yBottom = b.y;
    if (!back[i]) {
      const cands = [
        [a.x + NODE_W / 2, b.x + NODE_W / 2],
        [a.x + 6, b.x + 6],
        [a.x + NODE_W - 6, b.x + NODE_W - 6],
      ];
      const [x1, x2] = cands.find(([p, q]) => clearOf(p, q, yTop, yBottom)) ?? cands[1];
      return [{ x1, y1: yTop, x2, y2: yBottom, mx: (x1 + x2) / 2, my: (yTop + yBottom) / 2 }];
    }
    const lowest = Math.max(...Object.values(pos).filter((p) => p.y + NODE_H > a.y && p.y < b.y + NODE_H).map((p) => p.y + NODE_H), a.y + NODE_H);
    // the return starts in the gutter below the source's row (never on another
    // node's bottom edge), below whatever rows the hop drops past
    const yDown = Math.max(a.y + NODE_H + BACK_GAP, lowest + BACK_GAP);
    const right = Math.max(...Object.values(pos).filter((p) => p.y + NODE_H > a.y && p.y < b.y + NODE_H).map((p) => p.x + NODE_W), a.x + NODE_W);
    const outX = a.x + NODE_W / 2;
    const inX = Math.ceil(right + GAP_X / 2);
    // the target's side line: the return climbs a little clear of the target's box,
    // then turns straight into its side — so the arrow arrives on a border, not under
    // the box
    const sideX = b.x + NODE_W + 4;
    const sideY = b.y + NODE_H / 2;
    return [
      { x1: outX, y1: yTop, x2: outX, y2: yDown, mx: outX, my: (yTop + yDown) / 2 },
      { x1: outX, y1: yDown, x2: inX, y2: yDown, mx: (outX + inX) / 2, my: yDown },
      { x1: inX, y1: yDown, x2: sideX, y2: sideY, mx: (inX + sideX) / 2, my: (yDown + sideY) / 2 },
      { x1: sideX, y1: sideY, x2: b.x + NODE_W, y2: sideY, mx: (sideX + b.x + NODE_W) / 2, my: sideY },
    ];
  });
  return { back, segs };
}

// Which edges would cut through a node's box? Checked on the routed segments: a
// segment's interior must not enter any box but its own two ends.
export function edgesCrossingNodes({ nodes = [], edges = [] } = {}, pos) {
  const { segs } = routeEdges({ edges }, pos);
  const bad = [];
  edges.forEach((e, i) => {
    for (const seg of segs[i]) {
      for (const n of nodes) {
        if (n.id === e.from || n.id === e.to) continue;
        const p = pos[n.id];
        if (!p) continue;
        for (let t = 0; t <= 1; t += 1 / 40) {
          const x = seg.x1 + (seg.x2 - seg.x1) * t;
          const y = seg.y1 + (seg.y2 - seg.y1) * t;
          if (x > p.x + 2 && x < p.x + NODE_W - 2 && y > p.y + 2 && y < p.y + NODE_H - 2) { bad.push({ from: e.from, to: e.to, node: n.id }); return; }
        }
      }
    }
  });
  return bad;
}
