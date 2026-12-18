// Node lifecycle §1+§2 (#流水线:#20): the fake runner has a wall clock and the
// three exits that can happen today (ok / timeout / crash) leave three
// different event sequences.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;

function workspace(runnerBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-lifecycle-'));
  const REPO = new URL('..', import.meta.url).pathname;
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'fixtures', 'fake-runner.js'), runnerBody);
  // #123: fake-runner tests: the agents say runner: fake (provider: fake alone no longer fakes)
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  return root;
}

function run(root, { fake = '1', runId = 'r1', timeout = '1', extra = [] } = {}) {
  const args = [FORGE, 'run', '--run', runId, '--flow', 'flows/main.yaml', '--stage-timeout', timeout, ...extra];
  return spawnSync(process.execPath, args, { cwd: root, env: { ...process.env, FORGE_FAKE: fake, FORGE_ROOT: root }, encoding: 'utf8' });
}

const eventsOf = (root, runId = 'r1') => readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events;
const HANG_RUNNER = String.raw`
import { spawn } from 'node:child_process';
import fs from 'node:fs';
// A node that starts a child and then hangs: the deadline must take the group.
const mode = process.env.FORGE_FAKE;
if (mode === 'hang-child') {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
  fs.writeFileSync('forge-pids', process.pid + '\n' + c.pid + '\n');
}
if (mode === 'hang' || mode === 'hang-child') { setInterval(() => {}, 1000); }
else process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\n');
`;

test('§1 a hanging node is cut by --stage-timeout: stage.end(failed, E_RUNTIME_TIMEOUT) then run.end(failed), nothing after', () => {
  const root = workspace(HANG_RUNNER);
  const t0 = Date.now();
  const res = run(root, { fake: 'hang', timeout: '1' });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 1, res.stderr + res.stdout);
  assert.ok(elapsed < 8000, `run must not wait on the node (took ${elapsed} ms)`);
  const evs = eventsOf(root);
  const start = evs.find((e) => e.type === 'stage.start');
  const end = evs.find((e) => e.type === 'stage.end');
  const runEnd = evs.at(-1);
  assert.equal(start.stage, 'design');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_RUNTIME_TIMEOUT');
  for (const k of ['code', 'severity', 'locatable', 'path', 'ids', 'fix']) assert.ok(k in end.payload.error, k);
  assert.deepEqual(end.payload.error.fix, { action: 'retry-stage or raise --stage-timeout', stage: 'design', timeout_s: 1 });
  assert.equal(Date.parse(end.ts) - Date.parse(start.ts) >= 900, true, 'the stage lasted about the limit');
  assert.equal(runEnd.type, 'run.end');
  assert.equal(runEnd.payload.status, 'failed');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
  // "stage.end 之后不允许再出现该 run 的任何事件" except the orchestrator's own run.end.
  assert.deepEqual(evs.map((e) => e.type), ['run.start', 'stage.start', 'stage.end', 'run.end']);
  const size = fs.statSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).size;
  return new Promise((resolve) => setTimeout(() => {
    assert.equal(fs.statSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).size, size, 'event stream does not grow after run.end');
    resolve();
  }, 1500));
});

test('§1/§4 the whole group goes: a child the node spawned is not left behind', () => {
  const root = workspace(HANG_RUNNER);
  const res = run(root, { fake: 'hang-child', timeout: '1' });
  assert.equal(res.status, 1, res.stderr);
  const end = eventsOf(root).find((e) => e.type === 'stage.end');
  assert.equal(end.payload.error.code, 'E_RUNTIME_TIMEOUT');
  // The runner wrote its pid and the child's pid before hanging.
  // Node lifecycle §5: the node runs in its own directory, not the run directory.
  const pids = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'design@1', 'forge-pids'), 'utf8').trim().split('\n').map(Number).filter(Boolean);
  assert.ok(pids.length >= 2, 'runner and child recorded');
  return new Promise((resolve) => setTimeout(() => {
    const alive = pids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    assert.deepEqual(alive, [], 'no process of the group survived');
    resolve();
  }, 300));
});

test('§2 a node that exits 2 is a crash: run.end{crashed, E_STAGE_CRASHED}, no stage.end, rc=2', () => {
  const root = workspace("process.stderr.write('fake-runner: simulated crash\\n'); process.exit(2);");
  const res = run(root);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /simulated crash/);
  const evs = eventsOf(root);
  assert.ok(!evs.some((e) => e.type === 'stage.end'), 'A5.8: a crash invents no stage.end');
  assert.ok(!evs.some((e) => e.payload?.error), 'A5.8: no error event');
  const runEnd = evs.at(-1);
  assert.equal(runEnd.type, 'run.end');
  assert.deepEqual(runEnd.payload, { status: 'crashed', code: 'E_STAGE_CRASHED', reason: 'fake-runner: simulated crash' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'manifest.json'), 'utf8')).status, 'crashed');
});

test('§2 the three exits are three different sequences (timeout is never "crashed")', () => {
  const rootOk = workspace(HANG_RUNNER);
  assert.equal(run(rootOk).status, 0);
  const okSeq = eventsOf(rootOk).map((e) => `${e.type}:${e.payload.status ?? ''}`);
  const rootT = workspace(HANG_RUNNER);
  run(rootT, { fake: 'hang' });
  const tSeq = eventsOf(rootT).map((e) => `${e.type}:${e.payload.status ?? ''}${e.payload.code ? '#' + e.payload.code : ''}${e.payload.error ? '#' + e.payload.error.code : ''}`);
  const rootC = workspace('process.exit(2);');
  run(rootC);
  const cSeq = eventsOf(rootC).map((e) => `${e.type}:${e.payload.status ?? ''}${e.payload.code ? '#' + e.payload.code : ''}`);
  assert.ok(okSeq.every((s) => !s.includes('crashed') && !s.includes('TIMEOUT')));
  assert.ok(tSeq.includes('stage.end:failed#E_RUNTIME_TIMEOUT'));
  assert.ok(!tSeq.some((s) => s.includes('crashed')), 'timeout is a failed stage, not a crash');
  assert.ok(cSeq.includes('run.end:crashed#E_STAGE_CRASHED'));
  assert.ok(!cSeq.some((s) => s.startsWith('stage.end')));
});

test('§1 --stage-timeout is validated and the default is 120', () => {
  const root = workspace(HANG_RUNNER);
  const bad = run(root, { timeout: '0' });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout + bad.stderr, /E_INVALID_ARGS/);
  const bad2 = run(root, { timeout: 'abc' });
  assert.equal(bad2.status, 1);
  assert.match(bad2.stdout + bad2.stderr, /E_INVALID_ARGS/);
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'r1')), 'a refused start leaves no run dir');
  const src = fs.readFileSync(new URL('../src/run.js', import.meta.url), 'utf8');
  assert.match(src, /const DEFAULT_STAGE_TIMEOUT_S = 120;/);
  assert.match(fs.readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8'), /--stage-timeout/);
});
