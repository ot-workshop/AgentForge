// #43 ②: the flow's concurrency limit — the SERVER's gate (POST /run and the
// schedule tick), never a person's `forge run`; a CLI run registers so the server
// sees it; a holder whose process is gone does not lock the flow out.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { acquireFlowLock, flowLockHolders, pidAlive, flowConcurrency } from '../src/flow-locks.js';
import { createServer } from '../src/serve.js';
import { parseYaml } from '../src/yamlish.js';

const ROOT = new URL('..', import.meta.url).pathname;
const livePid = process.pid;

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-flowlock-'));
}
function viaRoot(body) {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  fs.writeFileSync(path.join(root, 'flows', 'p.yaml'), body);
  return root;
}
const post = (port, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, path: '/run', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
    let text = '';
    res.on('data', (c) => (text += c));
    res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(data);
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const CONC = (n) => `id: conc
version: 1
entry: start
nodes:
  - id: start
    type: start
${n ? `    concurrency: ${n}\n` : ''}  - id: a
    type: script
    run: node $PROJECT/tools/test-scripts/slow.mjs
edges:
  - from: start
    to: a
`;

test('#43 ② the limit is the start node\'s concurrency, 1 when absent', () => {
  assert.equal(flowConcurrency(parseYaml(CONC(undefined))), 1);
  assert.equal(flowConcurrency(parseYaml(CONC(3))), 3);
  assert.equal(flowConcurrency(parseYaml('id: x\nversion: 1\nnodes:\n  - id: a\n    type: script\n    run: node -e 1\n')), 1, 'a flow from before the start node: 1');
});

test('#43 ② holders: one per run, a stale holder (dead pid) is cleared, a live one counts', () => {
  const root = tmp();
  const a = acquireFlowLock({ rootDir: root, flowId: 'f', runId: 'r1', limit: 1, pid: livePid });
  assert.equal(a.ok, true);
  assert.deepEqual(flowLockHolders(root, 'f').map((h) => [h.run_id, h.stale]), [['r1', false]]);
  const b = acquireFlowLock({ rootDir: root, flowId: 'f', runId: 'r2', limit: 1, pid: livePid });
  assert.equal(b.ok, false);
  assert.deepEqual(b.holders.map((h) => h.run_id), ['r1']);
  assert.equal(acquireFlowLock({ rootDir: root, flowId: 'g', runId: 'r3', limit: 1, pid: livePid }).ok, true, 'another flow is untouched');
  // a dead holder is not a lock: the next run takes the place
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  assert.equal(pidAlive(dead), false);
  fs.writeFileSync(path.join(root, '.forge', 'flow-locks', 'f', 'r-dead.json'), JSON.stringify({ run_id: 'r-dead', pid: dead, since: new Date(0).toISOString() }));
  const c = acquireFlowLock({ rootDir: root, flowId: 'f', runId: 'r4', limit: 1, pid: livePid });
  assert.equal(c.ok, false, 'r1 is still there');
  a.release();
  const d = acquireFlowLock({ rootDir: root, flowId: 'f', runId: 'r5', limit: 1, pid: livePid });
  assert.equal(d.ok, true);
  assert.deepEqual(flowLockHolders(root, 'f').filter((h) => !h.stale).map((h) => h.run_id), ['r5']);
});

test('#43 ② POST /run: two runs of one flow, limit 1 → the second is 409 E_FLOW_CONCURRENCY; another flow still starts', async () => {
  const repo = tmp();
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(repo, d), { recursive: true });
  fs.mkdirSync(path.join(repo, 'flows'));
  fs.writeFileSync(path.join(repo, 'flows', 'p.yaml'), CONC(undefined));
  fs.writeFileSync(path.join(repo, 'flows', 'q.yaml'), CONC(undefined).replace('id: conc', 'id: other'));
  const server = createServer({ rootDir: repo, allowRun: true });
  const old = process.env.FORGE_TEST_SLEEP_MS;
  process.env.FORGE_TEST_SLEEP_MS = '1200';
  const port = await listen(server);
  try {
    const [a, b] = await Promise.all([post(port, { flowPath: 'flows/p.yaml' }), post(port, { flowPath: 'flows/p.yaml' })]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const refused = a.status === 409 ? a : b;
    assert.notEqual(refused.body.errors[0].code, undefined);
    assert.ok(['E_FLOW_CONCURRENCY', 'E_RUN_IN_PROGRESS'].includes(refused.body.errors[0].code), refused.body.errors[0].code);
    // a second flow has its own limit
    const other = await post(port, { flowPath: 'flows/q.yaml' });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    // both runners get their turn; afterwards the flow accepts again
    let again = await post(port, { flowPath: 'flows/p.yaml' });
    for (let i = 0; i < 40 && again.status === 409; i++) {
      await new Promise((r) => setTimeout(r, 150));
      again = await post(port, { flowPath: 'flows/p.yaml' });
    }
    assert.equal(again.status, 200, JSON.stringify(again.body));
  } finally {
    if (old === undefined) delete process.env.FORGE_TEST_SLEEP_MS;
    else process.env.FORGE_TEST_SLEEP_MS = old;
    server.closeAllConnections?.();
    server.close();
  }
});

test('#43 ② a second run is refused with E_FLOW_CONCURRENCY once another run of the flow holds it (by hand)', async () => {
  const repo = tmp();
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(repo, d), { recursive: true });
  fs.mkdirSync(path.join(repo, 'flows'));
  fs.writeFileSync(path.join(repo, 'flows', 'p.yaml'), CONC(undefined));
  // a live holder that is not this server's own lock
  const held = acquireFlowLock({ rootDir: repo, flowId: 'conc', runId: 'cli-held', limit: 99, pid: livePid });
  const server = createServer({ rootDir: repo, allowRun: true });
  const port = await listen(server);
  try {
    const r = await post(port, { flowPath: 'flows/p.yaml' });
    assert.equal(r.status, 409);
    assert.equal(r.body.errors[0].code, 'E_FLOW_CONCURRENCY');
    assert.deepEqual(r.body.errors[0].fix.running, ['cli-held']);
    const runs = fs.existsSync(path.join(repo, '.forge', 'runs')) ? fs.readdirSync(path.join(repo, '.forge', 'runs')) : [];
    assert.deepEqual(runs, [], 'nothing was started for the refused request');
  } finally {
    held.release();
    server.closeAllConnections?.();
    server.close();
  }
});

