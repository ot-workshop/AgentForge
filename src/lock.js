// Exclusive writer guard for a run directory (A5.12).
// Node has no flock(2) binding; the portable equivalent that still fails
// loudly when another writer exists is a directory lock created with mkdir,
// which is atomic on POSIX and on Windows.
//
// A live holder (its pid in `owner.json` is still a process on this machine) is
// refused as before. A holder whose process is gone (a killed CLI, a crashed
// orchestrator, a dead parallel child) is a STALE lock: it is cleared once, and
// the newcomer takes the lock. Without this a run whose orchestrator died stayed
// locked forever (`E_RUN_IN_PROGRESS` / `E_EVENTS_LOCKED` on every retry, and a
// parallel parent left its children "running" with no writer). `owner.json`
// written before this change without a pid counts as live (conservative).
import fs from 'node:fs';
import path from 'node:path';
import { structuredError } from './errors.js';

export const LOCK_NAME = '.events.lock';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown owner: keep the lock
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function lockOwnerAlive(lockPath) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
    return pidAlive(o?.pid);
  } catch { return true; }
}

export function acquireRunLock(runDir) {
  const lockPath = path.join(runDir, LOCK_NAME);
  try {
    fs.mkdirSync(lockPath);
  } catch (e) {
    if (e.code === 'EEXIST' && !lockOwnerAlive(lockPath)) {
      // stale: the holder's process is gone. Clear it and try once more (another
      // newcomer may win the mkdir; then this one reports the lock as live).
      try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { /* raced */ }
      let taken = false;
      try { fs.mkdirSync(lockPath); taken = true; } catch (e2) { if (e2.code !== 'EEXIST') throw e2; e = e2; }
      if (taken) {
        fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, since: new Date().toISOString(), staleCleared: true }) + '\n');
        return { release() { try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { /* best effort */ } } };
      }
    }
    if (e.code === 'EEXIST') {
      throw Object.assign(new Error('run is locked by another writer'), {
        errors: [
          structuredError({
            code: 'E_EVENTS_LOCKED',
            severity: 'block',
            locatable: false,
            path: `runs/${path.basename(runDir)}/${LOCK_NAME}`,
            ids: [`run:${path.basename(runDir)}`],
            fix: { action: 'wait-for-writer-then-retry' },
          }),
        ],
        exitCode: 1,
      });
    }
    throw e;
  }
  fs.writeFileSync(
    path.join(lockPath, 'owner.json'),
    JSON.stringify({ pid: process.pid, since: new Date().toISOString() }) + '\n',
  );
  return {
    release() {
      try {
        fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {
        /* best effort: the directory disappears with the process anyway */
      }
    },
  };
}
