// #124 (shangxinha: 「怎么不是多个不同模块的子流水线并行？」): a `type: pipeline`
// node may name several child flows in `parallel: [...]` — they run AT THE SAME TIME
// (each its own run), the node ends ok only when every child ended ok, and its
// stage.end names the parallel flows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { validateFlow } from '../src/validate.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-parpipe-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'tools']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools', 'sleep800.mjs'), `import fs from 'node:fs'; await new Promise((r) => setTimeout(r, 800)); fs.writeFileSync('x.json', JSON.stringify({ ok: true }));`);
  for (const n of ['a', 'b']) fs.writeFileSync(path.join(root, 'flows', `child-${n}.yaml`), `id: child-${n}\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: work\n    type: script\n    run: node $PROJECT/tools/sleep800.mjs\n    outputs:\n      x: { type: json }\nedges:\n  - { from: start, to: work }\n`);
  fs.writeFileSync(path.join(root, 'flows', 'parent.yaml'), `id: parent\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: both\n    type: pipeline\n    parallel: [flows/child-a.yaml, flows/child-b.yaml]\nedges:\n  - { from: start, to: both }\n`);
  return root;
}

test('#124 parallel: two child flows run at the same time and the parent node ends ok', () => {
  const root = workspace();
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'pp1', '--flow', 'flows/parent.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'pp1', 'events.jsonl')).events;
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'both');
  assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload));
  assert.deepEqual(end.payload.parallel, ['flows/child-a.yaml', 'flows/child-b.yaml']);
  assert.match(end.payload.submit.summary, /2\/2 ok/);
  // two child runs exist — the parallel child flows each ran as their own run
  const runs = fs.readdirSync(path.join(root, '.forge', 'runs'));
  assert.ok(runs.some((x) => x.startsWith('pp1-both-1')), JSON.stringify(runs));
  // both children slept 800 ms; if they ran one after the other this would be >= 1600 ms
  const t0 = new Date(evs.find((e) => e.type === 'stage.start' && e.stage === 'both').ts).getTime();
  const t1 = new Date(end.ts).getTime();
  assert.ok(t1 - t0 < 1600, `children did not run in parallel (${t1 - t0}ms)`);
});

test('#124 validate: parallel must be a non-empty list of existing flows; pipeline: alone still works', () => {
  const root = workspace();
  const doc = (parallel) => ({ id: 'p', version: 1, entry: 'start', nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'pipeline', ...(parallel === undefined ? { pipeline: 'flows/child-a.yaml' } : { parallel }) }], edges: [{ from: 'start', to: 'w' }] });
  assert.deepEqual(validateFlow(doc(undefined), { file: 'flows/p.yaml', projectDir: root, p0: false }), []);
  assert.deepEqual(validateFlow(doc(['flows/child-a.yaml', 'flows/child-b.yaml']), { file: 'flows/p.yaml', projectDir: root, p0: false }), []);
  assert.ok(validateFlow(doc([]), { file: 'flows/p.yaml', projectDir: root, p0: false }).some((e) => /parallel/.test(JSON.stringify(e))));
  assert.ok(validateFlow(doc(['flows/nope.yaml']), { file: 'flows/p.yaml', projectDir: root, p0: false }).some((e) => e.code === 'E_SUBPIPELINE_NOT_FOUND'));
});