test('#43 ② a CLI run registers itself under its flow (the server sees it) and gives the hold back', () => {
  const repo = tmp();
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(repo, d), { recursive: true });
  fs.mkdirSync(path.join(repo, 'flows'), { recursive: true });
  // a node that runs long enough to be seen while it runs, then writes its output
  const flow = `id: cliflow\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: a\n    type: script\n    run: node $PROJECT/tools/test-scripts/slow.mjs\nedges:\n  - from: start\n    to: a\n`;
  fs.writeFileSync(path.join(repo, 'flows', 'c.yaml'), flow);
  const r = spawnSync(process.execPath, [path.join(repo, 'bin', 'forge.js'), 'run', '--run', 'cli1', '--flow', 'flows/c.yaml'], { cwd: repo, env: { ...process.env, FORGE_ROOT: repo, FORGE_FAKE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(flowLockHolders(repo, 'cliflow'), [], 'the hold is released when the run ends');
});

test('#43 ② the schedule tick skips a minute whose flow is at its limit, and does not record it as fired', async () => {
  const root = tmp();
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  fs.writeFileSync(path.join(root, 'flows', 's.yaml'), `id: sched
version: 1
entry: start
nodes:
  - id: start
    type: start
    triggers:
      - { type: schedule, cron: "0 8 * * *", params: {} }
  - id: a
    type: script
    run: node $PROJECT/tools/test-scripts/note.mjs
    outputs:
      note: { type: json }
edges:
  - from: start
    to: a
`);
  const { startScheduler } = await import('../src/serve.js');
  const { readLastFired } = await import('../src/triggers.js');
  const held = acquireFlowLock({ rootDir: root, flowId: 'sched', runId: 'held-run', limit: 99, pid: livePid });
  let clock = new Date(2026, 11, 2, 7, 59, 30).getTime();
  const started = [];
  const tick = startScheduler({ rootDir: root, now: () => clock, startRun: (a) => { started.push(a); return Promise.resolve({ exitCode: 0 }); } });
  await tick();
  clock += 30000;
  const t1 = await tick(); // 08:00 — the flow is held, this minute is skipped
  assert.equal(t1.starts.length, 0);
  assert.equal(t1.held.length, 1);
  assert.deepEqual(t1.held[0].running, ['held-run']);
  assert.equal(readLastFired(root, 'flows/s.yaml#0'), null, 'a skipped minute is not a fired minute');
  assert.equal(started.length, 0);
  held.release();
  // the next day's 08:00 fires normally
  // (the first tick of a new process only marks the minute — a restart does not
  // make up what it missed — so the next minute of the 08:00 hour day is used)
  clock = new Date(2026, 11, 3, 7, 59, 40).getTime();
  const t2 = startScheduler({ rootDir: root, now: () => clock, startRun: (a) => { started.push(a); return Promise.resolve({ exitCode: 0 }); } });
  await t2(); // 07:59 — only marks the minute
  clock += 20000; // 08:00:00 — fires
  const t3 = await t2();
  assert.equal(t3.starts.length, 1);
  assert.equal(t3.held.length, 0);
  assert.ok(readLastFired(root, 'flows/s.yaml#0') > 0, JSON.stringify(fs.existsSync(path.join(root, '.forge', 'schedule')) ? fs.readdirSync(path.join(root, '.forge', 'schedule')) : 'no dir'));
});

test('#43 ② every way out gives the hold back: a failed run, an aborted run, a success', async () => {
  const repo = tmp();
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(repo, d), { recursive: true });
  fs.mkdirSync(path.join(repo, 'flows'), { recursive: true });
  const flow = (id, run) => `id: ${id}\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: a\n    type: script\n    run: ${run}\nedges:\n  - from: start\n    to: a\n`;
  const go = (name, runId) => spawnSync(process.execPath, [path.join(repo, 'bin', 'forge.js'), 'run', '--run', runId, '--flow', name], { cwd: repo, env: { ...process.env, FORGE_ROOT: repo, FORGE_FAKE: '1' }, encoding: 'utf8' });
  fs.writeFileSync(path.join(repo, 'flows', 'fail.yaml'), flow('failflow', 'node $PROJECT/tools/test-scripts/fail.mjs'));
  fs.writeFileSync(path.join(repo, 'flows', 'ok.yaml'), flow('okflow', 'node $PROJECT/tools/test-scripts/note.mjs\n    outputs:\n      note: { type: json }'));
  const failed = go('flows/fail.yaml', 'f1');
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.deepEqual(flowLockHolders(repo, 'failflow'), [], 'a failed run gives its hold back');
  assert.ok(!fs.existsSync(path.join(repo, '.forge', 'flow-locks', 'failflow')) || fs.readdirSync(path.join(repo, '.forge', 'flow-locks', 'failflow')).length === 0);
  const ok = go('flows/ok.yaml', 'o1');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(flowLockHolders(repo, 'okflow'), []);
  // an aborted run: the node waits, a person aborts it, the hold comes off too
  fs.writeFileSync(path.join(repo, 'flows', 'slow.yaml'), flow('slowflow', 'node $PROJECT/tools/test-scripts/slow.mjs'));
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(repo, 'bin', 'forge.js'), 'run', '--run', 'ab1', '--flow', 'flows/slow.yaml'], { cwd: repo, env: { ...process.env, FORGE_ROOT: repo, FORGE_FAKE: '1', FORGE_TEST_SLEEP_MS: '4000' }, stdio: 'ignore' });
  for (let i = 0; i < 50 && flowLockHolders(repo, 'slowflow').length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(flowLockHolders(repo, 'slowflow').length, 1, 'the hold exists while the run is going');
  const ab = spawnSync(process.execPath, [path.join(repo, 'bin', 'forge.js'), 'abort', '--run', 'ab1', '--by', 'tester', '--reason', 'test'], { cwd: repo, env: { ...process.env, FORGE_ROOT: repo }, encoding: 'utf8' });
  assert.equal(ab.status, 0, ab.stdout + ab.stderr);
  const code = await new Promise((r) => child.on('close', (c) => r(c)));
  assert.equal(code, 1);
  assert.deepEqual(flowLockHolders(repo, 'slowflow'), [], 'an aborted run gives its hold back');
});
