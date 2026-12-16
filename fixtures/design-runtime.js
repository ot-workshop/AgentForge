// Real design-stage runtime for M2-B: thin CLI over src/runtime/design.js so
// the orchestrator can start it exactly like fixtures/fake-runner.js.
//   node fixtures/design-runtime.js <stage>     (task JSON in FORGE_TASK_BOOK, else on stdin)
// env: FORGE_RUNTIME_BIN (default `opencode`), FORGE_RUNTIME_STAGE (the stage the
// orchestrator started; #37: any one agent node, not only `design`)
import fs from 'node:fs';
import { runDesign } from '../src/runtime/design.js';

async function main() {
  const stage = process.argv[2] ?? process.env.FORGE_RUNTIME_STAGE;
  let task;
  try {
    // src/run.js hands the book in FORGE_TASK_BOOK: opencode reads stdin as its
    // prompt, so stdin cannot carry the book to the runtime below. #72: when the book
    // came that way, stdin still belongs to the caller (src/run.js closes it right
    // after the spawn) — reading it drains the pipe, so nothing is left open.
    if (process.env.FORGE_TASK_BOOK) {
      try { fs.readFileSync(0, 'utf8'); } catch { /* no stdin at all */ }
      task = JSON.parse(process.env.FORGE_TASK_BOOK);
    } else {
      task = JSON.parse(fs.readFileSync(0, 'utf8'));
    }
  } catch {
    process.stderr.write('design-runtime: task book is not JSON\n');
    return 2;
  }
  // #37: this adapter runs whichever ONE agent node the orchestrator started on
  // the real runtime (the template runs `analyze`, a design-stage flow runs
  // `design`); the task's own stage is what it must be.
  if (task.stage !== stage) {
    process.stderr.write(`design-runtime: task book names stage ${task.stage}, not ${stage}\n`);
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
  // #117: no wall-clock default — runDesign's idle watchdog stops a silent runtime;
  // `timeoutS` only carries a hard ceiling when the task names one. #117b: NEVER
  // invent a `task.timeout_s - 1` adapter timer when no timeout_s was named (the
  // 120 s default leaked in here as a 118 s hard kill on a node with no timeout).
  const submit = await runDesign({
    // #72: the program to run — what the caller passed, else the task book's
    // `runtime_bin` (src/run.js names it: a pin's path, or the node's executor resolved
    // on this machine), else runDesign's own resolution. FORGE_RUNTIME_BIN is the
    // node's EXECUTOR NAME in a run, and is NOT passed here as if it were a program.
    binary: undefined,
    task,
    runDir: process.cwd(),
    timeoutS: null,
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
