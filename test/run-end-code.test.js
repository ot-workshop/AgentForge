// #45 / 员工一号 d9dc326c: a failed run's `run.end` carries the code its failing step
// gave (a judge's E_JUDGE_FALSE, a script's E_SCRIPT_FAILED), so the records list's
// "错误码" column and the run's detail can name it — the node graph already reads
// the step's own stage.end.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';

const ROOT = new URL('..', import.meta.url).pathname;
const FORGE = path.join(ROOT, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-endcode-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
    for (const f of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
return root;
}
const forge = (root, args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8' });
const ends = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;

const FLOW = (body) => `id: endcode\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n${body}\nedges:\n  - from: start\n    to: a\n`;

test('#45 a judge that fails ends the run with its code, and so does a failing script', () => {
  const root = project();
  // a judge reading the start node's own object can never `includes: ok` — a clean
  // E_JUDGE_FALSE
  fs.writeFileSync(path.join(root, 'flows', 'judge.yaml'), FLOW('  - id: a\n    type: judge\n    test: { from: start, includes: ok }'));
  const j = forge(root, ['run', '--run', 'j1', '--flow', 'flows/judge.yaml']);
  assert.equal(j.status, 1, j.stdout + j.stderr);
  const jEnd = ends(root, 'j1').find((e) => e.type === 'run.end');
  assert.equal(jEnd.payload.status, 'failed');
  assert.equal(jEnd.payload.code, 'E_JUDGE_FALSE');
  assert.equal(jEnd.payload.stage, 'a');
  const jStage = ends(root, 'j1').find((e) => e.type === 'stage.end');
  assert.equal(jStage.payload.error.code, jEnd.payload.code, 'the run.end code is the step\'s own');

  fs.writeFileSync(path.join(root, 'flows', 'script.yaml'), FLOW('  - id: a\n    type: script\n    run: node $PROJECT/tools/test-scripts/fail.mjs'));
  const s = forge(root, ['run', '--run', 's1', '--flow', 'flows/script.yaml']);
  assert.equal(s.status, 1, s.stdout + s.stderr);
  const sEnd = ends(root, 's1').find((e) => e.type === 'run.end');
  assert.equal(sEnd.payload.code, 'E_SCRIPT_FAILED');
  assert.equal(sEnd.payload.stage, 'a');
});

test('#45 a successful run\'s end carries no code (nothing was wrong)', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'ok.yaml'), FLOW('  - id: a\n    type: script\n    run: node $PROJECT/tools/test-scripts/note.mjs\n    outputs:\n      note: { type: json }'));
  const r = forge(root, ['run', '--run', 'ok1', '--flow', 'flows/ok.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const end = ends(root, 'ok1').find((e) => e.type === 'run.end');
  assert.deepEqual(end.payload, { status: 'ok' });
});

test('#45 the records list shows the code it now receives', async () => {
  const { recordList } = await import('../src/serve.js');
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'judge.yaml'), FLOW('  - id: a\n    type: judge\n    test: { from: start, includes: ok }'));
  forge(root, ['run', '--run', 'j2', '--flow', 'flows/judge.yaml']);
  const [row] = recordList(root).runs;
  assert.equal(row.status, 'failed');
  assert.equal(row.code, 'E_JUDGE_FALSE', 'the list row carries the code the column prints');
});
