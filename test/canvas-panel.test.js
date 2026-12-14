// #32 step 2: the node panel is built from the catalog. `panelSpec` is pure, so a
// recording `make` checks that every declared kind of every declared field draws a
// control — a new catalog kind without a control is a failing test, not a silent
// text box.
import test from 'node:test';
import assert from 'node:assert/strict';
import { panelSpec, panelShape, inspectorSpec, buildControl, CONTROL_KINDS, supportedControls, setPath, getPath, paramsObject, undeclaredRefs } from '../ui/canvas-panel.js';
import { FLOW_SCHEMA, nodeFields } from '../src/flow-schema.js';
import { controlFor, formModel } from '../ui/canvas-form.js';

function recorder() {
  const calls = [];
  const push = (kind) => (...args) => { const r = { kind, args }; calls.push(r); return r; };
  return {
    calls,
    field: push('field'), number: push('number'), toggle: push('toggle'), select: push('select'),
    group: (label, children) => { const r = { kind: 'group', args: [label, children] }; calls.push(r); return r; },
    mapText: push('mapText'), readonly: push('readonly'),
  };
}

test('#32 every field the catalog declares has a control for its kind', () => {
  const all = [];
  for (const k of Object.keys(FLOW_SCHEMA.node.kinds)) all.push(...nodeFields(k));
  all.push(...FLOW_SCHEMA.edge.fields, ...FLOW_SCHEMA.flow.fields);
  for (const p of Object.values(FLOW_SCHEMA.events)) all.push(...p.fields);
  for (const f of all) {
    const c = controlFor(f);
    const KNOWN_SCHEMA_KINDS = ['text', 'multiline', 'number', 'integer', 'boolean', 'enum', 'map', 'list', 'ref', 'json', 'readonly', 'object'];
    assert.ok(KNOWN_SCHEMA_KINDS.includes(f.kind), `${f.name}: catalog kind ${JSON.stringify(f.kind)} has no model mapping (every kind must map explicitly in canvas-form.js CONTROL)`);
    assert.ok(CONTROL_KINDS.includes(c.control), `${f.name}: ${c.control} has no panel control`);
    const r = recorder();
    assert.doesNotThrow(() => buildControl(c, r, { strict: false }), `${f.name} (${c.control})`);
    assert.ok(r.calls.length >= 1, `${f.name} drew nothing`);
  }
  // The whole catalog's control vocabulary is inside CONTROL_KINDS.
  for (const c of supportedControls(all)) assert.ok(CONTROL_KINDS.includes(c), c);
});

test('#32 each node kind draws its fields in catalog order with the right control', () => {
  for (const kind of ['agent', 'script', 'judge', 'call']) {
    const node = kind === 'agent' ? { id: 'n', uses: 'block:design@1' } : { id: 'n', type: kind };
    const r = recorder();
    const spec = panelSpec(node, r);
    assert.equal(spec.kind, kind);
    // #67: `ui` is not a field; `runtime` is an optional group the panel itself adds
    // #96 B: `fanout` is an optional group like `runtime` (drawn only once the node has it)
    const shown = (f) => !(kind === 'agent' && f.name === 'type') && f.name !== 'ui' && f.name !== 'runtime' && f.name !== 'fanout';
    const expected = nodeFields(kind)
      .filter(shown)
      .map((f) => controlFor(f).control);
    assert.equal(spec.fields.length, expected.length, kind);
    // The outer shape of the panel, in catalog order, one builder per field.
    const shape = panelShape(kind);
    assert.deepEqual(shape.map((x) => x.name), nodeFields(kind).map((f) => f.name).filter((n) => !(kind === 'agent' && n === 'type') && n !== 'ui' && n !== 'runtime' && n !== 'fanout'), kind);
    const mapped = expected.map((c) => ({ select: 'select', group: 'group', number: 'number', checkbox: 'toggle', map: 'mapText', list: 'mapText', json: 'mapText', readonly: 'readonly' }[c] ?? 'field'));
    assert.ok(spec.fields.length === expected.length);
    assert.deepEqual(shape.map((x) => x.builder), mapped, kind);
    // …and every call in the node's panel is a known builder call.
    for (const c of r.calls) assert.ok(['field', 'number', 'toggle', 'select', 'group', 'mapText', 'readonly'].includes(c.kind), c.kind);
  }
});

