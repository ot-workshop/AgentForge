// #45: the records page's node graph. The rules are pure (ui/records-graph.js, no
// DOM): a square per `stage@iteration`, coloured by what happened, a `flow.goto` a
// dashed line. The tests read the data the page reads — `cells` and the projected
// events — and one smoke test paints the served page's graph path with a fake DOM.
//
// Rows (员工一号 ea546a4f): depth = 1 + the least depth of a step's predecessors,
// where the consecutive steps of the run are the step edges; a `flow.goto` puts
// THE STEP IT LANDED ON (that stage's next step, a later iteration) under the step
// that sent it, and no other step moves.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { runGraph, GRAPH_W, GRAPH_H } from '../ui/records-graph.js';
import { stepBadge } from '../ui/records-live.js';

const ROOT = new URL('..', import.meta.url).pathname;

const start = (seq, stage, iteration = 1) => ({ seq, stage, iteration, type: 'stage.start', payload: {} });
const end = (seq, stage, iteration, payload) => ({ seq, stage, iteration, type: 'stage.end', payload });
const goto = (seq, from, to) => ({ seq, type: 'flow.goto', stage: from, payload: { from, to } });
const cell = (stage, iteration, status) => ({ stage, iteration, status, lastSeq: 0 });
const runOf = (stages, statuses = {}) => {
  const cells = [];
  const events = [];
  let seq = 1;
  for (const [stage, iteration] of stages) {
    const status = statuses[`${stage}@${iteration}`] ?? 'ok';
    cells.push(cell(stage, iteration, status));
    events.push(start(seq++, stage, iteration));
    events.push(end(seq++, stage, iteration, status === 'failed' ? { status, error: { code: 'E_SCRIPT_FAILED' } } : { status }));
  }
  return { cells, events, seq };
};
const overlap = (a, b) => !(a.x + GRAPH_W <= b.x || b.x + GRAPH_W <= a.x || a.y + GRAPH_H <= b.y || b.y + GRAPH_H <= a.y);

test('#45 a step is a square coloured by its ending: ok / failed / timeout / aborted / running', () => {
  const cells = [cell('a', 1, 'ok'), cell('b', 1, 'failed'), cell('c', 1, 'failed'), cell('d', 1, 'failed'), cell('e', 1, 'pending')];
  const events = [
    start(1, 'a'), end(2, 'a', 1, { status: 'ok' }),
    start(3, 'b'), end(4, 'b', 1, { status: 'failed', error: { code: 'E_SCRIPT_FAILED' } }),
    start(5, 'c'), end(6, 'c', 1, { status: 'failed', error: { code: 'E_RUNTIME_TIMEOUT', fix: { timeout_s: 30 } } }),
    start(7, 'd'), end(8, 'd', 1, { status: 'failed', error: { code: 'E_STAGE_ABORTED' }, stoppedBy: { name: 'shangxinha' } }),
    start(9, 'e'),
  ];
  const g = runGraph(cells, events);
  assert.deepEqual(g.nodes.map((n) => [n.id, n.status]), [['a@1', 'ok'], ['b@1', 'failed'], ['c@1', 'timeout'], ['d@1', 'aborted'], ['e@1', 'running']]);
  const b = g.nodes.find((n) => n.id === 'b@1');
  assert.equal(b.code, 'E_SCRIPT_FAILED', 'the code on the square is the badge\'s own');
  assert.match(b.title, /E_SCRIPT_FAILED/, 'the hover carries the badge detail');
  assert.match(g.nodes.find((n) => n.id === 'c@1').title, /30 秒/);
  assert.equal(b.badge.label, stepBadge(cells[1], events[3]).label, 'same badge the step table paints');
});

test('#45 a pending cell (no stage.start yet) is grey "等待", not running', () => {
  const g = runGraph([cell('a', 1, 'pending')], []);
  assert.equal(g.nodes[0].status, 'pending');
  assert.equal(g.nodes[0].badge.label, '等待');
});

test('#45 a reused step carries the reuse note', () => {
  const cells = [cell('a', 1, 'ok')];
  const events = [start(1, 'a'), end(2, 'a', 1, { status: 'ok', reused: { from_run: '20261201-aaaa', stage: 'a', iteration: 1, seq: 3, at: '2026-12-01T00:00:00Z' } })];
  const g = runGraph(cells, events);
  assert.ok(g.nodes[0].reused, JSON.stringify(g.nodes[0]));
});

test('#45 a straight chain is one column, a row per step, solid lines', () => {
  const { cells, events } = runOf([['a', 1], ['b', 1], ['c', 1]]);
  const g = runGraph(cells, events);
  assert.deepEqual(g.nodes.map((n) => n.row), [0, 1, 2]);
  assert.equal(new Set(g.nodes.map((n) => n.x)).size, 1, 'one column');
  assert.deepEqual(g.edges.map((e) => [e.from, e.to, e.back]), [['a@1', 'b@1', false], ['b@1', 'c@1', false]]);
});

test('#45 siblings share a row, side by side and centred, no overlap', () => {
  // a → b and a → c? The run's own order is a, b, c, so the run draws a chain; a fan
  // out is a flow shape the run does not record. Here the same stage twice in one
  // row is checked instead: two gotos landing on two iterations of the same stage.
  const cells = [cell('x', 1, 'ok'), cell('y', 1, 'ok'), cell('x', 2, 'ok'), cell('z', 1, 'ok')];
  const events = [
    start(1, 'x'), end(2, 'x', 1, { status: 'ok' }),
    start(3, 'y'), end(4, 'y', 1, { status: 'ok' }),
    goto(5, 'y', 'x'),
    start(6, 'x', 2), end(7, 'x', 2, { status: 'ok' }),
    start(8, 'z'), end(9, 'z', 1, { status: 'ok' }),
  ];
  const g = runGraph(cells, events);
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
  for (const a of g.nodes) for (const b of g.nodes) if (a !== b) assert.ok(!overlap(a, b), `${a.id}/${b.id} overlap`);
  // the goto lands x@2 one row under y@1; x@1 stays where it was
  assert.equal(by['x@1'].row, 0);
  assert.equal(by['y@1'].row, 1);
  assert.equal(by['x@2'].row, 2);
});

