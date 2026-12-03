// The records page's node graph (#流水线:#45): one run, one picture — a square per
// `stage@iteration`, coloured by what happened, a `flow.goto` return dashed (the
// same drawing rules as the canvas, through ui/canvas-layout.js).
//
// Pure: no DOM, no fetch, no flow file. Everything comes from the run's own data —
// `cells` (`/records/run/<id>`'s snapshot cells) and the projected `events`
// (`stage.start` / `stage.end` / `flow.goto`) — in the order the run walked it
// (stage.start seq), never the flow's file order.
//
// Layout (员工一号's brief): the entry goes down — a straight run is one column; a
// loop starts a new row per pass, with a return drawn dashed.
import { routeEdges } from './canvas-layout.js';
import { stepBadge, reusedBadge, permissionsBadge } from './records-live.js';

export const GRAPH_W = 190;
export const GRAPH_H = 64;
// the canvas's own constants (`ui/canvas-layout.js`): the same gaps and margin, so a
// records picture and a canvas picture read the same
const CANVAS_GAP_X = 70;
const CANVAS_GAP_Y = 70;
const CANVAS_MARGIN = 30;

const bySeq = (events) => [...events].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
const keyOf = (stage, iteration) => `${stage}@${iteration ?? 1}`;

// Each step of the run, in the order it first started. A cell written before its
// `stage.start` still shows (pending); a step only in the events also shows (a live
// run's first event can arrive before the next poll).
function stepsOf(cells, evs) {
  const steps = new Map();
  for (const c of cells ?? []) {
    if (!c || c.stage == null) continue;
    steps.set(keyOf(c.stage, c.iteration), { stage: String(c.stage), iteration: Number(c.iteration) || 1, cell: { stage: c.stage, iteration: c.iteration, status: c.status } });
  }
  for (const e of evs) {
    if (e?.stage == null) continue;
    const k = keyOf(e.stage, e.iteration);
    if (!steps.has(k)) steps.set(k, { stage: String(e.stage), iteration: Number(e.iteration) || 1, cell: { stage: e.stage, iteration: e.iteration, status: e.type === 'stage.end' ? (e.payload?.status ?? 'ended') : 'running' } });
  }
  const firstSeq = new Map();
  for (const e of evs) {
    if (e.type !== 'stage.start' || e.stage == null) continue;
    const k = keyOf(e.stage, e.iteration);
    if (!firstSeq.has(k)) firstSeq.set(k, e.seq ?? 0);
  }
  const order = [...steps.keys()].sort((a, b) => (firstSeq.get(a) ?? Number.MAX_SAFE_INTEGER) - (firstSeq.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
  return order.map((id, index) => ({ ...steps.get(id), id, index, started: firstSeq.has(id) }));
}

// The rows of this run (员工一号 ea546a4f). The depth of a step is 1 + the least
// depth of the steps just before it — and every `flow.goto` adds one more input of
// its own: the step it LANDS on (the step of that stage the goto made run, a later
// step of that stage, never the earlier one) is 1 + the depth of the step that sent
// it. A return to `design` therefore puts `design@2` under `build@1`; `design@1`
// does not move. `min` keeps both rules in one walk, the same walk the canvas uses.
function stepDepth(steps, stepEdges, gotoEdges) {
  const ids = new Map(steps.map((s) => [s.id, s]));
  const preds = new Map(steps.map((s) => [s.id, []]));
  for (const e of stepEdges) if (ids.has(e.from) && ids.has(e.to)) preds.get(e.to).push(e.from);
  for (const g of gotoEdges) if (ids.has(g.to) && ids.has(g.from)) preds.get(g.to).push(g.from);
  const depth = new Map();
  if (steps.length) depth.set(steps[0].id, 0);
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of steps) {
      const id = s.id;
      if (id === steps[0].id) continue;
      const known = preds.get(id).filter((p) => depth.has(p)).map((p) => depth.get(p) + 1);
      if (!known.length) {
        // a step made only by a goto whose sender has no depth yet: it follows the
        // steps before it in the run
        const before = steps.slice(0, s.index).filter((x) => depth.has(x.id)).map((x) => depth.get(x.id) + 1);
        if (!before.length) {
          if (!depth.has(id) && !preds.get(id).length) { depth.set(id, 0); changed = true; }
          continue;
        }
        const d = Math.min(...before);
        if (depth.get(id) !== d) { depth.set(id, d); changed = true; }
        continue;
      }
      const d = Math.min(...known);
      if (depth.get(id) !== d) { depth.set(id, d); changed = true; }
    }
  }
  return depth;
}

// One row per depth, nodes of a row side by side on one centre line, the whole
// drawing centred in the widest row's width (the canvas's placement and constants).
function place(steps, depth) {
  const rows = new Map();
  for (const s of steps) {
    const d = depth.get(s.id) ?? 0;
    if (!rows.has(d)) rows.set(d, []);
    rows.get(d).push(s.id);
  }
  const order = [...rows.keys()].sort((a, b) => a - b);
  const widest = Math.max(1, ...order.map((d) => rows.get(d).length));
  const rowW = widest * GRAPH_W + (widest - 1) * CANVAS_GAP_X;
  const pos = {};
  order.forEach((d, row) => {
    const ids = rows.get(d);
    const w = ids.length * GRAPH_W + (ids.length - 1) * CANVAS_GAP_X;
    const left = CANVAS_MARGIN + (rowW - w) / 2;
    const y = CANVAS_MARGIN + row * (GRAPH_H + CANVAS_GAP_Y);
    ids.forEach((id, i) => {
      pos[id] = { x: Math.round(left + i * (GRAPH_W + CANVAS_GAP_X)), y, row, col: i };
    });
  });
  return pos;
}

