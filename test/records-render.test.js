// #返修（员工一号 2026-12-03）: a run's detail page must draw its step table in a REAL
// browser. It did not: the page passed '' (the "no facts row"/"no tools row" result)
// to `appendChild`, which throws on a string; the whole page lived in one IIFE, so a
// thrown error became an unhandled rejection and the page just looked empty. The old
// test's fake DOM accepted '' silently — this one follows the browser's rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createPage } from '../ui/records.js';

// A minimal DOM: `innerHTML` keeps its text, `appendChild` refuses anything that is
// not an element (the browser's rule), and `insertAdjacentHTML('beforeend', …)` is
// how the page adds HTML text.
function fakeEl(tag = 'div') {
  const el = {
    tag: String(tag).toUpperCase(),
    nodeType: 1,
    children: [],
    htmlChildren: [],
    _html: '',
    className: '',
    dataset: {},
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); this.htmlChildren.push(this._html); },
    appendChild(c) {
      if (!c || typeof c !== 'object' || c.nodeType !== 1) {
        throw new TypeError("Failed to execute 'appendChild' on 'Node': parameter 1 is not of type 'Node'.");
      }
      this.children.push(c);
      return c;
    },
    insertAdjacentHTML(pos, html) {
      if (pos !== 'beforeend') throw new Error(`unexpected position ${pos}`);
      this.htmlChildren.push(String(html));
    },
    querySelector(sel) {
      if (!this._tb) this._tb = fakeEl(sel);
      return this._tb;
    },
    append() {},
    addEventListener() {},
  };
  return el;
}
function fakeDocument() {
  const els = new Map();
  return {
    createElement: (t) => fakeEl(t),
    createElementNS: (_ns, t) => fakeEl(t),
    getElementById: (id) => { if (!els.has(id)) els.set(id, fakeEl(id)); return els.get(id); },
  };
}

const END = (stage, seq) => ({ seq, type: 'stage.end', stage, iteration: 1, payload: { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [], summary: stage, evidence: [], tools: [] } } });
const CELLS = [
  { key: 'a@1', stage: 'a', iteration: 1, status: 'ok', lastSeq: 2 },
  { key: 'b@1', stage: 'b', iteration: 1, status: 'ok', lastSeq: 4 },
];
const EVENTS = [END('a', 2), END('b', 4)];

test('the page works with nothing but a fake DOM (no global document)', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  const doc = fakeDocument();
  const page = createPage(doc);
  assert.equal(typeof page.renderCells, 'function');
});

test('a step without a facts or tools row still draws: appendChild never gets a string', () => {
  const doc = fakeDocument();
  const page = createPage(doc);
  page.renderCells(CELLS, new Map(EVENTS.map((e) => [e.seq, e])));
  assert.equal(doc.getElementById('steps').querySelector('tbody').children.length, 2, 'both steps are drawn');
});

test('#97 a queued run has its own row: 排队中（第 N 位） and a 中止排队 button; a started run has no such button', async () => {
  const doc = fakeDocument();
  const rows = [
    { run_id: 'q-run-1', run_started_at: '2026-12-16T06:00:00.000Z', status: 'queued', flow: 'animal-bike', flow_path: 'flows/x.yaml', cells: 0, queue_position: 2 },
    { run_id: 'ok-run', run_started_at: '2026-12-16T05:00:00.000Z', status: 'ok', flow: 'animal-bike', flow_path: 'flows/x.yaml', cells: 3 },
  ];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ runs: rows, version: 'x', projects: [] }) });
  globalThis.location = { search: '?project=x', hash: '' };
  try {
    const page = createPage(doc);
    await page.renderList();
    const tbody = doc.getElementById('runs').querySelector('tbody');
    assert.equal(tbody.children.length, 2);
    const queuedHtml = tbody.children.find((tr) => String(tr.innerHTML).includes('q-run-1'));
    const okHtml = tbody.children.find((tr) => String(tr.innerHTML).includes('ok-run'));
    assert.match(queuedHtml.innerHTML, /排队中（第 2 位）/);
    assert.match(queuedHtml.innerHTML, /中止排队/);
    assert.match(queuedHtml.innerHTML, /queue-cancel/);
    assert.doesNotMatch(okHtml.innerHTML, /中止排队/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('#97 the canvas says a queued run is waiting (已排队 … 第 N 位), not 已开跑', async () => {
  const src = fs.readFileSync(new URL('../ui/canvas.js', import.meta.url), 'utf8');
  assert.match(src, /j\.queued === true/);
  assert.match(src, /已排队 \$\{j\.run_id\}（第 \$\{j\.queue_position/);
});
