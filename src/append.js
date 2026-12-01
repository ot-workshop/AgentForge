// `forge append --event-file <jsonl>`: the only write path for an outside
// caller (A5.3). It takes the same exclusive run lock as `forge run` and
// re-seals every appended event onto the existing chain, so a caller cannot
// forge a hash. The event `type` is kept as-is, including unknown types.
import fs from 'node:fs';
import path from 'node:path';
import { EventWriter, readEvents, verifyChain } from './eventlog.js';
import { acquireRunLock } from './lock.js';
import { structuredError } from './errors.js';

export function appendEvents({ rootDir, runId, eventFile }) {
  const runDir = path.join(rootDir, '.forge', 'runs', String(runId));
  if (!fs.existsSync(runDir)) {
    throw {
      errors: [
        structuredError({
          code: 'E_UNKNOWN_REF',
          severity: 'block',
          locatable: false,
          path: `runs/${runId}`,
          ids: [`run:${runId}`],
          fix: { ref: runId, refKind: 'run', available: [] },
        }),
      ],
      exitCode: 1,
    };
  }
  const rawLines = fs
    .readFileSync(path.resolve(eventFile), 'utf8')
    .split('\n')
    .filter((l) => l.trim());
  if (rawLines.length === 0) {
    throw {
      errors: [
        structuredError({
          code: 'E_INVALID_ARGS',
          severity: 'block',
          locatable: false,
          path: String(eventFile),
          ids: [],
          fix: { action: 'event-file must contain at least one JSON line; an empty file is an argument error, not a no-op' },
        }),
      ],
      exitCode: 1,
    };
  }
  const lines = rawLines.map((l, i) => {
      try {
        const o = JSON.parse(l);
        o.__line = i + 1;
        return o;
      } catch {
        return { __bad: i + 1 };
      }
    });
  const lock = acquireRunLock(runDir);
  try {
    const { events } = readEvents(path.join(runDir, 'events.jsonl'));
    const writer = new EventWriter(runDir, events).open();
    try {
      const appended = [];
      for (const raw of lines) {
        if (raw.__bad) {
          throw {
            errors: [
              structuredError({
                code: 'E_SCHEMA_INVALID',
                severity: 'block',
                locatable: false,
                path: `${eventFile}#${raw.__bad}`,
                ids: [],
                fix: { action: 'fix-json', line: raw.__bad },
              }),
            ],
            exitCode: 1,
          };
        }
        const { __line, __bad, hash, prev, seq, v, ...rest } = raw;
        // Node lifecycle §6: a human verdict is written by a human, through
        // `forge accept`. An outside caller may append any type but this one
        // with a non-human actor: an agent's `gate.decision: pass` is refused.
        if (rest.type === 'gate.decision' && rest.actor?.kind !== 'human') {
          throw {
            errors: [
              structuredError({
                code: 'E_GATE_NOT_HUMAN',
                severity: 'block',
                locatable: false,
                path: `${eventFile}#${__line}`,
                ids: [`run:${runId}`],
                fix: { action: 'a gate.decision is recorded by forge accept --by <name>; an agent cannot accept a run' },
              }),
            ],
            exitCode: 1,
          };
        }
        const ev = writer.append({ run_id: String(runId), ...rest });
        appended.push(ev.seq);
      }
      writer.sync();
      return { appended, lastSeq: writer.nextSeq - 1 };
    } finally {
      writer.close();
    }
  } finally {
    lock.release();
  }
}
