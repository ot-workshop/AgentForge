// #31: the flow schema is the one declaration of a node's fields, and every
// node kind survives a canvas round trip (YAML → model → YAML) with the same
// meaning — what the file says is what the form shows, and nothing is dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLOW_SCHEMA, nodeFields, nodeKind, resolvedFields } from '../src/flow-schema.js';
import { parseFlow, exportFlow, semantics } from '../ui/flow-yaml.js';

test('#31 every node kind declares id and a kind-specific field, and agent nodes keep `uses`', () => {
  for (const k of ['agent', 'script', 'judge', 'call']) {
    const names = nodeFields(k).map((f) => f.name);
    assert.ok(names.includes('id'), k);
  }
  assert.ok(nodeFields('agent').some((f) => f.name === 'uses' && f.required));
  assert.ok(nodeFields('script').some((f) => f.name === 'run' && f.required));
  assert.ok(nodeFields('judge').some((f) => f.name === 'test' && f.required));
  assert.ok(nodeFields('call').some((f) => f.name === 'connector' && f.required));
  assert.equal(nodeKind({ type: 'call' }), 'call');
  assert.equal(nodeKind({}), 'agent');
  assert.equal(nodeKind({ type: 'script' }), 'script');
  assert.equal(nodeKind({ type: 'nonsense' }), 'agent');
});

test('#31 the schema is pure data a form can walk: every field has a known kind', () => {
  const kinds = new Set(['text', 'multiline', 'number', 'integer', 'boolean', 'enum', 'map', 'list', 'ref', 'json', 'readonly', 'object']);
  const walk = (fields) => {
    for (const f of fields ?? []) {
      assert.ok(kinds.has(f.kind), `${f.name}: ${f.kind}`);
      if (f.kind === 'enum') assert.ok(Array.isArray(f.options) && f.options.length, `${f.name} needs options`);
      if (Array.isArray(f.fields) || f.kind === 'object') walk(resolvedFields(f));
    }
  };
  for (const k of Object.keys(FLOW_SCHEMA.node.kinds)) walk(FLOW_SCHEMA.node.kinds[k].fields);
  walk(FLOW_SCHEMA.node.common);
  walk(FLOW_SCHEMA.edge.fields);
  walk(FLOW_SCHEMA.flow.fields);
  for (const p of Object.values(FLOW_SCHEMA.events)) walk(p.fields);
});

const ROUND = (text) => exportFlow(parseFlow(text));

test('#31 round trip: a script/judge flow keeps `type`, params, run, outputs, test and edges', () => {
  const src = `id: news
version: 1
entry: fetch
params:
  topic: { type: string, default: ai }
nodes:
  - id: fetch
    type: script
    run: node $PROJECT/scripts/fetch.mjs
    with:
      topic: "{{params.topic}}"
    outputs:
      items: { type: json }
  - id: enough
    type: judge
    test:
      from: fetch.items
      count: { gte: 3 }
  - id: design
    uses: block:design@1
    with:
      request: "plan it"
edges:
  - from: fetch
    to: enough
  - from: enough
    to: design
    on: { from: check.result, status: pass }
`;
  const once = ROUND(src);
  const twice = ROUND(once);
  assert.deepEqual(semantics(parseFlow(once)), semantics(parseFlow(src)), 'YAML → model → YAML means the same flow');
  assert.equal(once, twice, 'and the second round trip is a fixed point');
  const model = parseFlow(once);
  assert.deepEqual(model.nodes.map((n) => n.type ?? null), ['script', 'judge', null], 'type survives; an agent node has none');
  assert.deepEqual(model.extra.params, { topic: { type: 'string', default: 'ai' } }, 'flow params survive');
});

test('#31 round trip: an unknown node field is carried, not dropped', () => {
  const src = `id: x
version: 1
entry: a
nodes:
  - id: a
    type: script
    run: node a.mjs
    futureField: {k: 1}
edges: []
`;
  const out = ROUND(src);
  assert.match(out, /futureField:/);
  assert.deepEqual(semantics(parseFlow(out)), semantics(parseFlow(src)));
});
