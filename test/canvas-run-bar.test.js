// #89 (shangxinha: 「打开流水线，右侧没有填写 initial 参数 animal 的地方」): the run
// inputs were one tab's — opening a node switched tabs and they were gone. The run bar
// is a row under the canvas, always visible; its parameters come from the flow's start
// node (#43), and a run's values are that run's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseFlow } from '../ui/flow-yaml.js';

const REPO = new URL('..', import.meta.url).pathname;
const ANIMAL = fs.readFileSync(`${REPO}examples/animal-bike/flows/animal-bike.yaml`, 'utf8');

// ui/canvas.js binds `document`/`window` at import; the two pure helpers are read out of
// its text and evaluated here (the pattern test/canvas.test.js uses for the page's rules).
const page = fs.readFileSync(`${REPO}ui/canvas.js`, 'utf8');
const helper = (n) => {
  const from = page.indexOf(`export function ${n}(`);
  assert.ok(from > 0, `${n} is in ui/canvas.js`);
  const body = page.slice(from, page.indexOf('\n}\n', from) + 3).replace(`export function ${n}(`, 'return function (');
  return new Function(body)();
};

test('#89 the parameters are the start node\'s (an old flow\'s top-level params as the fallback)', () => {
  const f = helper('declaredParams');
  const flow = parseFlow(ANIMAL);
  assert.deepEqual(Object.keys(f(flow)), ['animal', 'style'], 'animal-bike declares animal + style on its start node');
  assert.equal(f(flow).animal.default, '猫');
  const old = parseFlow('id: old\nparams:\n  goal: { type: string, default: "x" }\nnodes:\n  - id: a\n    type: design\n');
  assert.deepEqual(Object.keys(f(old)), ['goal'], 'a flow from before #43 keeps its top-level params');
  assert.deepEqual(f(parseFlow('id: none\nnodes:\n  - id: a\n    type: start\n')), {});
  // the start node is `type: start`, not whatever the entry names: a flow whose entry
  // is some other node declares its params on the start node all the same
  const odd = parseFlow('id: odd\nentry: b\nnodes:\n  - id: a\n    type: start\n    params:\n      animal: { type: string, default: "狗" }\n  - id: b\n    uses: block:design@1\n');
  assert.deepEqual(Object.keys(f(odd)), ['animal'], 'the start node, whichever node is the entry');
});

test('#89 a run value follows the declared type', () => {
  const v = helper('runValue');
  assert.equal(v({ type: 'number' }, '3'), 3);
  assert.equal(v({ type: 'number' }, 'abc'), 'abc');
  assert.equal(v({ type: 'boolean' }, 'true'), true);
  assert.equal(v({ type: 'string' }, '狗'), '狗');
  assert.equal(v({ type: 'string' }, ''), undefined);
});

test('#89 the bar is in the page, outside the tabs; the old params table and run panel are gone', () => {
  const html = fs.readFileSync(`${REPO}ui/index.html`, 'utf8');
  assert.match(html, /<footer id="run-bar"[^>]*>/, 'the run bar is a footer of the page');
  assert.match(html, /id="run-params"/);
  assert.match(html, /id="run-reset"/);
  assert.match(html, /id="btn-run-bar"/);
  // #95: the bar is its own row of the page, right after the working row (`</main>`)
  // and before the run-progress footer — not inside the right column's tabs, and never
  // over the canvas. (#89 had put it inside <main> as a wrapped last row; on a long
  // inspector that row landed under the footer.)
  const bar = html.indexOf('id="run-bar"');
  assert.ok(bar > html.indexOf('</main>'), 'the bar is its own row after the working row');
  assert.ok(bar > html.indexOf('id="pane-homer"'), 'the bar is after the tabs, not inside one');
  assert.ok(bar < html.indexOf('id="run-fields"'), 'and above the run-progress block');
  // the old two places are gone: no params table in the flow tab, no run panel in the pane
  assert.ok(!page.includes('renderParamsTable'), 'the flow tab\'s params table is removed');
  assert.ok(!page.includes('renderRunPanel'), 'the pane\'s run panel is removed');
  assert.ok(!page.includes('btn-run-empty'), 'the pane\'s second 运行 button is removed');
});
