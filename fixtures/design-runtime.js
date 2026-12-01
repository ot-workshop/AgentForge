// Real design-stage runtime for M2-B: thin CLI over src/runtime/design.js so
// the orchestrator can start it exactly like fixtures/fake-runner.js.
//   node fixtures/design-runtime.js design      (task JSON in FORGE_TASK_BOOK, else on stdin)
// env: FORGE_RUNTIME_BIN (default `opencode`), FORGE_RUNTIME_STAGE (must be `design`)
import fs from 'node:fs';
import { runDesign } from '../src/runtime/design.js';

async function main() {
  const stage = process.argv[2] ?? process.env.FORGE_RUNTIME_STAGE;
  let task;
  try {
    // src/run.js hands the book in FORGE_TASK_BOOK: opencode reads stdin as its
    // prompt, so stdin cannot carry the book to the runtime below.
    task = JSON.parse(process.env.FORGE_TASK_BOOK || fs.readFileSync(0, 'utf8'));
  } catch {
    process.stderr.write('design-runtime: task book is not JSON\n');
    return 2;
  }
  if (stage !== 'design' || task.stage !== 'design') {
    process.stderr.write('design-runtime: only the design stage runs on a real runtime\n');
    return 3;
  }
  if (task.doc && JSON.stringify(task).length > 64 * 1024) {
    process.stderr.write('design-runtime: task book is larger than 64 KiB\n');
    return 3;
  }
  // Node lifecycle §5: this process runs in the node's own directory (its cwd);
  // §3: an abort kills this whole group, so the runtime can never outlive the
  // stage.
  // runDir is where plan.md lives (the node's own dir); the constructor's
  // `timeoutS` stops a hung runtime itself, because stdout here is a pipe and a
  // killed runtime's last (async) stderr write would never arrive — the orchestrator
  // would then only see "timeout" and no reason. Leave a margin for the group kill.
  const limit = task.timeout_s ?? 120;
  const submit = await runDesign({
    // Precedence: the orchestrator's pin (FORGE_RUNTIME_BIN / --runtime-bin), else
    // the node's executor by name. task.runtime_bin is always FORGE_RUNTIME_BIN here
    // (run.js sets it from the --runtime spec), so it must NOT outrank the others.
    // (The adapter only falls back to the executor's name when neither FORGE_RUNTIME_BIN
    // nor a harness pin is set: a real --runtime run always sets FORGE_RUNTIME_BIN.)
    binary: process.env[`FORGE_RUNTIME_BIN_${String(task.executor ?? 'opencode').toUpperCase().replace(/-/g, '_')}`] || process.env.FORGE_RUNTIME_BIN || task.executor || 'opencode',
    task,
    runDir: process.cwd(),
    timeoutS: Math.max(1, limit - 2),
  });
  process.stdout.write(JSON.stringify(submit) + '\n');
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    // A classified runtime failure (E_RUNTIME_*) goes back as one line carrying the
    // structured error (src/run.js turns it into stage.end(failed, error) with rc=1).
    // E_RUNTIME_NO_ARTIFACT is exit 0 + nothing written: its evidence rides the error.
    // stdout is the only channel that could survive the orchestrator's kill of this
    // group (a pipe write is async). It does not survive reliably (measured
    // 2026-12-01): the orchestrator's own E_RUNTIME_TIMEOUT + its `timedOut` note is
    // the authoritative reason for a slow runtime.
    if (e && e.code && e.severity) process.stdout.write(JSON.stringify({ runtimeError: e }) + '\n');
    else process.stderr.write(`design-runtime: ${e && e.message ? e.message : e}\n`);
    process.exit(e && e.code === 'E_RUNTIME_TIMEOUT' ? 2 : 1);
  },
);
