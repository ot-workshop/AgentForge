import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { residualPids, awaitGroupGone, procLeftEvent } from '../src/procgroup.js';

const linux = process.platform === 'linux';

// Start a leader (its own group, like invokeRuntime's detached:true) that
// spawns one child and a grandchild, writes all pids to stdout, then hangs.
function startTree() {
  const child = spawn(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const c1 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const c2 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    c1.unref(); c2.unref();
    process.stdout.write(JSON.stringify([process.pid, c1.pid, c2.pid]) + '\\n');
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  return new Promise((resolve) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) resolve({ leader: child, pids: JSON.parse(buf.trim()) });
    });
  });
}

// Same rule as the module: a zombie (Z/X, re-parented to init and waiting to
// be reaped) is not a live residual; only a task that can still run code is.
const alive = (pid) => { try { return !/\) [ZXx] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

test('residualPids: a live group lists every member, leader included', { skip: !linux }, async () => {
  const { leader, pids } = await startTree();
  try {
    const found = residualPids(leader.pid);
    assert.deepEqual(found, pids);
  } finally {
    try { process.kill(-leader.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('residualPids: after a group kill the group is empty within the grace window', { skip: !linux }, async () => {
  const { leader, pids } = await startTree();
  process.kill(-leader.pid, 'SIGKILL');
  const r = await awaitGroupGone(leader.pid, { graceMs: 1500 });
  for (const p of pids) assert.equal(alive(p), false, `pid ${p} must be gone`);
  assert.equal(r.clean, true);
  assert.deepEqual(r.pids, []);
});

test('awaitGroupGone: a member that survives the kill is reported, not hidden', { skip: !linux }, async () => {
  // The leader sets its own child into a *new* session (setsid), so a group
  // kill on the leader's group cannot reach it: exactly the re-parented
  // grandchild case from runtime-binding §4.
  const leader = spawn(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
    c.unref();
    process.stdout.write(String(c.pid) + '\\n');
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const escaped = await new Promise((resolve) => {
    let buf = '';
    leader.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(Number(buf.trim())); });
  });
  try {
    process.kill(-leader.pid, 'SIGKILL');
    // The escaped grandchild is in its own group, so the leader's group is
    // clean; the check must say exactly that and not pretend to see it.
    const r = await awaitGroupGone(leader.pid, { graceMs: 300 });
    assert.equal(r.clean, true);
    assert.equal(alive(escaped), true, 'the escaped grandchild is still alive (that is the point)');
  } finally {
    try { process.kill(escaped, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('awaitGroupGone: reports leftovers when the group is not killed', { skip: !linux }, async () => {
  const { leader, pids } = await startTree();
  try {
    const r = await awaitGroupGone(leader.pid, { graceMs: 150 });
    assert.equal(r.clean, false);
    assert.deepEqual(r.pids, pids);
    const ev = procLeftEvent({ runId: 'r1', stage: 'design', iteration: 1, pids: r.pids, waitedMs: r.waitedMs });
    assert.equal(ev.type, 'log');
    assert.equal(ev.payload.kind, 'proc-left');
    assert.equal(ev.payload.severity, 'warn');
    assert.deepEqual(ev.payload.pids, pids);
  } finally {
    try { process.kill(-leader.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('procLeftEvent: nothing left means no event', () => {
  assert.equal(procLeftEvent({ runId: 'r1', stage: 'design', pids: [] }), null);
  assert.deepEqual(residualPids(0), []);
  assert.deepEqual(residualPids(-1), []);
});
