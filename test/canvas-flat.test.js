// #84: the console's own reader (parseSubset) reads a list as its own block; a map stays
// a map. The canvas's exporter must write what a node holds in a form it reads back the
// same — the animal sample carries `include: ["**/*.html"]` and `outputs: {check: {type:
// json}}`, which the exporter used to write as the STRING of a JSON array / object.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseFlow, exportFlow } from '../ui/flow-yaml.js';
import { parseSubset } from '../ui/flow-yaml.js';

const REPO = new URL('..', import.meta.url).pathname;
const FLOW = fs.readFileSync(`${REPO}examples/animal-bike/flows/animal-bike.yaml`, 'utf8');

test('#84 the console reads a node list and a nested map back as the flow wrote them', () => {
  const out = exportFlow(parseFlow(FLOW));
  const doc = parseSubset(out);
  const collect = doc.nodes.find((n) => n.id === 'collect');
  assert.deepEqual(collect.include, ['**/*.html'], 'a list stays a list');
  const check = doc.nodes.find((n) => n.id === 'check');
  assert.deepEqual(check.outputs, { check: { type: 'json' } }, 'a nested map stays a map');
  // …and opening the export again gives the same model
  assert.deepEqual(parseFlow(out), parseFlow(FLOW));
});
