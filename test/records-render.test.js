// #返修（员工一号 2026-12-03）: a run's detail page must draw its step table in a REAL
// browser. It did not: the page passed '' (the "no facts row"/"no tools row" result)
// to `appendChild`, which throws on a string; the whole page lived in one IIFE, so a
// thrown error became an unhandled rejection and the page just looked empty. The old
// test's fake DOM accepted '' silently — this one follows the browser's rule.
import test from 'node:test';
import assert from 'node:assert/strict';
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
