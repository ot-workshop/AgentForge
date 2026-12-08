// #57 (shangxinha e0076d0a): picking a step in the graph opens its detail beside the
// graph — the BlueKing shape: the outline stays, the step's facts come in sections.
// The detail is rendered into a fake DOM that is minimal but faithful enough
// (children, dataset, classList, textContent, replaceChildren).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../ui/records.js';

function fakeEl(tag = 'div') {
  const el = {
    tag, children: [], textContent: '', hidden: false, className: '', dataset: {}, style: {},
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    appendChild(c) { this.children.push(c); return c; },
    // #73: the page wires 「打开」 through addEventListener; keep ONE implementation
    addEventListener(t, fn) { (this._ls ??= {}); (this._ls[t] ??= []).push(fn); },
    append(...xs) { this.children.push(...xs); },
    replaceChildren(...xs) { this.children = xs; this._html = ''; },
    setAttribute() {},
    querySelector() { if (!this._child) this._child = fakeEl(); return this._child; },
    querySelectorAll() { return []; },
  };
  return el;
}

function fakeDocument() {
  const els = new Map();
  return { getElementById: (id) => { if (!els.has(id)) els.set(id, fakeEl(id)); return els.get(id); }, createElement: (t) => fakeEl(t), createElementNS: (_n, t) => fakeEl(t), _els: els };
}

const ev = (seq, stage, iteration, type, payload) => ({ seq, stage, iteration, type, payload });
const STAGES = [
  ['analyze', 1, 'ok', 3, { name: 'claude', version: '2.1.335 (Claude Code)', model: 'free-model', duration_ms: 154214, usage: { input_tokens: 29581, output_tokens: 1780, total_cost_usd: 0.0492 } }, { plan: { kind: 'feed' } }, null],
  ['check', 1, 'failed', 6, { name: 'script', duration_ms: 81 }, { plan_ok: { ok: 0 } }, { code: 'E_JUDGE_FALSE', fix: { action: 'fix the rule', detail: 'fact: 0 is not 1' } }],
  // #72: a runtime that said it could not write (claude, non-interactive) — the step's
  // own note and the runtime's words, as design.js records them
  ['design', 1, 'failed', 8, null, null, { code: 'E_RUNTIME_NO_ARTIFACT', fix: { action: 'the runtime could not write plan.md (needs runtime.full_permissions: true, a person decides)', note: 'no-write', refused_by_runtime: true, answer: 'the write to plan.md was refused — the permission request was denied', exit: 0, events: 1 } }],
];
function events() {
  const out = [];
  let seq = 1;
  for (const [stage, iteration, status, endSeq, runtime, outputs, error] of STAGES) {
    out.push(ev(seq++, stage, iteration, 'stage.start', { timeout_s: 300 }));
    out.push(ev(endSeq, stage, iteration, 'stage.end', { status, submit: { v: 1, status, artifacts: [], summary: 's', evidence: [], outputs, runtime }, ...(error ? { error } : {}) }));
    seq = endSeq + 1;
  }
  return out;
}
const CELLS = [
  { key: 'analyze@1', stage: 'analyze', iteration: 1, status: 'ok', lastSeq: 3 },
  { key: 'check@1', stage: 'check', iteration: 1, status: 'failed', lastSeq: 6 },
  { key: 'design@1', stage: 'design', iteration: 1, status: 'failed', lastSeq: 8 },
];

const textOf = (node) => (typeof node === 'string' ? node : `${node.textContent ?? ''}${node._html ?? ''}${(node.children ?? []).map(textOf).join('')}`);

