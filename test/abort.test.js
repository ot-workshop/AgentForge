// Node lifecycle §3 (#流水线:#21): only a person stops a run. `forge abort`
// writes a request into the run dir; the orchestrator kills the node's group,
// writes stage.end(failed, E_STAGE_ABORTED, stoppedBy) then run.end(aborted),
// and never a stage.start after. SIGINT/SIGTERM is not an abort.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

function workspace(runnerBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-abort-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'fixtures', 'fake-runner.js'), runnerBody);
  // #123: an agent is only the fake runner when it says runner: fake (provider: fake alone
  // is no longer enough) — these tests exercise the fake runner's hang/abort paths.
  for (const f of ['architect', 'coder', 'reviewer']) {
    const p = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(p)) continue;
    let s = fs.readFileSync(p, 'utf8');
    s = /runtime:\s*\n\s+runner:/.test(s) ? s.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : s + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(p, s);
  }
  return root;
}
const forge = (root, args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_FAKE: '1', FORGE_ROOT: root }, encoding: 'utf8' });
const eventsOf = (root, runId = 'r1') => readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events;
const alive = (pid) => { try { return !/\) [ZXx] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

// A node that hangs on the design stage and records its pid and a child's.
const HANG_ON_DESIGN = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const stage = process.argv[2];
const base = { v: 1, artifacts: [{ path: 'out/' + stage, kind: 'tree' }], summary: stage, evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] };
if (stage === 'design') {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  c.unref();
  fs.writeFileSync('pids', process.pid + '\\n' + c.pid + '\\n');
  setInterval(() => {}, 1000);
}
process.stdout.write(JSON.stringify(base) + '\\n');
`;

async function startRun(root, runId = 'r1') {
  const child = spawn(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_FAKE: '1', FORGE_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  // wait until the design stage has started AND the node has written its pids
  // (stage.start is written before the node is spawned, so pids can lag)
  const file = path.join(root, '.forge', 'runs', runId, 'events.jsonl');
  // Node lifecycle §5: the node runs in its own directory, not the run directory.
  const pidsFile = path.join(root, '.forge', 'runs', runId, 'node', 'design@1', 'pids');
  for (let i = 0; i < 200; i++) {
    if (fs.existsSync(pidsFile) && fs.existsSync(file)) {
      const evs = readEvents(file).events;
      if (evs.some((e) => e.type === 'stage.start' && e.stage === 'design')) break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { child, out: () => out };
}

test('§3 abort: the node is killed, stage.end(failed, E_STAGE_ABORTED, stoppedBy) then run.end(aborted), nothing after', { skip: process.platform !== 'linux' }, async () => {
  const root = workspace(HANG_ON_DESIGN);
  const { child, out } = await startRun(root);
  const t0 = Date.now();
  const ab = forge(root, ['abort', '--run', 'r1', '--by', 'shangxinha', '--reason', 'wrong flow']);
  assert.equal(ab.status, 0, ab.stdout + ab.stderr);
  assert.match(ab.stdout, /abort requested: run r1 by shangxinha \(wrong flow\)/);
  const tWait = Date.now();
  const [status, signal] = await new Promise((resolve) => child.on("close", (c, s) => resolve([c, s])));
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 5000, `abort must not wait for the node (took ${elapsed} ms)`);
  assert.equal(status, 1, out());
  const evs = eventsOf(root);
  const types = evs.map((e) => e.type);
  assert.deepEqual(types, ['run.start', 'stage.start', 'stage.end', 'run.end']);
  const end = evs[2];
  assert.equal(end.stage, 'design');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_STAGE_ABORTED');
  assert.deepEqual(end.payload.stoppedBy, { name: 'shangxinha', at: ab.request?.at ?? end.payload.stoppedBy.at });
  assert.equal(end.payload.stoppedBy.name, 'shangxinha');
  assert.equal(end.payload.reason, 'wrong flow');
  // §7: the field is never omitted, even when no submit arrived.
  assert.deepEqual(end.payload.tools, []);
  assert.deepEqual(end.payload.error.fix, { action: 'rerun-from-here', run_id: 'r1', stage: 'design' });
  const runEnd = evs[3];
  assert.deepEqual(runEnd.payload, { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy: end.payload.stoppedBy });
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'manifest.json'), 'utf8')).status, 'aborted');
  // the node and its child are gone
  const pids = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'design@1', 'pids'), 'utf8').trim().split('\n').map(Number);
  for (let i = 0; i < 40 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 25));
  for (const p of pids) assert.equal(alive(p), false, `pid ${p} survived the abort`);
  // and nothing is appended afterwards
  const size = fs.statSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).size;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fs.statSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).size, size);
  // The run is rerunnable from the aborted step (§3: 已完成的步结果原样保留):
  // the rerun starts at design again, under its own stage deadline — and the
  // ABORT file of r1 is r1's, it does not reach r2.
  const rr = forge(root, ['rerun', '--run', 'r1', '--new-run', 'r2', '--stage-timeout', '1']);
  assert.equal(rr.status, 1, rr.stdout + rr.stderr);
  const r2 = eventsOf(root, 'r2');
  assert.equal(r2.find((e) => e.type === 'stage.start')?.stage, 'design', 'rerun resumes at the aborted step');
  assert.ok(r2.some((e) => e.payload?.error?.code === 'E_RUNTIME_TIMEOUT'), 'the rerun ran under its own deadline, not the old abort');
  assert.ok(!r2.some((e) => e.payload?.error?.code === 'E_STAGE_ABORTED'), 'the ABORT file of r1 does not reach r2');
});

test('§3 forge abort refuses without --by, with an unknown run, an ended run, and a run nobody holds', () => {
  const root = workspace("process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\\n');");
  const noBy = forge(root, ['abort', '--run', 'r1']);
  assert.equal(noBy.status, 2);
  assert.match(noBy.stdout + noBy.stderr, /--by <name> required/);
  const unknown = forge(root, ['abort', '--run', 'nope', '--by', 'x']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout + unknown.stderr, /E_UNKNOWN_RUN/);
  const r = forge(root, ['run', '--run', 'r1', '--flow', 'flows/main.yaml']);
  assert.equal(r.status, 0, r.stderr);
  const ended = forge(root, ['abort', '--run', 'r1', '--by', 'x']);
  assert.equal(ended.status, 1);
  assert.match(ended.stdout + ended.stderr, /E_RUN_ENDED/);
  // a stale run dir without a lock: nothing to abort
  fs.rmSync(path.join(root, '.forge', 'runs', 'r1', '.events.lock'), { recursive: true, force: true });
  fs.rmSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl'));
  fs.writeFileSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl'), '');
  const inactive = forge(root, ['abort', '--run', 'r1', '--by', 'x']);
  assert.equal(inactive.status, 1);
  assert.match(inactive.stdout + inactive.stderr, /E_RUN_NOT_ACTIVE/);
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'r1', 'ABORT')), 'a refused abort writes no request');
});

test('§3 SIGTERM is not an abort: no stage.end, no stoppedBy, no ABORT file', { skip: process.platform !== 'linux' }, async () => {
  const root = workspace(HANG_ON_DESIGN);
  const { child } = await startRun(root);
  child.kill('SIGTERM');
  const [status] = await new Promise((resolve) => child.on('close', (c) => resolve([c])));
  assert.ok(status !== 0);
  await new Promise((r) => setTimeout(r, 300));
  const evs = eventsOf(root);
  assert.ok(!evs.some((e) => e.type === 'stage.end'), 'a killed orchestrator writes no stage.end');
  assert.ok(!evs.some((e) => e.type === 'run.end'), 'and no run.end');
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'r1', 'ABORT')));
  const pids = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'design@1', 'pids'), 'utf8').trim().split('\n').map(Number);
  for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
});

test('§1 (rerun) --stage-timeout reaches a rerun\'s nodes: a hung node is cut, not waited on', { skip: process.platform !== 'linux' }, () => {
  // #27 took the flag on `forge rerun` but never forwarded it to runLinear.
  const root = workspace(HANG_ON_DESIGN);
  const r1 = forge(root, ['run', '--run', 'r1', '--flow', 'flows/main.yaml', '--stage-timeout', '1']);
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  const t0 = Date.now();
  const rr = forge(root, ['rerun', '--run', 'r1', '--new-run', 'r2', '--stage-timeout', '1']);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 8000, `rerun must not wait on the node (took ${elapsed} ms)`);
  assert.equal(rr.status, 1, rr.stdout + rr.stderr);
  const end = eventsOf(root, 'r2').find((e) => e.type === 'stage.end');
  assert.equal(end?.payload?.error?.code, 'E_RUNTIME_TIMEOUT');
  assert.equal(end.payload.error.fix.timeout_s, 1, 'the rerun\'s own --stage-timeout, not the default 120');
});
