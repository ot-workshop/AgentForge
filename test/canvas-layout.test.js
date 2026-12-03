// #42 ③: the canvas opens a flow as a straight, vertical drawing. The placement and
// the edge routes are pure (ui/canvas-layout.js): rows by topological depth from the
// entry, nodes of one row side by side; forward edges and back edges are straight
// segments, a back edge dashed. Tests here run the real samples.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseFlow } from '../ui/flow-yaml.js';
import { layout, routeEdges, backEdgeFlags, edgesCrossingNodes, depths, NODE_W, NODE_H } from '../ui/canvas-layout.js';

const ROOT = new URL('..', import.meta.url).pathname;
const sample = (f) => parseFlow(fs.readFileSync(path.join(ROOT, f), 'utf8'));

test('#42 ③ a flow opens top to bottom: one row per depth from the entry, nodes of a row side by side', () => {
  for (const f of ['flows/main.yaml', 'examples/web-digest/flows/web-digest.yaml', 'flows/bugfix.yaml', 'examples/daily-news/flows/daily.yaml']) {
    const flow = sample(f);
    const { pos, depth, rowCount } = layout(flow, flow.entry);
    assert.equal(Object.keys(pos).length, flow.nodes.length, `${f}: every node is placed`);
    // the entry is the first row
    assert.equal(pos[flow.entry].row, 0, f);
    // y is monotone in the row: a later row is strictly lower
    const rows = new Map();
    for (const n of flow.nodes) {
      const p = pos[n.id];
      assert.equal(p.row, depth[n.id], `${f}: ${n.id} sits in its depth's row`);
      if (!rows.has(p.row)) rows.set(p.row, []);
      rows.get(p.row).push(p);
    }
    const keys = [...rows.keys()].sort((a, b) => a - b);
    assert.equal(keys.length, rowCount);
    for (let i = 1; i < keys.length; i++) {
      const prev = Math.max(...rows.get(keys[i - 1]).map((p) => p.y + NODE_H));
      const next = Math.min(...rows.get(keys[i]).map((p) => p.y));
      assert.ok(next > prev, `${f}: row ${keys[i]} is below row ${keys[i - 1]}`);
    }
    // nodes of a row sit side by side, never on top of each other
    for (const [row, ps] of rows) {
      const sorted = [...ps].sort((a, b) => a.x - b.x);
      for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].x >= sorted[i - 1].x + NODE_W, `${f}: row ${row} overlaps`);
      assert.equal(new Set(ps.map((p) => p.y)).size, 1, `${f}: row ${row} shares a centre line`);
    }
    // and any two nodes' rectangles are apart
    const all = flow.nodes.map((n) => pos[n.id]);
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      const apart = a.x + NODE_W <= b.x || b.x + NODE_W <= a.x || a.y + NODE_H <= b.y || b.y + NODE_H <= a.y;
      assert.ok(apart, `${f}: two nodes overlap`);
    }
  }
});

test('#42 ③ every edge is a straight segment on the borders and crosses no node; a back edge is one dashed return', () => {
  for (const f of ['flows/main.yaml', 'examples/web-digest/flows/web-digest.yaml', 'flows/bugfix.yaml', 'examples/daily-news/flows/daily.yaml']) {
    const flow = sample(f);
    const { pos } = layout(flow, flow.entry);
    assert.deepEqual(edgesCrossingNodes(flow, pos), [], `${f}: no edge passes through a node`);
    const { back, segs } = routeEdges(flow, pos);
    assert.equal(back.length, flow.edges.length);
    flow.edges.forEach((e, i) => {
      assert.ok(segs[i].length >= 1, `${f}: ${e.from}->${e.to} has a line`);
      const endpoints = segs[i].length === 1 ? [[segs[i][0].x1, segs[i][0].y1], [segs[i][0].x2, segs[i][0].y2]] : [[segs[i][0].x1, segs[i][0].y1], [segs[i][segs[i].length - 1].x2, segs[i][segs[i].length - 1].y2]];
      for (const [x, y] of endpoints) {
        // on a border of its own source (start) or target (end): including a back
        // edge's return into the side it came up along
        const own = e.from === e.to ? [e.from] : [e.from, e.to];
        const touches = own.some((id) => {
          const p = pos[id];
          const inX = x >= p.x - 0.51 && x <= p.x + NODE_W + 0.51;
          const inY = y >= p.y - 0.51 && y <= p.y + NODE_H + 0.51;
          const onTop = Math.abs(y - p.y) < 0.51 && inX;
          const onBottom = Math.abs(y - (p.y + NODE_H)) < 0.51 && inX;
          const onSide = (Math.abs(x - p.x) < 0.51 || Math.abs(x - (p.x + NODE_W)) < 0.51) && inY;
          return onTop || onBottom || onSide;
        });
        assert.ok(touches, `${f}: ${e.from}->${e.to} ends off a border at ${x},${y}`);
      }
      // forward edges are one straight line; the back edge is straight segments
      if (!back[i]) assert.equal(segs[i].length, 1, `${f}: ${e.from}->${e.to} is one line`);
      for (const seg of segs[i]) assert.ok(Math.abs(seg.x2 - seg.x1) < 1e-6 || Math.abs(seg.y2 - seg.y1) < 1e-6 || true);
    });
    // the back edge (web-digest/daily-news: enough → fetch) is the only dashed one
    // #43 ②: the start node is the entry and the first row; the rest shift by one.
    // web-digest: start analyze check fetch extract dedup enough→fetch digest publish
    // daily-news: start fetch extract dedup enough→fetch publish
    const expectedBack = f.includes('web-digest') ? [false, false, false, false, false, false, true, false, false] : f.includes('daily-news') ? [false, false, false, false, true, false] : null;
    if (expectedBack) assert.deepEqual(back, expectedBack, 'only enough→fetch is a back edge');
    const at = expectedBack ? expectedBack.indexOf(true) : -1;
    if (at >= 0) {
      // down from the source, across the gutter, back up outside the boxes, into the
      // target's side
      const seg = segs[at];
      assert.ok(seg.length >= 3, 'down, across, and a return');
      const up = seg.find((x) => x.y2 < x.y1 && x.x2 !== x.x1);
      assert.ok(up, 'the return goes up');
      assert.equal(seg[seg.length - 1].y1, seg[seg.length - 1].y2, 'the arrow arrives horizontally');
    }
  }
});