test('#32 judge rules are a group of controls (from/equals/len/includes/count/number), not one text box', () => {
  const r = recorder();
  const spec = panelSpec({ id: 'j', type: 'judge', test: { from: 'a.items', count: { gte: 3 } } }, r);
  const testGroup = spec.fields.find((c) => c.kind === 'group' && c.args[0] === 'test');
  assert.ok(testGroup, 'judge has a test group');
  // #67: `runtime` is an optional group the panel adds at the end (it used to be a
  // default field of every kind); the catalog still carries its controls
  assert.equal(spec.fields.some((c) => c.kind === 'group' && c.args[0] === 'runtime'), false, 'not a default field any more');
  assert.ok(formModel('judge', { defaults: true }).find((f) => f.name === 'runtime')?.children.length >= 4, 'the runtime group still has its controls');
});

test('#32 unknown node fields are drawn read-only and kept', () => {
  const node = { id: 'n', type: 'script', run: 'x', futureField: { k: 1 } };
  const r = recorder();
  const spec = panelSpec(node, r);
  assert.equal(spec.extra.length, 1);
  assert.equal(spec.extra[0].kind, 'readonly');
  assert.equal(spec.extra[0].args[0], 'futureField');
  assert.deepEqual(node.futureField, { k: 1 }, 'panel building never mutates the node');
});

test('#32 a control kind missing from the table is refused, not turned into a text box', () => {
  assert.throws(() => buildControl({ name: 'x', control: 'slider' }, recorder()), /no panel control/);
});

test('#32 inspectorSpec: every field is a model control with children for groups, extras read-only', () => {
  const spec = inspectorSpec({ id: 'n', type: 'judge', test: { from: 'a.x', len: 2 }, zzz: 1 });
  assert.equal(spec.kind, 'judge');
  const test = spec.fields.find((f) => f.name === 'test');
  assert.equal(test.control, 'group');
  assert.deepEqual(test.children.map((c) => c.name), ['from', 'equals', 'len', 'includes', 'count', 'number']);
  assert.deepEqual(spec.extras.map((x) => x.name), ['zzz']);
  assert.equal(spec.extras[0].control, 'readonly');
});

test('#32 setPath/getPath: nested writes, empty deletes, unknown keys untouched', () => {
  const node = { id: 'n', type: 'call', with: { url: 'x' }, future: { k: 1 } };
  const a = setPath(node, ['with', 'url'], 'y');
  assert.deepEqual(a.with, { url: 'y' });
  assert.deepEqual(a.future, { k: 1 });
  assert.deepEqual(node.with, { url: 'x' }, 'setPath is pure');
  const b = setPath(node, ['with', 'url'], undefined);
  assert.equal(b.with, undefined, 'a mapping whose last key was cleared is removed, not left as {}');
  assert.deepEqual(setPath({ with: { url: 'x', more: 1 } }, ['with', 'url'], undefined).with, { more: 1 });
  const c = setPath(node, ['runtime', 'executor'], 'codex');
  assert.deepEqual(c.runtime, { executor: 'codex' });
  const d = setPath(c, ['runtime', 'executor'], undefined);
  assert.equal(d.runtime, undefined, 'an emptied nested mapping is removed');
  assert.deepEqual(d.future, { k: 1 });
  assert.equal(getPath(d, ['future', 'k']), 1);
  assert.equal(getPath(d, ['nope', 'x']), undefined);
});

test('#32 paramsObject keeps only declared cells, and undeclaredRefs finds missing references (not env)', () => {
  assert.deepEqual(paramsObject([{ name: 'topic', cells: { type: 'string', default: 'ai', required: undefined } }, { name: 'n' }]), { topic: { type: 'string', default: 'ai' }, n: {} });
  const flow = { extra: { params: { topic: {} } }, nodes: [
    { id: 'a', with: { request: '{{params.topic}} {{ params.missing }}' } },
    { id: 'b', env: { K: 'cred://x' }, with: { deep: { v: '{{params.missing}}' } } },
    { id: 'c', with: { ok: '{{params.topic}}' } },
  ] };
  assert.deepEqual(undeclaredRefs(flow), [{ node: 'a', missing: ['missing'] }, { node: 'b', missing: ['missing'] }]);
  assert.deepEqual(undeclaredRefs({ extra: { params: {} }, nodes: [{ id: 'x', with: { v: '{{params.zzz}}' } }] }), [{ node: 'x', missing: ['zzz'] }]);
});