test('#57 a step\'s detail shows status, timing, usage, outputs, failure and raw events — not a scroll to the table', () => {
  const doc = fakeDocument();
  const page = createPage(doc);
  const detail = page.renderNodeDetail('check@1', { cells: CELLS, events: new Map(events().map((e) => [e.seq, e])) });
  assert.ok(detail, 'the detail was rendered');
  const host = doc.getElementById('node-detail');
  assert.equal(host.hidden, false);
  const text = textOf(host);
  assert.match(text, /check@1/, 'the step is named');
  assert.match(text, /失败/, 'its status');
  assert.match(text, /E_JUDGE_FALSE/, 'the failure code');
  assert.match(text, /fix the rule/, 'the fix');
  assert.match(text, /时限 300s/, 'the deadline');
  assert.match(text, /81 ms/, 'the duration');
  assert.match(text, /入参/, 'inputs section');
  assert.match(text, /出参/, 'outputs section');
  assert.match(text, /plan_ok/, 'the outputs it reported');
  assert.match(text, /原始事件/, 'the raw events');

  // #72: 「被拒写」在记录页上看得见——note 与运行时原话，不只是 action
  const refused = page.renderNodeDetail('design@1', { cells: CELLS, events: new Map(events().map((e) => [e.seq, e])) });
  assert.ok(refused);
  const rText = textOf(doc.getElementById('node-detail'));
  assert.match(rText, /E_RUNTIME_NO_ARTIFACT/);
  assert.match(rText, /拒绝了写文件（no-write）/, 'the note is explained');
  assert.match(rText, /运行时原话/, 'the runtime\'s own words are shown');
  assert.match(rText, /permission request was denied/);
  assert.match(rText, /runtime\.full_permissions/);

  const ok = page.renderNodeDetail('analyze@1', { cells: CELLS, events: new Map(events().map((e) => [e.seq, e])) });
  assert.ok(ok);
  const okText = textOf(doc.getElementById('node-detail'));
  assert.match(okText, /成功/);
  assert.match(okText, /输入 29,581 · 输出 1,780 · 费用 \$0\.0492/, 'the usage numbers, as recorded');
  assert.match(okText, /claude 2\.1\.335/, 'the program and its version');
});

test('#57 a step nobody knows nothing is shown; the close hides the detail again', () => {
  const doc = fakeDocument();
  const page = createPage(doc);
  assert.equal(page.renderNodeDetail('nope@1', { cells: CELLS, events: new Map() }), null);
  assert.equal(doc.getElementById('node-detail').hidden, true);
  page.renderNodeDetail('analyze@1', { cells: CELLS, events: new Map(events().map((e) => [e.seq, e])) });
  page.closeNodeDetail();
  assert.equal(doc.getElementById('node-detail').hidden, true);
  assert.equal(doc.getElementById('node-detail').children.length, 0);
});

test('#71: a step with no artifacts but with outputs says the values went downstream — two cases', async () => {
  const doc = fakeDocument();
  const page = createPage(doc);
  const events71 = [
    { seq: 1, stage: 's', iteration: 1, type: 'stage.start', payload: { timeout_s: 300 } },
    { seq: 2, stage: 's', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [], outputs: { result: 1 } } } },
    { seq: 3, stage: 't', iteration: 1, type: 'stage.start', payload: { timeout_s: 300 } },
    { seq: 4, stage: 't', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [], summary: 't', evidence: [] } } },
    { seq: 5, stage: 'u', iteration: 1, type: 'stage.start', payload: { timeout_s: 300 } },
    { seq: 6, stage: 'u', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [{ path: 'u/out.json', kind: 'file' }], summary: 'u', evidence: [], outputs: { x: 1 } } } },
  ];
  // the table's cells, built here from stageProducts' rows and the page's own words
  const { stageProducts } = await import('../ui/records-live.js');
  const nameOf = (row) => (!row.none ? row.path
    : (row.outputKeys ? row.outputKeys.length > 0 : row.outputsOnly)
      ? '（无产物）这一步只把值交给下游，没有写出文件' : '（无产物）');
  const cells = stageProducts(events71).map((row) => [row.stage, nameOf(row), row.kind]);
  // ① no artifacts + outputs -> the plain row plus the explanation
  assert.deepEqual(cells[0].slice(0, 2), ['s', '（无产物）这一步只把值交给下游，没有写出文件']);
  // ② neither -> the plain row, no explanation
  assert.deepEqual(cells[1], ['t', '（无产物）', null]);
  // ③ an artifact -> the path, no explanation
  assert.deepEqual(cells[2].slice(0, 3), ['u', 'u/out.json', 'file']);
  assert.equal(cells.filter((c) => String(c[1]).includes('这一步只把值交给下游')).length, 1, 'only the step with outputs says it');
});