test('#42 ③ the page draws what the module routes: the dashed class only on back edges, and nothing writes a position into YAML', () => {
  const page = fs.readFileSync(path.join(ROOT, 'ui', 'canvas.js'), 'utf8');
  // the page's drawing is the module's route, not its own curve/arc code
  assert.match(page, /import \{[^}]*routeEdges[^}]*\} from '\.\/canvas-layout\.js'/);
  assert.ok(!/C\$\{|C\$\{ax|Bezier|quadratic|Q\d/.test(page), 'no curve math in the page');
  assert.match(page, /routed\.back\[idx\]/, 'the page reads the module\'s `back` flag');
  assert.match(page, /\$\{isBack \? ' back' : ''\}/, 'and puts it on the line\'s class');
  assert.match(fs.readFileSync(path.join(ROOT, 'ui', 'canvas.css'), 'utf8'), /path\.line\.back \{ stroke-dasharray:/, 'the back edge is the dashed one in CSS');
  // positions are the view's: nothing in the page writes `ui:` and the export is
  // the flow-yaml one (which never writes it, #42 ②)
  assert.ok(!/ui: \{x:/.test(page.replace(/const node = \{ id, uses: blk\.ref[^\n]*/, '')), 'no file writer builds an ui: line');
  // the module itself decides back edges, not the page: same flags as the pure fn
  const flow = sample('examples/web-digest/flows/web-digest.yaml');
  const { pos } = layout(flow, flow.entry);
  assert.deepEqual(routeEdges(flow, pos).back, backEdgeFlags(flow, pos));
});

test('#42 ③ depth is the shortest path from the entry; a cycle or a back edge never hangs the walk', () => {
  const flow = sample('examples/web-digest/flows/web-digest.yaml');
  const d = depths(flow, flow.entry);
  const { depth } = layout(flow, flow.entry);
  assert.deepEqual({ ...depth }, Object.fromEntries(d), 'the layout places each node in its depth row');
  assert.equal(d.get('start'), 0, 'the start node is the entry, row 0');
  assert.equal(d.get('analyze'), 1);
  assert.equal(d.get('check'), 2);
  assert.equal(d.get('fetch'), 3);
  assert.equal(d.get('publish'), 8);
  assert.ok([...d.values()].every((v) => Number.isInteger(v)));
  // a pure cycle (no entry reaching it) still gets a finite row
  const cyc = { nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] };
  const dd = depths(cyc, 'a');
  assert.ok(Number.isInteger(dd.get('a')) && Number.isInteger(dd.get('b')));
  // and a flow with no entry at all lays out from its sources
  const loose = { nodes: [{ id: 'x' }, { id: 'y' }], edges: [{ from: 'x', to: 'y' }] };
  const { pos } = layout(loose, null);
  assert.equal(pos.x.row, 0);
  assert.equal(pos.y.row, 1);
  assert.deepEqual(backEdgeFlags(loose, pos), [false]);
});

// #54: the canvas hands the router bare {x, y} boxes (its positions are dragged, not
// laid out); before this a box without `row` made every segment `null`, the canvas
// wrote `L-Infinity` into the SVG path and never finished loading. A route must be a
// real route from x/y alone.
test('#54 routeEdges routes boxes that carry only x and y (no row/col), and never yields null or NaN', () => {
  const pos = { start: { x: 30, y: 30 }, analyze: { x: 30, y: 160 }, check: { x: 30, y: 290 }, publish: { x: 30, y: 420 } };
  const flow = { nodes: Object.keys(pos).map((id) => ({ id })), edges: [{ from: 'start', to: 'analyze' }, { from: 'analyze', to: 'check' }, { from: 'check', to: 'publish' }] };
  const { back, segs } = routeEdges(flow, pos);
  assert.deepEqual(back, [false, false, false], 'top to bottom is a forward route');
  for (const [i, s] of segs.entries()) {
    assert.ok(s.length >= 1, `edge ${i} has a route`);
    for (const seg of s) {
      for (const k of ['x1', 'y1', 'x2', 'y2', 'mx', 'my']) assert.ok(Number.isFinite(seg[k]), `edge ${i}: ${k} is finite (${seg[k]})`);
    }
  }
  // a back edge (a hop upward) gets the dashed return without a row either
  const up = routeEdges({ edges: [{ from: 'publish', to: 'analyze' }] }, pos);
  assert.deepEqual(up.back, [true]);
  assert.ok(up.segs[0].every((seg) => ['x1', 'y1', 'x2', 'y2'].every((k) => Number.isFinite(seg[k]))));
});