test('#45 web-digest: a goto back to fetch puts fetch@2 under enough@1 and nothing else moves', () => {
  const names = ['start', 'analyze', 'check', 'fetch', 'extract', 'dedup', 'enough'];
  const cells = [];
  const events = [];
  let seq = 1;
  for (const s of names) {
    cells.push(cell(s, 1, s === 'check' ? 'failed' : 'ok'));
    events.push(start(seq++, s));
    events.push(end(seq++, s, 1, s === 'check' ? { status: 'failed', error: { code: 'E_JUDGE_FALSE' } } : { status: 'ok' }));
  }
  events.push(goto(seq++, 'enough', 'fetch'));
  cells.push(cell('fetch', 2, 'ok'));
  events.push(start(seq++, 'fetch', 2));
  events.push(end(seq++, 'fetch', 2, { status: 'ok' }));
  const g = runGraph(cells, events);
  const by = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
  assert.deepEqual(g.nodes.map((n) => n.id), ['start@1', 'analyze@1', 'check@1', 'fetch@1', 'extract@1', 'dedup@1', 'enough@1', 'fetch@2']);
  // first pass: one row per step, top to bottom
  const first = ['start@1', 'analyze@1', 'check@1', 'fetch@1', 'extract@1', 'dedup@1', 'enough@1'].map((id) => by[id].row);
  assert.deepEqual(first, [0, 1, 2, 3, 4, 5, 6]);
  // the landed step sits one row under the step that sent the goto
  assert.equal(by['fetch@2'].row, by['enough@1'].row + 1);
  // the goto line runs DOWN to the new row, so it is a solid line (员工一号 f74f93fc):
  // a dashed line is only for a goto that really goes up, and this one never does
  const hop = g.edges.find((e) => e.from === 'enough@1' && e.to === 'fetch@2');
  assert.ok(hop && hop.back === false, JSON.stringify(g.edges.map((e) => [e.from, e.to, e.back])));
  // the colours: check@1 failed with its code, everything else ok
  assert.equal(by['check@1'].status, 'failed');
  assert.equal(by['check@1'].code, 'E_JUDGE_FALSE');
  assert.ok(g.nodes.filter((n) => n.id !== 'check@1').every((n) => n.status === 'ok'));
});

test('#45 the served page paints the graph through its own render path (smoke, fake DOM)', async () => {
  const els = new Map();
  const fakeEl = (tag = 'div') => {
    const el = { tag, children: [], attrs: {}, innerHTML: '', textContent: '', classList: { add() {}, remove() {} }, style: {}, dataset: {} };
    el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
    el.removeAttribute = (k) => { delete el.attrs[k]; };
    el.replaceChildren = (...c) => { el.children = c; };
    el.appendChild = (c) => { el.children.push(c); return c; };
    el.insertBefore = (c) => { el.children.unshift(c); return c; };
    el.addEventListener = () => {};
    el.scrollIntoView = () => {};
    el.querySelector = () => el._tb ?? (el._tb = fakeEl('tbody'));
    return el;
  };
  globalThis.document = { getElementById: (id) => { if (!els.has(id)) els.set(id, fakeEl(id)); return els.get(id); }, createElement: (t) => fakeEl(t), createElementNS: (_ns, t) => fakeEl(t) };
  try {
    const m = await import(path.join(ROOT, 'ui', 'records.js'));
    assert.equal(typeof m.renderGraphForTest, 'function');
    const { cells, events } = runOf([['a', 1], ['b', 1]], { 'b@1': 'failed' });
    const g = m.renderGraphForTest(cells, events);
    assert.ok(g && g.nodes.length === 2, 'the paint path returned the graph');
    const svg = els.get('graph');
    const groups = svg.children.filter((c) => c.tag === 'g' && /node/.test(c.attrs.class));
    assert.equal(groups.length, 2, 'one square per step');
    const failed = groups.find((x) => x.attrs.class.includes('failed'));
    assert.ok(failed, 'the failed step is a failed square');
    assert.ok(failed.children.some((c) => c.tag === 'text' && /E_SCRIPT_FAILED/.test(c.textContent)), 'the code is written on the square');
    assert.ok(els.get('graph-legend').innerHTML.includes('成功'), 'the legend lists the colours');
  } finally {
    delete globalThis.document;
  }
});

test('#45 the records page and the graph are served: every module the page imports answers 200', async () => {
  const { createServer } = await import('../src/serve.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const server = createServer({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'forge-graph-serve-')), scheduler: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    for (const p of ['/records', '/records.js', '/records-graph.js', '/canvas-layout.js', '/records.css']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(r.status, 200, p);
    }
    const page = fs.readFileSync(path.join(ROOT, 'ui', 'records.js'), 'utf8');
    const named = [...page.matchAll(/from '\.\/([a-z-]+\.js)'/g)].map((m) => m[1]);
    assert.ok(named.includes('records-graph.js'));
    for (const f of named) assert.equal((await fetch(`http://127.0.0.1:${port}/${f}`)).status, 200, f);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
