// Residual-process check for node lifecycle §4 (docs/node-lifecycle.md).
//
// A node's exit is "clean" only when, after `stage.end`, the whole process
// group it ran in is gone and nothing appends to the run's event log any
// more. This module only *measures* that; the orchestrator decides what to
// write (`log{warn, kind:"proc-left", pids:[...]}`). It is deliberately
// process-group based: a real runtime is started `detached:true` so its
// children share one pgid, and a group kill that "succeeded" can still leave
// members alive when a grandchild was re-parented before the signal.
//
// Linux only (reads /proc). On other platforms every probe reports "gone".

import fs from 'node:fs';

// State letters from /proc/<pid>/stat field 3 that mean "no longer running
// but not yet reaped". A zombie cannot run code or append to the log, so it
// must not be counted as a live residual.
const DEAD_STATES = new Set(['Z', 'X', 'x']);

function statFields(pid) {
  let raw;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // comm may contain spaces and parentheses; everything after the last ')' is fixed.
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  return raw.slice(close + 2).split(' ');
}

function alive(pid) {
  const f = statFields(pid);
  if (!f) return false;
  return !DEAD_STATES.has(f[0]);
}

// `pgid` is the pid of the group leader (what `process.kill(-pgid)` targets).
// Returns the pids in the group that are still running, leader included.
// `exclude` are pids the caller already knows are gone (the leader itself
// right after `close`, while the kernel may still list it).
export function residualPids(pgid, { exclude = [] } = {}) {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (exclude.includes(pid)) continue;
    const f = statFields(pid);
    if (!f) continue;
    // field 5 (1-based after comm+state) is pgrp; see proc(5).
    if (Number(f[2]) !== pgid) continue;
    if (alive(pid)) out.push(pid);
  }
  return out.sort((a, b) => a - b);
}

// Wait up to `graceMs` for the group to become empty, polling every
// `stepMs`. Returns { clean, pids, waitedMs }.
export async function awaitGroupGone(pgid, { graceMs = 500, stepMs = 25, exclude = [] } = {}) {
  const t0 = Date.now();
  for (;;) {
    const pids = residualPids(pgid, { exclude });
    const waited = Date.now() - t0;
    if (pids.length === 0) return { clean: true, pids: [], waitedMs: waited };
    if (waited >= graceMs) return { clean: false, pids, waitedMs: waited };
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// One `log{warn, kind:"proc-left"}` event body, in the shape §4 names.
// Returns null when nothing is left, so a caller can spread it.
export function procLeftEvent({ runId, stage, iteration, pids, waitedMs }) {
  if (!Array.isArray(pids) || pids.length === 0) return null;
  return {
    run_id: runId,
    stage,
    iteration: iteration ?? 1,
    actor: { kind: 'orchestrator', name: 'forge' },
    type: 'log',
    payload: { severity: 'warn', kind: 'proc-left', pids: [...pids].sort((a, b) => a - b), waited_ms: waitedMs ?? 0 },
  };
}
