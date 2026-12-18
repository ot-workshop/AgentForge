// Node lifecycle §4 (#流水线:#21): a node that returns but leaves live processes
// in its group did not exit cleanly. The orchestrator records
// log{warn, kind:"proc-left", pids} after stage.end; rc and the stage result
// stand. proc-left is evidence of "not achieved", never a pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';
import { residualPids } from '../src/procgroup.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

function workspace(runnerBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-procleft-'));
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
const run = (root, runId = 'r1') => spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_FAKE: '1', FORGE_ROOT: root }, encoding: 'utf8' });
const eventsOf = (root, runId = 'r1') => readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events;
const alive = (pid) => { try { return !/\) [ZXx] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

// The exact counterexample from docs/node-lifecycle.md §4: a child that
// appends to events.jsonl 5 s later, while the node returns ok immediately.
// The child sits in the node's own process group (what a plain spawn does
// under a detached leader), so the group is not empty after close.
const LEAK_RUNNER = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const f = process.env.FORGE_EVENTS;
const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
c.unref();
fs.writeFileSync('late.pid', String(c.pid));
process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\\n');
`;

test('§4 a node that leaves a child behind: stage.end ok, then log{proc-left, pids}, rc unchanged', () => {
  const root = workspace(LEAK_RUNNER);
  try {
    const res = run(root);
    assert.equal(res.status, 0, res.stderr);
    const evs = eventsOf(root);
    assert.equal(evs.at(-1).type, 'run.end');
    assert.equal(evs.at(-1).payload.status, 'ok', 'proc-left is a warn, the run is not failed');
    const warns = evs.filter((e) => e.type === 'log' && e.payload?.kind === 'proc-left');
    assert.equal(warns.length, 3, 'one warn per stage (each leaves a child)');
    for (const w of warns) {
      assert.equal(w.payload.severity, 'warn');
      assert.ok(Array.isArray(w.payload.pids) && w.payload.pids.length >= 1, 'names the live pid');
      assert.equal(typeof w.payload.waited_ms, 'number');
      const idx = evs.indexOf(w);
      assert.equal(evs[idx - 1].type, 'stage.end', 'the warn follows its stage.end');
      assert.equal(evs[idx - 1].stage, w.stage);
    }
    assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
    // the recorded pids were really alive at that moment
    const pid = Number(fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'verify@1', 'late.pid'), 'utf8'));
    assert.ok(warns.at(-1).payload.pids.includes(pid));
  } finally {
    // the test owns the leftovers: kill them so the suite leaves nothing behind
    for (const w of eventsOf(root).filter((e) => e.type === 'log' && e.payload?.kind === 'proc-left')) for (const p of w.payload.pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('§4 a clean node writes no proc-left', () => {
  const root = workspace("process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\\n');");
  const res = run(root);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!eventsOf(root).some((e) => e.type === 'log' && e.payload?.kind === 'proc-left'));
});

test('§4 the deadline kill leaves a transient zombie: residualPids must not count it alive', { skip: process.platform !== 'linux' }, async () => {
  // Leader in its own group that never reaps its child: the child sits in Z
  // after SIGKILL until the leader goes. That is a /proc entry, not a process.
  const leader = spawn(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(c.pid) + '\\n');
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const zombie = await new Promise((resolve) => {
    let buf = '';
    leader.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(Number(buf.trim())); });
  });
  try {
    process.kill(zombie, 'SIGKILL');
    let state = '';
    for (let i = 0; i < 40; i++) {
      try { state = fs.readFileSync(`/proc/${zombie}/stat`, 'utf8').split(') ')[1][0]; } catch { state = '?'; }
      if (state === 'Z') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (state !== 'Z') return; // libuv reaped it on this kernel: nothing to assert
    assert.deepEqual(residualPids(leader.pid), [leader.pid], 'the Z member is not a live residual');
    assert.equal(alive(zombie), false);
  } finally {
    try { process.kill(-leader.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
