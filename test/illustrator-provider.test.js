// #83 (shangxinha「肯定要真实 provider」): the drawing agent is a real-provider agent —
// the sample spec names a real executor and a model, and its block says the node needs
// full permissions to write the page (the spec never opens them for a person).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../src/yamlish.js';
import { resolveExecutor } from '../src/run.js';

const REPO = new URL('..', import.meta.url).pathname;

test('#83 illustrator is a real-provider agent: claude-code with a model, not the fixture fake', () => {
  const spec = parseYaml(fs.readFileSync(path.join(REPO, 'agents', 'illustrator.yaml'), 'utf8'));
  assert.notEqual(spec.model?.provider, 'fake', 'not the template fixture');
  assert.equal(spec.runtime?.runner ?? spec.runtime?.executor, 'claude-code');
  assert.equal(typeof spec.model?.model, 'string');
  assert.ok(spec.model.model.length > 0);
  // #79: the spec's runtime makes a drawing node a real step even without --runtime
  const e = resolveExecutor({ nodes: [{ id: 'draw', uses: 'block:image-draw@1' }] }, REPO, 'draw');
  assert.equal(e.executor, 'claude-code');
  assert.equal(e.from, 'agent.runtime');
});

const j = (p) => fs.readFileSync(p, 'utf8');

test('#83 the drawing block says the node needs full permissions — and does not grant them itself', () => {
  const file = j(path.join(REPO, 'blocks', 'image-draw', 'v1.yaml'));
  assert.match(file, /full_permissions:\s*true/, 'the block text names the requirement');
  const block = parseYaml(file);
  assert.equal(block.runtime, undefined, 'the block does not open full permissions for a person');
  // the contract still asks for one self-contained page (#81)
  const schema = JSON.parse(fs.readFileSync(path.join(REPO, 'blocks', 'image-draw', 'schema.json'), 'utf8'));
  assert.ok(schema['x-contract'].some((l) => /self-contained html/i.test(l)));
});
