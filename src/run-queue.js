// #97 (shangxinha: 「同个 flow 就算有并发限制也应该是进入排队，并且在 records 页要至少
// 可以中止排队」): a flow's own limit (the start node's `concurrency`, default 1) no
// longer refuses a canvas run — the run waits its turn.
//
// One file per waiting run in `<root>/.forge/queue/<flow-id>/<run-id>.json`, created
// with O_EXCL so two requests can never take the same turn. The file IS the run's
// identity while it waits: the records list shows it (status `queued`), `DELETE
// /queue/<run_id>` removes it, and the dispatcher starts runs oldest first as the
// flow's limit frees up. A queued run has no directory under `.forge/runs` yet — it
// starts like any other run when its turn comes.
import fs from 'node:fs';
import path from 'node:path';
import { flowLockHolders } from './flow-locks.js';

export const QUEUE_DIR = ['queue'];

export function queueRoot(rootDir) {
  return path.join(rootDir, '.forge', ...QUEUE_DIR);
}

export function queueFlowId(flowId) {
  return String(flowId).replace(/[^A-Za-z0-9._-]/g, '_');
}

export function queueDir(rootDir, flowId) {
  return path.join(queueRoot(rootDir), queueFlowId(flowId));
}

export function flowOfQueueDir(rootDir, dirName) {
  return dirName;
}

// What a queued run remembers until its turn: enough to start it exactly like a
// direct POST /run would have.
export function readQueueEntry(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j.run_id !== 'string' || typeof j.flow_path !== 'string') return null;
    return j;
  } catch {
    return null;
  }
}

// Every waiting run, oldest first within a flow (created_at, run_id as tie-break),
// with its position in that flow's line (1 = next).
export function queueList(rootDir) {
  const root = queueRoot(rootDir);
  let flows;
  try { flows = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const flowDir of flows.sort()) {
    const dir = path.join(root, flowDir);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    const rows = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const entry = readQueueEntry(path.join(dir, name));
      if (entry) rows.push(entry);
    }
    rows.sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || String(a.run_id).localeCompare(String(b.run_id)));
    rows.forEach((row, i) => out.push({ ...row, queue_position: i + 1 }));
  }
  out.sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || String(a.run_id).localeCompare(String(b.run_id)));
  return out;
}

export function readQueueEntryById(rootDir, runId) {
  const root = queueRoot(rootDir);
  let flows;
  try { flows = fs.readdirSync(root); } catch { return null; }
  for (const flowDir of flows) {
    // `runId` comes from a DELETE URL: never let `..` or a separator walk out of the queue.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) continue;
    const file = path.join(root, flowDir, `${runId}.json`);
    if (!fs.existsSync(file)) continue;
    const entry = readQueueEntry(file);
    if (entry) return { ...entry, file, flow_dir: flowDir };
  }
  return null;
}

// Take a place in the line. The same run id cannot wait twice.
export function enqueueRun({ rootDir, flowId, entry }) {
  const dir = queueDir(rootDir, flowId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${entry.run_id}.json`);
  try {
    fs.writeFileSync(file, JSON.stringify({ ...entry, file: undefined }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code === 'EEXIST') return { ok: false, code: 'E_DUPLICATE' };
    throw e;
  }
  return { ok: true, file };
}

// Pull the head of a flow's line, if the flow has room right now and nobody is
// already starting that head. Returns the entry (removed from the line) or null.
// `starting` is the set of run ids this process has taken but not yet locked, so
// two dispatches cannot start the same head at the same moment.
export function takeNextQueued({ rootDir, flowId, limit = 1, starting = new Set(), running = 0, skip = null }) {
  // `running` is the flow's live-holder count (the caller just read it, or 0 for
  // "none yet"); the flow may take another run as long as it is under its limit.
  if (running >= limit) return null;
  const dir = queueDir(rootDir, flowId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const rows = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const entry = readQueueEntry(file);
    if (entry && !(skip && skip.has(entry.run_id))) rows.push({ ...entry, file });
  }
  if (!rows.length) return null;
  rows.sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || String(a.run_id).localeCompare(String(b.run_id)));
  const head = rows[0];
  if (starting.has(head.run_id)) return null;
  starting.add(head.run_id);
  try {
    fs.unlinkSync(head.file);
  } catch {
    starting.delete(head.run_id);
    return null;
  }
  const { file: _f, ...entry } = head;
  return entry;
}

// Drop a waiting run (a person stopped it). Nothing was written for it yet, so
// there is no directory and no lock to clean up.
export function cancelQueued({ rootDir, runId }) {
  const found = readQueueEntryById(rootDir, runId);
  if (!found) return null;
  try { fs.unlinkSync(found.file); } catch { /* another cancel */ }
  const { file: _f, flow_dir: _d, ...entry } = found;
  return entry;
}

// Relabel one queued run's file after its flow id changed (a flow edited while a
// run waits): move it to the new flow's line when the id it was queued under is
// not the one the flow now declares.
export function moveQueued({ rootDir, fromFlowId, toFlowId }) {
  if (queueFlowId(fromFlowId) === queueFlowId(toFlowId)) return 0;
  const from = queueDir(rootDir, fromFlowId);
  const to = queueDir(rootDir, toFlowId);
  let names;
  try { names = fs.readdirSync(from); } catch { return 0; }
  let moved = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(from, name);
    const entry = readQueueEntry(file);
    if (!entry) continue;
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    try {
      fs.renameSync(file, path.join(to, name));
      moved += 1;
    } catch { /* leave it where it is */ }
  }
  return moved;
}

export function queueDirName(flowId) {
  return queueFlowId(flowId);
}
