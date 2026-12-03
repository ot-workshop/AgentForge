// #57 (员工一号 0b7923cc): a failed (or stopped) step's detail shows the command that
// reruns it, for a person to copy; a successful step shows none; nothing on the page
// runs it.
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
    append(...xs) { this.children.push(...xs); },
    replaceChildren(...xs) { this.children = xs; this._html = ''; },
    addEventListener() {},
    setAttribute() {},
    querySelector() { if (!this._child) this._child = fakeEl(); return this._child; },
    querySelectorAll() { return []; },
  };
  return el;
}
function fakeDocument() {
  const els = new Map();
  return { getElementById: (id) => { if (!els.has(id)) els.set(id, fakeEl(id)); return els.get(id); }, createElement: (t) => fakeEl(t), createElementNS: (_n, t) => fakeEl(t) };
}
const textOf = (node) => (typeof node === 'string' ? node : `${node.textContent ?? ''}${node._html ?? ''}${(node.children ?? []).map(textOf).join('')}`);

const ev = (seq, stage, type, payload, iteration = 1) => ({ seq, stage, iteration, type, payload });
function runWith(status, error) {
  return [
    ev(1, 'check', 'stage.start', { timeout_s: 300 }),
    ev(3, 'check', 'stage.end', { status, submit: { v: 1, status, artifacts: [], summary: 's', evidence: [], runtime: { name: 'script', duration_ms: 12 } }, ...(error ? { error } : {}) }),
  ];
}
const CELL = [{ key: 'check@1', stage: 'check', iteration: 1, status: 'failed', lastSeq: 3 }];

function detailFor(doc, evs) {
  const page = createPage(doc);
  page.__setRunId('20261203101847-ac04');
  page.renderNodeDetail('check@1', { cells: CELL, events: new Map(evs.map((e) => [e.seq, e])) });
  return textOf(doc.getElementById('node-detail'));
}

test('#57 a failed step offers the rerun command to copy, with the run id and the stage', () => {
  const doc = fakeDocument();
  const text = detailFor(doc, runWith('failed', { code: 'E_JUDGE_FALSE', fix: { action: 'fix the rule' } }));
  assert.match(text, /重跑（由人执行）/);
  assert.match(text, /forge rerun --run 20261203101847-ac04 --from check/);
  assert.match(text, /复制/);
});

test('#57 a stopped step offers it too; a successful step does not', () => {
  const doc = fakeDocument();
  assert.match(detailFor(doc, runWith('aborted')), /forge rerun --run 20261203101847-ac04 --from check/);
  assert.ok(!/forge rerun/.test(detailFor(doc, runWith('ok'))));
});
