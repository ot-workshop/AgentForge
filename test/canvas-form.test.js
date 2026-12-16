// #32 step 1: the schema → form model is pure, keeps the kind's fields in catalog
// order, and a YAML → model → YAML round trip keeps the same meaning for every
// node kind (including `call`), unknown fields included.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formModel, controlFor, extraFields, setField, parseControl, summary, judgeLine, outputsLine, paramsTable, nodeForm, nodeKind } from '../ui/canvas-form.js';
import { nodeFields } from '../src/flow-schema.js';
import { parseFlow, exportFlow, semantics } from '../ui/flow-yaml.js';

const CONTROLS = new Set(['text', 'multiline', 'number', 'checkbox', 'select', 'map', 'list', 'ref', 'json', 'readonly', 'group']);

test('#32 controlFor maps every catalog kind to one control', () => {
  for (const k of ['text', 'multiline', 'number', 'integer', 'boolean', 'enum', 'map', 'list', 'ref', 'json', 'readonly', 'object']) {
    assert.ok(CONTROLS.has(controlFor({ name: 'f', kind: k }).control), k);
  }
  const e = controlFor({ kind: 'enum', options: ['a', 'b'] });
  assert.equal(e.control, 'select');
  assert.deepEqual(e.options, ['a', 'b']);
  const n = controlFor({ kind: 'integer', min: 1 });
  assert.equal(n.control, 'number');
  assert.equal(n.integer, true);
  const g = controlFor({ name: 'runtime', kind: 'object', fields: 'runtime' });
  assert.equal(g.control, 'group');
  // #51: `full_permissions` is the claude-code opt-in, with its consequence as the doc
  assert.deepEqual(g.children.map((c) => c.name), ['executor', 'model', 'timeout_s', 'idle_timeout_s', 'sandbox', 'full_permissions']);
  assert.match(g.children.find((c) => c.name === 'full_permissions').doc, /may read and write any file/);
});

test('#32 formModel: each node kind gets its catalog fields in order (agent has no type)', () => {
  for (const kind of ['agent', 'script', 'judge', 'call']) {
    // #67: `ui` is never a field; `runtime` is optional (the panel adds its group);
    // #96 B: `fanout` is optional too — drawn once the node has one, kept read-only otherwise
    const names = formModel(kind).map((c) => c.name);
    assert.deepEqual(names, nodeFields(kind).map((f) => f.name).filter((n) => !(kind === 'agent' && n === 'type') && n !== 'ui' && n !== 'runtime' && n !== 'fanout'), kind);
    assert.ok(formModel(kind, { defaults: true }).some((c) => c.name === 'runtime'), kind);
  }
  assert.ok(formModel('agent').some((c) => c.name === 'uses'));
  assert.ok(formModel('judge').some((c) => c.name === 'test' && c.control === 'group'));
  assert.ok(formModel('judge').find((c) => c.name === 'test').children.some((c) => c.name === 'from'));
  assert.equal(nodeKind({}), 'agent');
  assert.equal(nodeKind({ type: 'call' }), 'call');
});

test('#32 values: setField removes an empty optional field, parseControl types by control, extras survive', () => {
  const node = { id: 'x', with: { a: 1 }, future: { k: 1 } };
  assert.deepEqual(setField(node, 'with', undefined), { id: 'x', future: { k: 1 } });
  assert.deepEqual(setField(node, 'run', 'node a.js'), { id: 'x', with: { a: 1 }, future: { k: 1 }, run: 'node a.js' });
  assert.equal(parseControl({ control: 'number', integer: true }, '3'), 3);
  assert.equal(parseControl({ control: 'number', integer: true }, '3.5'), undefined);
  assert.equal(parseControl({ control: 'checkbox' }, 'true'), true);
  assert.equal(parseControl({ control: 'text' }, ''), undefined);
  assert.deepEqual(extraFields('script', node), ['future']);
});

const ROUND = (text) => exportFlow(parseFlow(text));

test('#32 round trip for every kind keeps the same meaning, unknown fields included', () => {
  const src = `id: all
version: 1
entry: a
params:
  topic: { type: string, default: ai }
nodes:
  - id: a
    uses: block:design@1
    with:
      request: "x {{params.topic}}"
  - id: s
    type: script
    run: node $PROJECT/s.mjs
    outputs: { items: { type: json } }
  - id: j
    type: judge
    test: { from: s.items, count: { gte: 3 } }
  - id: c
    type: call
    connector: http
    with: { url: "http://127.0.0.1/x" }
    futureField: { k: 1 }
edges:
  - from: a
    to: s
  - from: s
    to: j
  - from: j
    to: c
    on: { from: check.result, status: pass }
`;
  const out = ROUND(src);
  assert.deepEqual(semantics(parseFlow(out)), semantics(parseFlow(src)));
  assert.equal(ROUND(out), out, 'a second round trip is a fixed point');
  assert.match(out, /futureField:/, 'the unknown field survives');
  const m = parseFlow(out);
  assert.deepEqual(m.nodes.map((n) => n.type ?? 'agent'), ['agent', 'script', 'judge', 'call']);
});

test('#32 the same control table serves the records page (summary / judgeLine / outputsLine / paramsTable)', () => {
  assert.equal(summary('text', 'a'.repeat(200)).length, 161);
  assert.equal(summary('readonly', { a: 1 }), '{"a":1}');
  assert.equal(judgeLine({ judge: { rule: 'count.gte=3', fact: 2 } }), '规则 count.gte=3 · 依据 2');
  assert.equal(outputsLine({ items: [1, 2, 3], meta: { a: 1 }, name: 'ok' }), 'items: list(3) · meta: map(1) · name: "ok"');
  assert.deepEqual(paramsTable({ topic: { type: 'string', default: 'ai' } }).map((r) => [r.name, r.cells.type, r.cells.default]), [['topic', 'string', 'ai']]);
  const f = nodeForm({ id: 'j', type: 'judge', test: { from: 'x.items' }, mystery: 1 });
  assert.equal(f.kind, 'judge');
  assert.deepEqual(f.extra, [{ name: 'mystery', control: 'readonly', value: 1 }]);
  assert.equal(f.fields.find((c) => c.name === 'test').control, 'group');
});