test('#73: a file product carries an 「打开」 button, and opening it loads the file', async () => {
  // The fake DOM ignores innerHTML as HTML and gives one stand-in for querySelector:
  // the table's rows land on that stand-in (`facts-products`' child), so this test looks
  // for the button there and dispatches its own click handler.
  const doc = fakeDocument();
  const page = createPage(doc);
  const events73 = [
    { seq: 1, stage: 'p', iteration: 1, type: 'stage.start', payload: { timeout_s: 300 } },
    { seq: 2, stage: 'p', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [{ path: '.forge/runs/r1/node/p@1/plan.md', kind: 'file' }], summary: 'p', evidence: [] } } },
    { seq: 3, stage: 'q', iteration: 1, type: 'stage.start', payload: { timeout_s: 300 } },
    { seq: 4, stage: 'q', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [], summary: 'q', evidence: [] } } },
  ];
  page.__setRunId('r1');
  page.__setEvents(events73);
  page.renderRunFacts();
  const table = doc.getElementById('facts-products');
  const tbody = table.querySelector('tbody');
  assert.equal(tbody.children.length, 2, 'two product rows');
  const buttons = [];
  const walk = (node) => {
    for (const c of node.children ?? []) {
      if (String(c.tagName ?? c.tag).toLowerCase() === 'button') buttons.push(c);
      walk(c);
    }
  };
  walk(tbody.children[0]);
  assert.equal(buttons.length, 1, 'one openable product (a step that wrote nothing has no button)');
  assert.equal(buttons[0].textContent, '打开');
  // the click goes to the artifact route, and the drawer opens
  const seen = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); return { ok: true, url: String(url), headers: { get: (k) => (k === 'content-length' ? '8' : null) }, text: async () => '# plan\n' }; };
  try {
    ((buttons[0]._ls?.click) ?? []).forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    globalThis.fetch = oldFetch;
  }
  assert.match(seen[0] ?? '', /\/records\/artifact\?run=r1&path=\.forge%2Fruns%2Fr1%2Fnode%2Fp%401%2Fplan\.md/);
  assert.equal(doc.getElementById('artifact-drawer').hidden, false, 'the drawer opens');
});

test('#73: a run whose only product is the design plan.md has the bundle button inert too', () => {
  const doc = fakeDocument();
  const page = createPage(doc);
  page.__setRunId('r1');
  page.__setEvents([
    { seq: 1, stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { seq: 2, stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: '.forge/runs/r1/node/design@1/plan.md', kind: 'file' }], summary: 's', evidence: [] } } },
  ]);
  page.renderRunFacts();
  const a = doc.getElementById('bundle-link');
  assert.equal(a.classList.contains('disabled'), true, 'plan.md alone is not a registered product');
  assert.equal(doc.getElementById('bundle-note').textContent, '这次运行没有登记产物');
});

test('#73: 「下载全部产物」 links to the bundle; with no registered product it is inert and says so', () => {
  const doc = fakeDocument();
  const page = createPage(doc);
  page.__setRunId('r1');
  page.__setEvents([
    { seq: 1, stage: 'c', iteration: 1, type: 'stage.start', payload: {} },
    { seq: 2, stage: 'c', iteration: 1, type: 'stage.end', payload: { status: 'ok', archive: true, submit: { artifacts: [{ path: 'node/p@1/cat-bike.html', kind: 'file' }], summary: 'c', evidence: [] } } },
  ]);
  page.renderRunFacts();
  let a = doc.getElementById('bundle-link');
  assert.equal(a.href, '/records/artifact-bundle?run=r1');
  assert.equal(a.classList.contains('disabled'), false);
  page.__setEvents([{ seq: 1, stage: 'p', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [], summary: 'p', evidence: [] } } }]);
  page.renderRunFacts();
  a = doc.getElementById('bundle-link');
  assert.equal(a.classList.contains('disabled'), true, 'nothing registered: the button is inert');
  assert.equal(doc.getElementById('bundle-note').textContent, '这次运行没有登记产物');
});
