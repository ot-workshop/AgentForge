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

// One position per node: rows by depth, a node's column inside its row by file
// order, every node in a row on the same centre line. Boxes never overlap.
export function layout({ nodes = [], edges = [] } = {}, entry = null) {
  const depth = depths({ nodes, edges }, entry);
  const rows = new Map();
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0;
    if (!rows.has(d)) rows.set(d, []);
    rows.get(d).push(n.id);
  }
  const order = [...rows.keys()].sort((a, b) => a - b);
  const widest = Math.max(1, ...order.map((d) => rows.get(d).length));
  const rowW = widest * NODE_W + (widest - 1) * GAP_X;
  const pos = new Map();
  order.forEach((d, row) => {
    const ids = rows.get(d);
    const w = ids.length * NODE_W + (ids.length - 1) * GAP_X;
    const left = MARGIN + (rowW - w) / 2;
    const y = MARGIN + row * (NODE_H + GAP_Y);
    ids.forEach((id, i) => pos.set(id, { x: Math.round(left + i * (NODE_W + GAP_X)), y, row, col: i }));
  });
  return { pos: Object.fromEntries(pos), depth: Object.fromEntries(depth), rowCount: order.length };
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
    if (b.row > a.row) return false;
    return true;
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
  const rows = new Map(); // y -> row
  const out = {};
  for (const [id, p] of Object.entries(pos)) if (p && Number.isInteger(p.row) && !rows.has(p.y)) rows.set(p.y, p.row);
  if (!rows.size) {
    const ys = [...new Set(Object.values(pos).filter((p) => p && Number.isFinite(p.y)).map((p) => p.y))].sort((a, b) => a - b);
    ys.forEach((y, i) => rows.set(y, i));
  } else {
    // boxes without a row: the row of the nearest y at or above them, else 0
    const ys = [...rows.keys()].sort((a, b) => a - b);
    for (const p of Object.values(pos)) {
      if (!p || Number.isInteger(p.row)) continue;
      const near = [...ys].reverse().find((y) => y <= p.y);
      rows.set(p.y, near === undefined ? 0 : rows.get(near));
    }
  }
  for (const [id, p] of Object.entries(pos)) out[id] = p && Number.isInteger(p.row) ? p : { ...p, row: rows.get(p.y) ?? 0, col: p.col ?? 0 };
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
    const lowest = Math.max(...Object.values(pos).filter((p) => p.row >= b.row && p.row <= a.row).map((p) => p.y + NODE_H));
    // the return starts in the gutter below the source's row (never on another
    // node's bottom edge), below whatever rows the hop drops past
    const yDown = Math.max(a.y + NODE_H + BACK_GAP, lowest + BACK_GAP);
    const right = Math.max(...Object.values(pos).filter((p) => p.row >= b.row && p.row <= a.row).map((p) => p.x + NODE_W));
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
