// #40 wired: a `cache: reuse` node reuses an earlier run's step when its identity
// is identical, says what it reused, hands the outputs downstream, and never reuses
// a failed step or one whose inputs/credentials changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reuse-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'connectors', 'package.json', 'fixtures', 'tools']) {
    if (fs.existsSync(path.join(REPO, d))) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'));
  fs.mkdirSync(path.join(root, 'scripts'));
  // The run count lives INSIDE the project: a node with `cache: reuse` gets no run id
  // in its context (that is what makes two identical runs identical), so it cannot
  // see a counter file outside either — its script text would differ between runs.
  fs.writeFileSync(path.join(root, 'scripts', 'echo.mjs'), `import fs from 'node:fs';
const f = '../../../../../count.txt';
const n = Number(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 0) + 1;
fs.mkdirSync('..', { recursive: true });
fs.writeFileSync(f, String(n));
fs.writeFileSync('n.json', JSON.stringify(n));
`);
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), `id: main
version: 1
entry: once
nodes:
  - id: once
    type: script
    run: node $PROJECT/scripts/echo.mjs
    cache: reuse
    outputs:
      n: { type: number }
  - id: after
    type: script
    run: node $PROJECT/scripts/after.mjs
    with:
      n: "{{once.n}}"
    outputs:
      seen: { type: number }
edges:
  - from: once
    to: after
`);
  fs.writeFileSync(path.join(root, 'scripts', 'after.mjs'), `import fs from 'node:fs';
const i = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
fs.writeFileSync('seen.json', JSON.stringify(i.n));
`);
  return root;
}
const run = (root, id) => spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
const count = (root) => { try { return Number(fs.readFileSync(path.join(root, 'count.txt'), 'utf8')); } catch { return 0; } };

test('#40 the second identical run reuses the step: no second script call, reused names the first, the output flows downstream', () => {
  const root = project();
  const r1 = run(root, 'r1');
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(count(root), 1);
  const r2 = run(root, 'r2');
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.equal(count(root), 1, 'the script ran once in total');
  const evs = events(root, 'r2');
  const once = evs.find((e) => e.type === 'stage.end' && e.stage === 'once');
  assert.deepEqual([once.payload.reused.from_run, once.payload.reused.stage, once.payload.reused.iteration], ['r1', 'once', 1]);
  assert.equal(once.payload.submit.outputs.n, 1);
  const after = evs.find((e) => e.type === 'stage.end' && e.stage === 'after');
  assert.equal(after.payload.status, 'ok');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'r2', 'node', 'after@1', 'seen.json'), 'utf8')), 1, 'the downstream node saw the reused output');
  assert.deepEqual(evs.at(-1).payload, { status: 'ok', reusedSteps: 1 });
});

test('#40 a changed script is a different step: it runs again', () => {
  const root = project();
  assert.equal(run(root, 'r1').status, 0);
  fs.appendFileSync(path.join(root, 'scripts', 'echo.mjs'), '\n// changed\n');
  assert.equal(run(root, 'r2').status, 0);
  assert.equal(count(root), 2, 'the content sha changed, so no reuse');
  const once = events(root, 'r2').find((e) => e.type === 'stage.end' && e.stage === 'once');
  assert.equal(once.payload.reused, undefined);
});

test('#40 a failed earlier step is never reused', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'scripts', 'echo.mjs'), 'process.exit(1);\n');
  assert.equal(run(root, 'r1').status, 1);
  fs.writeFileSync(path.join(root, 'scripts', 'echo.mjs'), 'process.exit(1);\n');
  assert.equal(run(root, 'r2').status, 1, 'still fails, nothing to reuse');
  assert.ok(!events(root, 'r2').some((e) => e.payload?.reused));
});

test('#40 without `cache: reuse` nothing is reused and no fingerprint is written', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8').replace('    cache: reuse\n', ''));
  assert.equal(run(root, 'r1').status, 0);
  assert.equal(run(root, 'r2').status, 0);
  assert.equal(count(root), 2);
  assert.ok(!events(root, 'r1').some((e) => e.type === 'stage.end' && e.payload?.fingerprint), 'no fingerprint is recorded on a node that did not ask for reuse');
});

test('#40 the records page words: a reused step says so, and the run line counts them', async () => {
  const { reusedBadge, reusedLine } = await import('../ui/records-live.js');
  assert.equal(reusedBadge({ payload: {} }), null);
  const b = reusedBadge({ payload: { reused: { from_run: 'r1', stage: 'once', iteration: 1 } } });
  assert.equal(b.label, '复用');
  assert.equal(b.from, 'r1 once @1');
  assert.equal(reusedLine({ payload: { status: 'ok', reusedSteps: 2 } }), '复用 2 步');
  assert.equal(reusedLine({ payload: { status: 'ok' } }), '');
  // the page script imports both (it ships to the browser)
  const src = fs.readFileSync(new URL('../ui/records.js', import.meta.url), 'utf8');
  assert.match(src, /reusedBadge, reusedLine/);
});
