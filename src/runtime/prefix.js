// Fixed prompt prefix per executor (#流水线:#26, 员工一号 06fde83b).
//
// Each executor has one file whose first part never changes from run to run:
// the system role, the flow's shape rules, and the standing instruction ("write
// only plan.md"). The variable part (run id, node directory, the task) is
// appended after it. Two calls of the same executor therefore start with
// byte-identical stdin, which is what a vendor's prefix cache keys on.
//
// The files under prompts/<executor>.md are plain text with `$VARIABLE` slots;
// only the part before the first slot is fixed (see FIXED_PREFIX below).
import fs from 'node:fs';
import path from 'node:path';
import { structuredOutputContract, schemaPrompt } from './design.js';

export const EXECUTORS = ['opencode', 'claude-code', 'codex'];
// slots are filled from the task; everything from the first slot on is variable
export const PREFIX_SLOTS = ['$STAGE', '$FLOW_NODES', '$TASK', '$NODE_DIR', '$RUN_ID', '$MEMORY', '$OUTPUT_SCHEMA', '$PERMISSIONS'];

// #72 (员工一号's real run): the prompt's fixed prefix and the argv must come from the
// SAME answer to "which program runs". src/run.js used to pick the prefix by the NODE's
// executor and the dialect by the program `--runtime-bin` named (a `claude` binary on an
// opencode node got opencode's prefix with claude's `-p`). This is that answer, shared:
// `design.js`'s programName (a program's own name, null for a script/wrapper) first,
// then the configured executor (a harness's `fake` speaks opencode's dialect).
export function dialectOf({ binary = null, executor = 'opencode' } = {}) {
  const base = String(binary ?? '').split(/[\\/]/).pop() ?? '';
  const program = !base || base === 'node' || /\.(?:js|mjs|cjs|sh|bat|exe)$/i.test(base) ? null : (/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(base) ? base : null);
  if (program === 'claude') return 'claude-code';
  if (program === 'codex') return 'codex';
  return executor === 'fake' ? 'opencode' : executor;
}

export function promptFile(rootDir, executor) {
  return path.join(rootDir, 'prompts', `${executor}.md`);
}

// The fixed part of an executor's prompt: the file's text up to the first slot.
export function fixedPrefix(rootDir, executor) {
  const f = promptFile(rootDir, executor);
  if (!fs.existsSync(f)) return null;
  const text = fs.readFileSync(f, 'utf8');
  const cut = PREFIX_SLOTS.map((s) => text.indexOf(s)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  return cut === undefined ? text : text.slice(0, cut);
}

// Fill a template's slots; an unknown `$NAME` is left as written (a prompt is
// text, not code — nothing here evaluates it).
export function fillTemplate(text, vars) {
  return String(text).replace(/\$(STAGE|FLOW_NODES|TASK|NODE_DIR|RUN_ID|MEMORY|OUTPUT_SCHEMA|PERMISSIONS)\b/g, (m, k) => (vars[k] === undefined ? m : String(vars[k])));
}

// #41: what the project remembers that bears on this node, for the prompt's last
// part (never the fixed prefix). Only the notes recall chose, each masked at write
// time, and each named by id so the agent can say which one it used.
export function memoryBlock(notes = []) {
  if (!Array.isArray(notes) || !notes.length) return '(none)';
  return notes.map((n) => `- ${n.id} (${n.meta?.layer ?? n.layer ?? '?'} ${n.meta?.scope ?? n.scope ?? '?'}): ${String(n.body).replace(/\s+/g, ' ').slice(0, 400)}`).join('\n');
}

// The full prompt for one call: the executor's file (prefix + slots) filled in.
export function buildRuntimePrompt({ rootDir, executor, task }) {
  const f = promptFile(rootDir, executor);
  if (!fs.existsSync(f)) return null;
  // A plain node (`type: start|script|judge|call|pipeline`) has no `uses`; name its
  // type instead of printing "(undefined)" at the model (员工一号 84d9729f).
  const nodes = (task?.doc?.nodes ?? []).map((n) => `- ${n.id} (${n.uses ?? n.type ?? 'node'})`).join('\n') || '(none)';
  return fillTemplate(fs.readFileSync(f, 'utf8'), {
    STAGE: task?.stage ?? 'design',
    FLOW_NODES: nodes,
    TASK: task?.request ?? '',
    // #48: never an absolute path — claude treats a path outside its cwd as outside
    // the session and refuses to write there (员工一号 84d9729f); the cwd is the node
    // dir, so "the current directory" is both true and writable.
    NODE_DIR: 'the current directory',
    RUN_ID: task?.run_id ?? '',
    MEMORY: memoryBlock(task?.memory ?? []),
    // #46: the node's declared output schema, field by field; empty when the block
    // declares none (a prompt template's slot then renders as "(none)")
    OUTPUT_SCHEMA: schemaPrompt(structuredOutputContract(task ?? null)) ?? '(none)',
    // #51: a node with `runtime.full_permissions: true` is NOT confined to its
    // directory; the prompt says so plainly (a variable part, never the prefix).
    // #72 (员工一号): the prefix must not claim permissions the node does not have —
    // the fixed text used to read "runs with full permissions" under "(none)". And when
    // a write is refused, say so: a non-interactive CLI that answers "done" without
    // writing is a lie the record cannot tell from a bug.
    PERMISSIONS: task?.full_permissions === true
      ? 'You are not confined to this directory: this node runs with full permissions and may read and write any file this machine\'s user can reach. Still, this stage\'s products are only plan.md/report.md and the outputs its block declares; do not touch other files unless the task needs them. If a write is refused anyway, say which file and why in your answer — never claim you wrote a file you did not write.'
      : 'This node runs with its own default permissions: it may write plan.md in its working directory and nothing more, and it cannot ask anyone for more during the run. If you cannot write plan.md, say which file was refused and why in your answer — never claim you wrote a file you did not write.',
  });
}
