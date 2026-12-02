// How many runs of one flow the server starts at once (#流水线:#43 ②, 员工一号
// 8eb0da43): the start node's `concurrency` (1..32, default 1). The gate is the
// SERVER's — `POST /run` and the schedule tick — never a person's `forge run`: a CLI
// run is an explicit act and a limit the person set for the server does not block it.
// But a CLI run registers itself too, so the server sees it and holds back its own.
//
// One file per flow in `.forge/flow-locks/<flow-id>/<run-id>.json` (written with
// O_EXCL; the directory exists only while someone holds it). A holder whose process
// is gone (a killed CLI, a crashed server) is a stale hold: it is reported by
// `flowLockHolders` and replaced by the next run (the run's own events lock is the
// authority on "is that run still alive" — this file is a hint, the server then
// checks the run's lock before counting it).
import fs from 'node:fs';
import path from 'node:path';
import { flowConfigOf } from './flow-start.js';

export const FLOW_LOCK_DIR = ['flow-locks'];

export function flowLockRoot(rootDir) {
  return path.join(rootDir, '.forge', ...FLOW_LOCK_DIR);
}
export function flowLockDir(rootDir, flowId) {
  return path.join(flowLockRoot(rootDir), String(flowId).replace(/[^A-Za-z0-9._-]/g, '_'));
}

// Is this pid alive? `/proc` on Linux; signal 0 elsewhere.
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    try {
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3);
      return state !== 'Z' && state !== 'X';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The holders of a flow's lock right now: [{run_id, pid, since, flow, stale}].
export function flowLockHolders(rootDir, flowId) {
  const dir = flowLockDir(rootDir, flowId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    let h;
    try { h = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!h || typeof h.run_id !== 'string') continue;
    out.push({ run_id: h.run_id, pid: h.pid ?? null, since: h.since ?? null, flow: h.flow ?? null, stale: !pidAlive(h.pid) });
  }
  return out;
}

// Take a hold for one run of `flow`. Returns {ok: true, release} or
// {ok: false, holders} when `limit` (or more) live holders already exist. A stale
// holder (a dead process) is cleared first — a killed run must not lock its flow out.
export function acquireFlowLock({ rootDir, flowId, runId, limit = 1, pid = process.pid }) {
  const dir = flowLockDir(rootDir, flowId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const holders = flowLockHolders(rootDir, flowId).filter((h) => h.run_id !== runId);
    for (const h of holders) {
      if (h.stale) {
        try { fs.unlinkSync(path.join(dir, `${h.run_id}.json`)); } catch { /* another clear */ }
      }
    }
    const live = holders.filter((h) => !h.stale);
    if (live.length >= limit) return { ok: false, holders: live };
    const file = path.join(dir, `${runId}.json`);
    try {
      fs.writeFileSync(file, JSON.stringify({ run_id: runId, pid, since: new Date().toISOString(), flow: flowId }) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code === 'EEXIST') continue; // someone took this run's name meanwhile
      throw e;
    }
    return {
      ok: true,
      release() { try { fs.unlinkSync(file); } catch { /* already gone */ } },
    };
  }
  return { ok: false, holders: flowLockHolders(rootDir, flowId) };
}

// The limit a flow declares: the start node's `concurrency`.
export function flowConcurrency(doc) {
  return flowConfigOf(doc).concurrency;
}
