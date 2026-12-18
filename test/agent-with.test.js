// #37: an agent node's `with:` takes an earlier node's output by value, the same
// way a script's `with:` does — and `{{input.request}}` keeps meaning "this
// stage's own request", never a node reference. No model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { bindAgentWith } from '../src/run.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-with-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'));
  // #123: the fake runner must be named now
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  return root;
}
const write = (f, s) => fs.writeFileSync(f, s);
const run = (root, args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;

test('#37 an agent node with `{{input.request}}` runs (it is the task request, not a reference)', () => {
  const root = project();
  write(path.join(root, 'flows', 'main.yaml'), 'id: main\nversion: 1\nentry: design\nnodes:\n  - id: design\n    uses: block:design@1\n    with: { request: "{{input.request}}" }\n  - id: build\n    uses: block:build@1\n  - id: verify\n    uses: block:verify@1\nedges:\n  - from: design\n    to: build\n  - from: build\n    to: verify\n');
  const r = run(root, ['run', '--run', 'r1', '--flow', 'flows/main.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(events(root, 'r1').filter((e) => e.type === 'stage.start').map((e) => e.stage), ['design', 'build', 'verify']);
});

test('#37 an agent node naming an output nobody produced is refused before the stage starts (E_UNBOUND_INPUT)', () => {
  const root = project();
  write(path.join(root, 'flows', 'main.yaml'), 'id: main\nversion: 1\nentry: design\nnodes:\n  - id: design\n    uses: block:design@1\n    with: { request: "{{nobody.plan}}" }\nedges: []\n');
  const r = run(root, ['run', '--run', 'r3', '--flow', 'flows/main.yaml']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /E_UNBOUND_INPUT/);
  const evs = events(root, 'r3');
  assert.ok(!evs.some((e) => e.type === 'stage.start' && e.stage === 'design'), 'no stage.start for the refused node');
  const end = evs.at(-1);
  assert.equal(end.type, 'run.end');
  assert.equal(end.payload.code, 'E_UNBOUND_INPUT');
});

test('#37 an agent node\'s `with:` binds a whole `{{node.output}}` by value, and a reference in longer text as text', () => {
  const doc = {
    id: 'flow',
    version: 1,
    entry: 'analyze',
    nodes: [
      { id: 'analyze', type: 'script', run: 'node plan.mjs', outputs: { plan: { type: 'json' } } },
      { id: 'design', uses: 'block:design@1', with: { request: 'x {{analyze.plan}}', plan: '{{analyze.plan}}', topic: '{{input.request}}' } },
    ],
    edges: [{ from: 'analyze', to: 'design' }],
  };
  const produced = new Map([['analyze@1', new Map([['plan', { kind: 'feed', host: 'example.com' }]])]]);
  const b = bindAgentWith(doc, 'design', produced);
  assert.equal(b.error, undefined);
  assert.deepEqual(b.with.plan, { kind: 'feed', host: 'example.com' }, 'the whole reference is handed over as the value');
  assert.equal(b.with.request, 'x {"kind":"feed","host":"example.com"}', 'a reference inside longer text is spliced in as text');
  assert.equal(b.with.topic, '{{input.request}}', 'the task request is left to the adapter');
  assert.equal(bindAgentWith(doc, 'design', new Map()).error.code, 'E_UNBOUND_INPUT');
});
