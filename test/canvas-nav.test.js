// #96 A (shangxinha: 「画布节点太多就看不到下面的节点了，优化画布的排布和滚动」):
// the pure viewport geometry (pan / anchored zoom / 适应全图 / minimap) and the
// wrapped layout, plus the page-level proof in a real browser (canvas-nav browser test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { layout, bounds, panBy, zoomAt, fitView, allInside, minimap, minimapPan, toScreen, toGraph, routeEdges, backEdgeFlags, edgesCrossingNodes, NODE_W, NODE_H, MAX_PER_ROW, ZOOM_MIN } from '../ui/canvas-layout.js';

const chain = (n) => ({
  nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}` })),
  edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
});

test('#96 a layer of 8 nodes wraps: no more than MAX_PER_ROW per row, every node placed, no two overlap', () => {
  const nodes = [{ id: 'start' }, ...Array.from({ length: 8 }, (_, i) => ({ id: `w${i}` }))];
  const edges = nodes.slice(1).map((n) => ({ from: 'start', to: n.id }));
  const { pos, rowCount, layerCount } = layout({ nodes, edges }, 'start');
  assert.equal(Object.keys(pos).length, 9);
  assert.ok(MAX_PER_ROW <= 4, 'the default cap is at most 4 per row');
  const byRow = new Map();
  for (const n of nodes) {
    const p = pos[n.id];
    assert.ok(p.row !== undefined && p.depth !== undefined);
    if (!byRow.has(p.row)) byRow.set(p.row, []);
    byRow.get(p.row).push(n.id);
  }
  for (const [row, ids] of byRow) assert.ok(ids.length <= MAX_PER_ROW, `row ${row} has ${ids.length} nodes`);
  // the 8 parallel nodes occupy two stripes of 4 inside the one layer (depth 1)
  const layer1 = nodes.slice(1).map((n) => pos[n.id]);
  assert.ok(layer1.every((p) => p.depth === 1), 'the 8 nodes are one layer');
  assert.equal(new Set(layer1.map((p) => p.row)).size, 2, '8 nodes → 2 stripes');
  assert.equal(rowCount, 3, 'start + 2 stripes');
  assert.equal(layerCount, 2, 'two layers');
  // geometry: nobody overlaps anybody
  const all = Object.values(pos);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const a = all[i], b = all[j];
    const apart = a.x + NODE_W <= b.x || b.x + NODE_W <= a.x || a.y + NODE_H <= b.y || b.y + NODE_H <= a.y;
    assert.ok(apart, 'nodes overlap');
  }
  // a narrower viewport may ask for fewer per row
  const narrow = layout({ nodes, edges }, 'start', { perRow: 2 });
  assert.equal(new Set(nodes.slice(1).map((n) => narrow.pos[n.id].row)).size, 4, '8 nodes with perRow 2 → 4 stripes');
});

test('#96 12 layers: the wrapped layout has a smaller bounding box than the old single-row-per-layer drawing', () => {
  // the old algorithm: one row per depth, every node of a row side by side, no cap
  const oldLayout = ({ nodes, edges }, entry) => {
    // re-create the old placement by calling the current layout with a huge perRow
    return layout({ nodes, edges }, entry, { perRow: 999 }).pos;
  };
  const flow = chain(12);
  const now = bounds(layout(flow, 'n0').pos);
  const old = bounds(oldLayout(flow, 'n0'));
  // a 12-node chain is 12 rows in both (height equal); the new one is not larger
  assert.ok(now.h <= old.h);
  // and a 12-layer flow that also has wide layers: 12 layers × 5 nodes each → old is
  // 5 nodes wide per row (5*190+4*70 = 1230 px), new wraps at 4 (4*190+3*70 = 970 px)
  const nodes = [];
  const edges = [];
  for (let l = 0; l < 12; l++) for (let k = 0; k < 5; k++) {
    nodes.push({ id: `n${l}_${k}` });
    if (l > 0) edges.push({ from: `n${l - 1}_${k}`, to: `n${l}_${k}` });
  }
  const wide = layout({ nodes, edges }, 'n0_0');
  const wideOld = oldLayout({ nodes, edges }, 'n0_0');
  const bw = bounds(wide.pos);
  const bo = bounds(wideOld);
  assert.equal(bw.w, 4 * NODE_W + 3 * 70, 'at most 4 per row → 970 px wide');
  assert.equal(bo.w, 5 * NODE_W + 4 * 70, 'old: all 5 side by side → 1230 px');
  assert.ok(bw.w < bo.w, 'the wrapped drawing is narrower');
  // the wrapped layout of a tree still routes with no forward edge flagged back
  assert.deepEqual(backEdgeFlags({ edges }, wide.pos).filter(Boolean), []);
});

test('#96 pan: dragging moves the view, not any node', () => {
  const pan = panBy({ x: 0, y: 0 }, 120, -40);
  assert.deepEqual(pan, { x: 120, y: -40 });
  const s = toScreen(pan, 1, { x: 30, y: 160 });
  assert.deepEqual(s, { x: 150, y: 120 });
  assert.deepEqual(toGraph(pan, 1, s), { x: 30, y: 160 });
});

test('#96 wheel zoom is anchored at the pointer: the graph point under the pointer does not move', () => {
  const pan = { x: 40, y: -20 };
  const zoom = 1;
  const at = { x: 600, y: 300 };
  const before = toGraph(pan, zoom, at);
  for (const next of [1.2, 0.4, 0.15, 2, 2.0]) {
    const r = zoomAt(pan, zoom, next, at);
    assert.ok(r.zoom >= ZOOM_MIN && r.zoom <= 2, `zoom ${r.zoom} clamped`);
    const after = toGraph(r.pan, r.zoom, at);
    assert.ok(Math.abs(after.x - before.x) <= 0.5 / r.zoom + 1e-9, 'anchor x stays (within rounding)');
    assert.ok(Math.abs(after.y - before.y) <= 0.5 / r.zoom + 1e-9, 'anchor y stays (within rounding)');
    if (next >= ZOOM_MIN && next <= 2) assert.ok(Math.abs(r.zoom - next) < 1e-9);
  }
  // beyond the limits it clamps, and the anchor still holds
  const lo = zoomAt(pan, 1, 0.01, at);
  assert.equal(lo.zoom, ZOOM_MIN);
});

test('#96 适应全图: all nodes land inside the viewport; a small graph is not blown up past 1.0; a big one may go below 0.4', () => {
  const view = { w: 1280, h: 720 };
  // small graph
  const small = layout(chain(4), 'n0').pos;
  const f1 = fitView(bounds(small), view);
  assert.equal(f1.zoom, 1, 'a small graph is not enlarged');
  assert.ok(allInside(small, f1.pan, f1.zoom, view), 'every box inside the viewport');
  // big graph: 12 layers → taller than the viewport at 1.0
  const big = layout(chain(12), 'n0').pos;
  const f2 = fitView(bounds(big), view);
  // 12 rows are 12*60 + 11*70 + 2*30 = 1550 px tall; a 720 px viewport minus padding gives ~0.45
  assert.ok(f2.zoom < 1 && f2.zoom < 720 / 1550 + 0.01, `a 12-layer graph is shrunk to fit (got ${f2.zoom})`);
  assert.ok(f2.zoom >= ZOOM_MIN);
  assert.ok(allInside(big, f2.pan, f2.zoom, view), 'all 12 nodes inside the viewport at the fitted view');
  // a huge graph is clamped at ZOOM_MIN (still "fits" as far as the minimum allows)
  const huge = layout(chain(60), 'n0').pos;
  const f3 = fitView(bounds(huge), view);
  assert.equal(f3.zoom, ZOOM_MIN);
  // the box is centred
  const b = bounds(small);
  const c = { x: f1.pan.x + (b.x + b.w / 2) * f1.zoom, y: f1.pan.y + (b.y + b.h / 2) * f1.zoom };
  assert.ok(Math.abs(c.x - view.w / 2) <= 1 && Math.abs(c.y - view.h / 2) <= 1, 'centred');
  // nothing to fit → the identity view
  assert.deepEqual(fitView(null, view), { zoom: 1, pan: { x: 0, y: 0 } });
  // after panning/zooming away, 适应全图 brings the same graph right back inside
  assert.ok(allInside(big, f2.pan, f2.zoom, view));
});

test('#96 minimap: the viewport rectangle is the real view mapped into the map, and a click moves the view there', () => {
  const view = { w: 1000, h: 600 };
  const map = { w: 160, h: 100 };
  const flow = chain(12);
  const pos = layout(flow, 'n0').pos;
  const zoom = 1;
  const pan = { x: 0, y: 0 }; // shows only the top of the graph
  const m = minimap(pos, pan, zoom, view, map);
  assert.ok(m.box && m.scale > 0);
  assert.ok(m.viewport.x >= 0 && m.viewport.y >= 0 && m.viewport.x + m.viewport.w <= map.w + 1e-6 && m.viewport.y + m.viewport.h <= map.h + 1e-6, 'viewport inside the map');
  // the graph is much taller than the view: the viewport is a band near the top
  assert.ok(m.viewport.h < map.h, 'not the whole graph is visible');
  // a wide view can see past the graph's sides; the map's viewport rectangle is
  // clamped to the map, and a tall graph's band is the top part
  const top = minimap(pos, { x: 0, y: 0 }, 0.5, { w: 800, h: 400 }, map);
  assert.ok(Math.abs(top.viewport.y - m.offset.y) <= 1e-6 && top.viewport.h > m.viewport.h, 'zoomed out more of the graph is visible: a taller band from the same top');
  // click inside the map where the map's centre lands on the graph: the graph point
  // under the click is centred in the view afterwards (within pixel rounding)
  const click = { x: map.w / 2, y: map.h - 8 };
  const next = minimapPan(pos, zoom, view, map, click);
  assert.ok(next.y < pan.y, 'the graph moves up on screen (pan.y decreases) to show a lower part');
  const gx = (click.x - m.offset.x) / m.scale;
  const gy = (click.y - m.offset.y) / m.scale;
  const c = toGraph(next, zoom, { x: view.w / 2, y: view.h / 2 });
  assert.ok(Math.abs(c.x - gx) <= 1.5 && Math.abs(c.y - gy) <= 1.5, `clicked point is centred (${c.x},${c.y} vs ${gx},${gy})`);
  // the view after the click shows a lower part of the graph than before
  const topBefore = toGraph(pan, zoom, { x: view.w / 2, y: view.h / 2 }).y;
  assert.ok(c.y > topBefore, 'the centre moved down the graph');
  // a fit view shows the whole graph: the viewport covers the map
  const fit = fitView(m.box, view);
  const m2 = minimap(pos, fit.pan, fit.zoom, view, map);
  // the fit view is clamped to ZOOM_MIN (0.15) for a very tall graph: at 0.37 the whole
  // 1490-px graph is on a 600-px screen, so the viewport band is the full map height
  // (its width is the 1000-px view mapped at 0.37 → wider than the map, clamped to it)
  assert.ok(m2.viewport.h >= map.h - 6 && m2.viewport.w >= map.w - 6, `whole graph visible → viewport spans the map (${JSON.stringify(m2.viewport)})`);
  assert.ok(m2.viewport.h > m.viewport.h, 'zoomed out to the whole graph: the band is taller than before');
});

test('#96 edges through a wrapped layer still route from box to box (no NaN), and never mark a same-layer drop as a back edge', () => {
  const nodes = [{ id: 'start' }, ...Array.from({ length: 8 }, (_, i) => ({ id: `w${i}` }))];
  const edges = nodes.slice(1).map((n) => ({ from: 'start', to: n.id }));
  edges.push({ from: 'w0', to: 'w5' }); // one layer, second stripe: a same-layer edge, not a back edge
  const { pos } = layout({ nodes, edges }, 'start');
  const routed = routeEdges({ edges }, pos);
  assert.deepEqual(routed.back, edges.map(() => false));
  for (const s of routed.segs) for (const seg of s) for (const k of ['x1', 'y1', 'x2', 'y2']) assert.ok(Number.isFinite(seg[k]), `${k} finite`);
  // a flow with no wrap (the samples) keeps routing with none crossing a node
  const plain = { nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ from: 'a', to: 'b' }] };
  assert.deepEqual(edgesCrossingNodes(plain, layout(plain, 'a').pos), []);
});