// The run's edges, split by where they come from:
//   step — the hop from each step to the next one in the run (stage.start order;
//          crossing an iteration counts like any other hop)
//   goto — every `flow.goto`, read as its FROM STEP to the step it landed on: the
//          destination names a stage; the step it means is the next step of that
//          stage after the sender (the repetition the goto started), never an
//          earlier one.
function edgesOf(steps, evs) {
  const stepEdges = [];
  for (let i = 0; i + 1 < steps.length; i += 1) stepEdges.push({ from: steps[i].id, to: steps[i + 1].id });
  const gotoEdges = [];
  const seen = new Set();
  let cursor = 0;
  for (const e of bySeq(evs)) {
    if (e.type === 'stage.start' && e.stage != null) {
      const at = steps.findIndex((s) => s.id === keyOf(e.stage, e.iteration));
      if (at >= 0) cursor = at;
    }
    if (e.type !== 'flow.goto' || e.payload?.from == null || e.payload?.to == null) continue;
    const from = steps[cursor];
    const to = steps.slice(cursor + 1).find((s) => s.stage === String(e.payload.to));
    if (!from || !to || from.id === to.id || seen.has(`${from.id}>${to.id}`)) continue;
    seen.add(`${from.id}>${to.id}`);
    gotoEdges.push({ from: from.id, to: to.id });
  }
  return { stepEdges, gotoEdges };
}

// The run's graph: { nodes, edges, size }. Each node carries its colour class, the
// error code, the reuse note and the badge's own `detail` (the hover).
export function runGraph(cells = [], events = []) {
  const evs = bySeq(events);
  const steps = stepsOf(cells, evs);
  // the rows: the canvas's walk over the run's own hops, plus each goto pinning the
  // step it landed on under the step that sent it (员工一号 ea546a4f)
  const { stepEdges, gotoEdges } = edgesOf(steps, evs);
  const pos = place(steps, stepDepth(steps, stepEdges, gotoEdges));
  const nodes = steps.map((s) => {
    const evsOf = evs.filter((e) => e.stage != null && keyOf(e.stage, e.iteration) === s.id);
    const end = [...evsOf].reverse().find((e) => e.type === 'stage.end');
    const status = end ? (end.payload?.status ?? 'ended') : (s.started ? 'running' : s.cell.status);
    const badge = stepBadge({ ...s.cell, status }, end);
    const reused = reusedBadge(end);
    const perms = permissionsBadge(end);
    const p = pos[s.id];
    return {
      id: s.id,
      stage: s.stage,
      iteration: s.iteration,
      index: s.index,
      row: p.row,
      col: p.col,
      x: p.x,
      y: p.y,
      status: badge.cls,
      badge,
      code: badge.code ?? null,
      reused: reused ? { label: reused.label, detail: reused.detail } : null,
      permissions: perms ? { label: perms.label, detail: perms.detail } : null,
      // what a hover shows: the badge's own explanation (it names the code and the
      // deadline) and the reuse note
      title: [badge.detail, reused?.detail, perms?.detail].filter(Boolean).join(' · '),
      label: s.stage,
      sub: s.iteration > 1 ? `@${s.iteration}` : '',
    };
  });
  // the edges the walk took (each return as itself), routed from the real positions
  // by the canvas's own `routeEdges` — its `back` flag is the one drawn dashed (the
  // return from a later row to an earlier stage; a hop inside a row is a plain edge)
  // one line per edge (a goto that repeats the hop the run just made is the same
  // line, drawn once)
  const edges = [];
  const seenEdge = new Set();
  for (const e of [...stepEdges, ...gotoEdges]) {
    if (seenEdge.has(`${e.from}>${e.to}`)) continue;
    seenEdge.add(`${e.from}>${e.to}`);
    edges.push(e);
  }
  const flowLike = { nodes: nodes.map((n) => ({ id: n.id })), edges };
  // `routeEdges` reads each box's row (and the column inside it) to tell a return
  // from a hop; the positions carry the placement's own row/col for that
  const positions = Object.fromEntries(nodes.map((n) => [n.id, { x: n.x, y: n.y, row: n.row, col: n.col }]));
  const routed = routeEdges(flowLike, positions);
  let maxX = CANVAS_MARGIN;
  let maxY = CANVAS_MARGIN;
  for (const n of nodes) { maxX = Math.max(maxX, n.x + GRAPH_W); maxY = Math.max(maxY, n.y + GRAPH_H); }
  const outEdges = edges.map((e, i) => {
    const segs = routed.segs[i] ?? [];
    for (const g of segs) { maxX = Math.max(maxX, g.x1, g.x2); maxY = Math.max(maxY, g.y1, g.y2); }
    return { ...e, back: routed.back[i] === true, segs };
  });
  return { nodes, edges: outEdges, size: { w: maxX + CANVAS_MARGIN, h: maxY + CANVAS_MARGIN } };
}
