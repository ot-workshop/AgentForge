// Real agent runtime for the design stage (M2-B, #流水线:#9).
//
// Scope: only `design` runs here; every other stage keeps the fake runner.
// The adapter answers the same contract as fixtures/fake-runner.js: it starts
// in the node's own directory (node lifecycle §5; src/run.js passes its path
// as `node_dir`), reads the task from stdin, writes ONE Submit JSON object to
// stdout and exits 0. It never writes the event stream (A5.8): the
// orchestrator alone appends events.
//
// Input: the task book (JSON) handed over on stdin by src/run.js's design
// branch. Output: {v, status, artifacts, summary, evidence} per
// protocol/v1/submit.json. Evidence must be a command or a path, never a URL.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { structuredError } from '../errors.js';
import { buildRuntimePrompt } from './prefix.js';
import { parseYaml } from '../yamlish.js';
import { validate, missingRequired, problemsText } from './schema.js';

export const DEFAULT_TIMEOUT_S = 120;
// #117 (shangxinha: "时间可以不限制，但是必须监听agent节点确实在活动"): a node
// has no wall-clock deadline by default. It is watched for ACTIVITY instead — the
// runtime's own output, the files it writes (its node dir and the project), and
// the processes in its group — and only a runtime that shows NO activity for this
// many seconds is treated as hung and killed (E_RUNTIME_IDLE). An explicit
// timeout_s still works as a hard ceiling when a node names one.
export const DEFAULT_IDLE_TIMEOUT_S = 300;

// Last-activity probe: the newest mtime under `dir` (bounded walk) and the sum of
// the process groups' CPU time (-1 when unreadable). The watchdog stamps this on
// every tick; if output, files and CPU all stay put for idleS, the runtime is hung.
function newestMtimeMs(dir, budget = 400) {
  let newest = 0;
  const stack = [[dir, 0]];
  let seen = 0;
  while (stack.length && seen < budget) {
    const [d, depth] = stack.pop();
    let names;
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const ent of names) {
      if (++seen > budget) break;
      const p = path.join(d, ent.name);
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (ent.isDirectory() && depth < 2 && ent.name !== 'node_modules' && ent.name !== '.git') stack.push([p, depth + 1]);
      } catch { /* a file that vanished this tick */ }
    }
  }
  return newest;
}

// The FORGE_* variables that name the run's live files, plus the adapter's private
// "I am the group leader" marker. The fake runner reads the former (its
// FORGE_EVENTS is a read-only snapshot); a real runtime must not inherit either.
export const FORGE_ENV_KEYS = ['FORGE_EVENTS', 'FORGE_CHECKS_FILE', 'FORGE_PREV_SEQ', 'FORGE_NODE_DIR', 'FORGE_ROOT', 'FORGE_NODE_LEADER', 'FORGE_INJECTED_VALUES', 'FORGE_TASK_BOOK', 'FORGE_RUNTIME_PINNED'];
export function cleanEnv(env) {
  const out = { ...env };
  for (const k of FORGE_ENV_KEYS) delete out[k];
  return out;
}

// `.forge/runs/<id>/plan.md` is where the artifact has always been named; §5 moved
// the file itself under the node directory, so the path is now the node's own.
export function planPathOf(task, abs) {
  const id = String(task.run_id);
  const stage = String(task.stage);
  const iteration = Number.isInteger(task.iteration) ? task.iteration : 1;
  const base = path.basename(path.dirname(abs)) === path.basename(`${stage}@${iteration}`)
    ? path.posix.join('.forge', 'runs', id, 'node', `${stage}@${iteration}`)
    : path.posix.join('.forge', 'runs', id);
  return path.posix.join(base, 'plan.md');
}
export const MAX_TASK_BYTES = 64 * 1024;
const URL_RE = /\b(?:https?|ftp|wss?):\/\//i;

export function timeoutForSpec(spec) {
  const t = spec?.limits?.timeout_s;
  return Number.isInteger(t) && t > 0 ? t : DEFAULT_TIMEOUT_S;
}

export function buildPrompt(task) {
  const stages = (task.doc?.nodes ?? []).map((n) => `- ${n.id} (${n.uses})`).join('\n') || '(none)';
  // opencode resolves tool commands against the directory it was started in,
  // so the stage dir is named explicitly rather than as "the current directory".
  // §5: that directory is the node's own (`node_dir`), never the live run dir.
  const dir = task.node_dir ?? task.run_dir ?? 'the current directory';
  return [
    `You are the "design" stage of an AgentForge run (run_id ${task.run_id}).`,
    `Task: ${task.request}`,
    `Flow ${task.flow_id} has these stages:`,
    stages,
    '',
    `Do exactly one thing: create the file ${dir}/plan.md with a short design plan for this task`,
    '(Markdown, at most 30 lines). Do not touch any other file.',
    'Then reply with one short sentence confirming what you wrote.',
  ].join('\n');
}

export function buildSubmit({ reply, planPath, planText, runtime, startedAt, extras = {} }) {
  const evidence = [{ check: 'plan-written', cmd: `test -s ${planPath}`, exit: planText.length ? 0 : 1 }];
  return {
    v: 1,
    status: planText.length ? 'ok' : 'failed',
    artifacts: [{ path: planPath, kind: 'file' }],
    summary: (reply || `design plan written to ${planPath}`).slice(0, 2000),
    evidence,
    ...(planText.length ? {} : { next_hint: 'the runtime did not write plan.md' }),
    // #37: a node whose product is structured (a plan, a digest) declares its
    // outputs on a line of its own; the same line may carry `memory_writes`.
    ...(extras.outputs !== undefined ? { outputs: extras.outputs } : {}),
    ...(extras.memory_writes !== undefined ? { memory_writes: extras.memory_writes } : {}),
    // #55: what the program said it used is pass-through numbers — nothing is
    // estimated here, and the whole `runtime` object is what the caller handed in
    runtime: { ...runtime, duration_ms: Date.now() - startedAt },
  };
}

// An agent node whose block declares structured outputs (#37: a plan, a digest) is
// told so in its own turn, field by field (#46): the block's `outputs` become one
// JSON schema — `{"outputs": {/* one property per declared output */}}`, closed with
// `additionalProperties: false` — and a `json` output's own shape is read from the
// block's `schema.json` (beside its `v<n>.yaml`), else the agent spec's optional
// `output_schema`, else it stays an unconstrained object (never a made-up shape).
// The block's `x-contract` strings and the natural-language rule for a
// discriminator (a field that decides which other fields are required, as `plan.kind`
// does) travel with the schema as plain text. Executor dialect, so this lives next to
// the prompt wiring rather than in the flow validator.
// #78: a `text` output is one whole string on the line (not only a `json` value), and
// a `file` output is the path of the file the node wrote (relative to its directory).
const SCHEMA_TYPES = { text: 'string', string: 'string', number: 'number', boolean: 'boolean', json: 'object', file: 'string' };
const TEXT_OUTPUT = { type: 'string', minLength: 1 };
// a relative path: no leading `/`, no `..` segment (a file inside the node's own dir)
const FILE_OUTPUT = { type: 'string', minLength: 1, pattern: '^(?!\\/)(?!.*(^|\\/)\\.\\.(\\/|$))(?!.*//).+$' };

// #78: a model told "write newlines as \n" sometimes hands back `\n` written as the
// two characters `\` and `n` — or `\\n` for one literal backslash-n (it serialised its
// answer twice, or read the instruction too literally). Read that once: each run of
// backslashes keeps its literal half, and an escaped `n`/`t` (or `\r`) of an odd length
// becomes the character. Text with no escapes is returned as is.
const BACKSLASH = String.fromCharCode(92);
const NEWLINE = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
export function unescapeText(value) {
  let out = '';
  for (let i = 0; i < value.length;) {
    if (value[i] !== BACKSLASH) { out += value[i]; i += 1; continue; }
    let j = i;
    while (value[j] === BACKSLASH) j += 1;
    const run = j - i;
    const next = value[j];
    out += BACKSLASH.repeat(Math.floor(run / 2));
    if (run % 2 === 1) {
      if (next === 'n' || next === 'r') { out += NEWLINE; j += 1; }
      else if (next === 't') { out += TAB; j += 1; }
      else out += BACKSLASH;
    }
    i = j;
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function structuredOutputContract(task) {
  const stage = task?.stage;
  const node = (task?.doc?.nodes ?? []).find((n) => n.id === stage);
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(node?.uses ?? ''));
  if (!m) return null;
  const projectDir = task.project_dir ?? process.cwd();
  const blockFile = path.join(projectDir, 'blocks', m[1], `v${m[2]}.yaml`);
  let block;
  try {
    block = parseYaml(fs.readFileSync(blockFile, 'utf8'), blockFile);
  } catch {
    return null;
  }
  const declared = Object.entries(block?.outputs ?? {});
  if (!declared.length) return null;
  // #46: only a declared structured output (typed `json`) is asked for and checked.
  // A `tree` output is the design stage's own artifact (plan.md), never a line; an
  // output a block does not type is not constrained. Nothing structured -> no
  // contract line, exactly as before #46.
  // #78: a declared `text` or `file` output is part of the answer line too — the
  // next node's `{{prompt.prompt}}` must find it, so the line carries it.
  const structured = declared.filter(([, v]) => ['json', 'text', 'string', 'number', 'boolean', 'file'].includes(String(v?.type ?? '')));
  if (!structured.length) return null;
  // the block's own extension file: per-output shapes, the contract text, the rule
  const ext = readJson(path.join(projectDir, 'blocks', m[1], 'schema.json')) ?? {};
  // the agent's optional spec-level shapes, for outputs the block did not extend
  const am = /^([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(block?.agent ?? ''));
  let specSchema = null;
  if (am) {
    try {
      const spec = parseYaml(fs.readFileSync(path.join(projectDir, 'agents', `${am[1]}.yaml`), 'utf8'));
      specSchema = spec?.output_schema && typeof spec.output_schema === 'object' ? spec.output_schema : null;
    } catch { specSchema = null; }
  }
  const properties = {};
  const required = [];
  for (const [name, decl] of structured) {
    const type = SCHEMA_TYPES[String(decl?.type ?? '')] ?? (decl?.type ?? 'object');
    const fromExt = ext?.outputs?.[name];
    const fromSpec = specSchema?.[name];
    if (fromExt && typeof fromExt === 'object') properties[name] = fromExt;
    else if (fromSpec && typeof fromSpec === 'object') properties[name] = fromSpec;
    else if (decl?.type === 'text' || decl?.type === 'string') properties[name] = { ...TEXT_OUTPUT };
    else if (decl?.type === 'file') properties[name] = { ...FILE_OUTPUT };
    else properties[name] = type === 'object' ? { type: 'object' } : { type };
    if (decl?.required !== false) required.push(name);
  }
  const schema = { type: 'object', additionalProperties: false, required, properties };
  const contract = Array.isArray(ext?.['x-contract']) ? ext['x-contract'].map(String) : [];
  const discriminator = ext?.discriminator && typeof ext.discriminator === 'object' ? ext.discriminator : null;
  // A `json` output is a whole value on its own (the plan), not a required schema —
  // only a declared `required: false` says a Submit may leave one out.
  const requiredOut = structured.filter(([, v]) => v?.required !== false).map(([k]) => k);
  return { schema, required: requiredOut, outputs: Object.fromEntries(structured.map(([k, v]) => [k, v?.type ?? 'object'])), contract, discriminator };
}

// The piece of the prompt's variable part: the exact schema (compact JSON) plus the
// natural-language rules, so a reply can be written to fit on the first try.
export function schemaPrompt(contract) {
  if (!contract) return null;
  // #48: the line is part of the ANSWER (the reply this executor prints back),
  // not a file — a runtime that is told to work from stdin and write files used to
  // drop it (digest, 员工一号 3a7bfd89). Say so in both places the model reads.
  const lines = [
    'Your answer is the text you print back — whether the instruction came on stdin or as',
    'an argument. Its LAST line is exactly one JSON object with no prose on that line;',
    'putting it only in a file does not count. Shape of that line:',
    '{"outputs": <an object that fits the schema below>}',
    `outputs schema: ${JSON.stringify(contract.schema)}`,
  ];
  // #78 (a live failure): a model wrote a summary of the prompt (or "see plan.md") where
  // the whole text was wanted, so the next node found nothing. Say what a text / a file
  // output is, in words, next to the schema.
  for (const [name, type] of Object.entries(contract.outputs ?? {})) {
    if (type === 'text' || type === 'string') {
      lines.push(`a text output (${name}) is ONE whole piece of text — the complete text the next step reads,`,
        `with its newlines written as \\n inside the JSON string; not a summary of it, not "see plan.md", not an empty string.`,
        `example: {"outputs":{"${name}":"<the whole text>"}}`);
    } else if (type === 'file') {
      lines.push(`a file output (${name}) is a path RELATIVE to your working directory (the directory you wrote it in),`,
        `never an absolute path and never one with ".." — write the file there first.`,
        `example: {"outputs":{"${name}":"<relative/path/to/the/file>"}}`);
    }
  }
  // #118: how a node leaves a note for later runs (project memory, L2). #35/#40/#41
  // already write `memory_writes` from the Submit; nothing told the model it could.
  lines.push(
    'optional, same JSON line: "memory_writes":[{"layer":"L2","content":"<one sentence: a decision or pitfall worth remembering in later runs>"}] — use only when there is something durable (a design decision, a pitfall, a convention); omit when there is none.',
  );
  if (Array.isArray(contract.required) && contract.required.length) lines.push(`required: ${contract.required.join(', ')} — an empty string does not count as a value`);
  if (contract.discriminator) {
    const d = contract.discriminator;
    lines.push(`rules: the field "${d.field}" decides the others — ${String(d.rule ?? '')}`);
  }
  for (const c of contract.contract) lines.push(`rules: ${c}`);
  return lines.join('\n');
}

// The runtime's structured product (if any): the LAST line of its reply that is one
// JSON object with an `outputs` (or `memory_writes`) map. Free text around it stays
// text; a line that is JSON but the wrong shape is simply not a product line.
export function productLine(reply) {
  const lines = String(reply ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.startsWith('{') || !l.endsWith('}')) continue;
    let doc;
    try { doc = JSON.parse(l); } catch { continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    if (doc.outputs !== undefined && (typeof doc.outputs !== 'object' || doc.outputs === null || Array.isArray(doc.outputs))) continue;
    if (doc.memory_writes !== undefined && !Array.isArray(doc.memory_writes)) continue;
    if (doc.outputs !== undefined || doc.memory_writes !== undefined) return doc;
  }
  return null;
}

// #81: a block's x-contract can ask that the page shows the picture ON ITS OWN ("the
// page is ONE self-contained html file: the picture is inline in it …"). Which output
// is the page is not in the contract (a block may declare others): the "one
// self-contained html file" sentence names it in words.
export function selfContainedOutput(contract) {
  if (!Array.isArray(contract?.contract) || !contract.contract.some((l) => /self-contained html/i.test(l))) return null;
  const typeOf = contract.outputs ?? {};
  const named = Object.keys(typeOf).find((k) => /\bhtml\b/i.test(k));
  if (named) return named;
  return Object.keys(typeOf).find((k) => typeOf[k] === 'file') ?? null;
}

// #81: does this page show the drawing by itself? Inline `<svg>` with something in it,
// or an inline `data:` image; a page that only names another file (an <img src=…>,
// <link>, <script src>, css url()) has an empty frame when opened alone.
export function selfContainedPage(dir, rel) {
  const file = path.resolve(dir, String(rel));
  if (!file.startsWith(path.resolve(dir) + path.sep)) return false;
  let html = '';
  try { html = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const svg = /<svg\b[^>]*>([\s\S]*?)<\/svg>/i.exec(html);
  if (svg && /<(path|circle|ellipse|rect|line|polyline|polygon|text|use|image|g)\b/i.test(svg[1]) && /<\/svg>/i.test(html)) return true;
  return /src\s*=\s*["']data:image\//i.test(html);
}

// #88: the file products a step declared (`file` outputs in its contract) and whether
// the reply handed each one over as a real file in the node's own directory. `ok` means
// "every declared file output is there" — the step's product exists even without a
// plan.md. `why` is the refusal when a declared file output was handed over but is not
// usable (missing, empty, a directory, a symlink out, an absolute path).
export function fileOutputProblem(task, contract, reply) {
  const files = Object.entries(contract?.outputs ?? {}).filter(([, t]) => t === 'file').map(([k]) => k);
  if (!files.length) return { ok: false, hasFile: false };
  const extras = productLine(reply) ?? {};
  const outs = extras.outputs && typeof extras.outputs === 'object' ? extras.outputs : {};
  const want = files.filter((k) => contract.required.includes(k));
  const handed = want.filter((k) => Object.hasOwn(outs, k));
  if (handed.length !== want.length) return { ok: false, hasFile: true, why: `the answer line must carry this node's file outputs (${want.join(', ')}); it carries ${handed.length ? handed.join(', ') : 'none'}` };
  // the node's working directory is the run dir the program ran in (its `plan.md` is
  // written there too); `task.node_dir` is where it is on disk
  const dir = path.resolve(task?.run_dir ?? task?.node_dir ?? process.cwd());
  const good = [];
  for (const k of want) {
    const rel = String(outs[k] ?? '');
    if (!rel || path.isAbsolute(rel)) return { ok: false, hasFile: true, why: `the file output ${k} must be a path relative to the node's directory, not ${JSON.stringify(rel)}` };
    const file = path.resolve(dir, rel);
    if (!file.startsWith(dir + path.sep)) return { ok: false, hasFile: true, why: `the file output ${k} (${rel}) points outside the node's directory` };
    let real;
    try { real = fs.realpathSync(file); } catch { return { ok: false, hasFile: true, why: `the file output ${k} (${rel}) was not written` }; }
    if (!real.startsWith(fs.realpathSync(dir) + path.sep)) return { ok: false, hasFile: true, why: `the file output ${k} (${rel}) resolves outside the node's directory` };
    const st = fs.statSync(real);
    if (!st.isFile()) return { ok: false, hasFile: true, why: `the file output ${k} (${rel}) is not a regular file` };
    if (st.size === 0) return { ok: false, hasFile: true, why: `the file output ${k} (${rel}) is empty` };
    good.push(rel);
  }
  return { ok: true, hasFile: true, files: good };
}

// Validate a Submit that came from a real runtime against the same rules the
// fake runner's output meets. Returns a structured error or null.
export function checkSubmit(submit, { stage, contract = null }) {
  const bad = (fix, where = 'submit') =>
    structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: where, ids: [`stage:${stage}`], fix });
  if (!submit || typeof submit !== 'object') return bad({ action: 'emit a Submit JSON object' });
  if (!['ok', 'failed', 'blocked'].includes(submit.status)) return bad({ action: 'status must be ok | failed | blocked', field: 'status' });
  if (!Array.isArray(submit.artifacts) || submit.artifacts.length > 1) return bad({ action: 'artifacts: at most one tree/file entry', field: 'artifacts' });
  for (const a of submit.artifacts) {
    if (!a || typeof a.path !== 'string' || !a.path || path.isAbsolute(a.path) || a.path.includes('\0') || a.path.split(/[\\/]/).includes('..') || URL_RE.test(a.path))
      return bad({ action: 'artifact path must be a relative path inside the run dir', field: 'artifacts' }, 'submit.artifacts');
  }
  if (typeof submit.summary !== 'string' || !submit.summary || submit.summary.length > 2000) return bad({ action: 'summary: 1..2000 chars', field: 'summary' });
  if (!Array.isArray(submit.evidence)) return bad({ action: 'evidence must be an array', field: 'evidence' });
  for (let i = 0; i < submit.evidence.length; i++) {
    const e = submit.evidence[i];
    if (!e || typeof e.check !== 'string' || typeof e.cmd !== 'string' || !Number.isInteger(e.exit)) return bad({ action: 'evidence entries need check/cmd/exit', field: `evidence[${i}]` }, `submit.evidence[${i}]`);
    if (URL_RE.test(e.cmd) || URL_RE.test(e.check)) return bad({ action: 'evidence must name a command or a file path, not a URL', field: `evidence[${i}].cmd` }, `submit.evidence[${i}]`);
  }
  // #46: a Submit's `outputs` must fit the node's declared schema too — the same
  // check the product line gets, so a hand-assembled Submit cannot skip it.
  // #120: a Submit with NO outputs key is a product-on-disk node that stated no
  // values (its plan.md is the product); only a stated outputs map is checked.
  if (contract && submit.outputs !== undefined) {
    const outputs = submit.outputs ?? {};
    const problems = [...missingRequired(contract, outputs), ...validate(contract.schema, outputs, 'outputs')];
    if (problems.length) return bad({ action: `outputs do not fit this node's schema — ${problemsText(problems)}`, problems, outputs: contract.schema }, 'submit.outputs');
  }
  return null;
}

function tail(s, n = 400) {
  const t = String(s ?? '').trim();
  return t.length > n ? t.slice(-n) : t;
}

// Credential objects (#流水线:#23): every value of this node's refs is masked
// before any text leaves this function, then the generic key-shape masking runs.
const MASK = '[masked]';
function scrub(text, values = []) {
  let s = String(text ?? '');
  for (const v of [...values].filter((x) => typeof x === 'string' && x.length > 0).sort((a, b) => b.length - a.length)) {
    if (s.includes(v)) s = s.split(v).join(MASK);
  }
  // Last line of defence for the common key shapes in a runtime's own chatter.
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, MASK).replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${MASK}`);
  return s;
}

// What went wrong, in one line, for `E_RUNTIME_*` evidence: the last part of
// stderr after masking, never the whole conversation.
export function errorDetail(stderr, stdout, values = []) {
  const err = tail(scrub(stderr, values), 400);
  if (err) return err;
  const out = tail(scrub(stdout, values), 400);
  return out || '(no stderr, no stdout)';
}

// opencode --format json: one JSON event per line. The reply is the
// concatenation of `text` parts; anything that is not a JSON object with a
// `type` is not an event (the caller maps "no events at all" to a failure).
export function parseEvents(stdout) {
  const texts = [];
  let events = 0;
  let bad = 0;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { bad += 1; continue; }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') { bad += 1; continue; }
    events += 1;
    if (ev.type === 'text' && typeof ev.part?.text === 'string') texts.push(ev.part.text);
  }
  return { events, bad, text: texts.join('\n').trim() };
}

function parseReply(stdout) {
  return parseEvents(stdout).text;
}

// Each executor prints its events in its own JSONL dialect; this maps all three
// to the same { events, bad, text } (#流水线:#26).
//   opencode      {type:"text", part:{text}}                    (plus step_* etc.)
//   codex (--json) {type:"item.completed", item:{type:"agent_message", text}}
//   claude (--print --output-format json)
//                 {result:"<final text>", is_error, session_id, ...}
export function parseExecutorEvents(stdout, executor = 'opencode') {
  const text = [];
  let events = 0;
  let bad = 0;
  const lines = String(stdout ?? '').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { bad += 1; continue; }
    if (!ev || typeof ev !== 'object') { bad += 1; continue; }
    if (executor === 'codex') {
      if (typeof ev.type !== 'string') { bad += 1; continue; }
      events += 1;
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') text.push(ev.item.text);
    } else if (executor === 'claude-code') {
      // one JSON document on stdout: the final result; `result` is the reply.
      if (typeof ev.result === 'string') {
        events += 1;
        text.push(ev.result);
      } else if (typeof ev.type === 'string') {
        events += 1;
        if (typeof ev.message?.content === 'string') text.push(ev.message.content);
      } else { bad += 1; }
    } else {
      // #78: a product line (`{"outputs": …}`) is not an executor event — a model that
      // followed the example and printed it literally has no `type` on that line, and
      // counting it as a bad line made the reply look like no answer. productLine reads
      // it from the same stdout; the other opencode events still need their `type`.
      if (ev.type === undefined && (Object.hasOwn(ev, 'outputs') || Object.hasOwn(ev, 'memory_writes'))) continue;
      if (typeof ev.type !== 'string') { bad += 1; continue; }
      events += 1;
      if (ev.type === 'text' && typeof ev.part?.text === 'string') text.push(ev.part.text);
    }
  }
  return { events, bad, text: text.join('\n').trim(), usage: usageOf(lines, executor) };
}

// #55: what each executor says about tokens and cost, as NUMBERS only (a reply is
// never stored): claude's document carries `usage` and `total_cost_usd`; codex's
// `turn.completed` carries `usage`. opencode's event format has neither here. A
// missing piece stays absent — nothing is estimated.
export function usageOf(lines, executor) {
  let doc = null;
  for (const line of lines ?? []) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (executor === 'claude-code' && typeof ev.result === 'string' && ev.usage) doc = ev;
    if (executor === 'codex' && (ev.usage || ev.type === 'turn.completed' || ev.type === 'turn.failed')) doc = ev;
  }
  if (!doc) return null;
  const u = doc.usage ?? {};
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out = {};
  for (const [to, from] of [
    ['input_tokens', u.input_tokens], ['output_tokens', u.output_tokens],
    ['cache_read_tokens', u.cache_read_input_tokens], ['cache_creation_tokens', u.cache_creation_input_tokens],
    ['reasoning_tokens', u.output_tokens_details?.reasoning_tokens],
  ]) if (n(from) !== undefined) out[to] = n(from);
  const cost = n(doc.total_cost_usd);
  if (cost !== undefined) out.total_cost_usd = cost;
  return Object.keys(out).length ? out : null;
}

// The command line is a product decision (员工一号 7d5e5805 的核实意见): the message
// goes as one argv element, no `--auto` (an approval prompt stays a prompt; a
// node that cannot write without it fails and says why), no model pin (the
// machine's opencode config chooses; the prompt itself carries the task).
export function opencodeArgs() {
  return ['run', '--archived', '--format', 'json'];
}

// The environment opencode may see: its own config/auth variables pass (they are
// what the person on this machine configured), shell/tool variables do not.
// FORGE_* names are stripped by cleanEnv (the live run files are not the node's).
const OC_ENV_DROP = new Set(['SHELL', 'BASH_ENV', 'ENV', 'CDPATH', 'TERM', 'PAGER', 'EDITOR', 'VISUAL']);
export function opencodeEnv(env) {
  const out = cleanEnv(env);
  for (const k of OC_ENV_DROP) delete out[k];
  return out;
}

// The argv each executor needs for one non-interactive run reading the prompt
// from stdin. Measured on this machine 2026-12-01:
//   opencode v2.2.7 : `opencode run --archived --format json`
//   codex  0.167.2  : `codex exec --json --skip-git-repo-check --sandbox <mode> --ephemeral -`
//                     (prompt `-` = stdin; `--json` = JSONL events on stdout)
//   claude          : no non-interactive call could be measured here (the native
//                     binary is not installed: `claude --version` errors), so the
//                     adapter uses the documented `claude -p --output-format json`
//                     and says so in the PR; a deployment must re-measure it.
// The program's own name, from the binary the stage actually runs (#48):
// basename only — `/home/raft/.local/bin/claude` → `claude` (a symlink is not
// followed to its target's name). Null when the basename says nothing about the
// program: `node`, a JS harness (`*.js|*.mjs|*.cjs`, e.g. the tests' fake
// executors), or a shell wrapper (`*.sh`, `*.bat`); the caller then falls back to
// the executor's name, as every earlier version reported.
export function programName(binary) {
  const base = String(binary ?? '').split(/[\\/]/).pop() ?? '';
  if (!base || base === 'node' || /\.(?:js|mjs|cjs|sh|bat|exe)$/i.test(base)) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(base) ? base : null;
}

// #72: the dialect (argv, event parsing AND the prompt's fixed prefix) for the program
// that will run — the same answer src/run.js gives when it builds the prompt.
// #78: one answer shared by the prompt's fixed prefix (src/runtime/prefix.js) and the
// argv/event parsing here — the same file that runs must decide both (#72). It keeps
// prefix.js's harness rule too: a `fake` executor speaks opencode's dialect.
export function dialectOf({ binary = null, executor = 'opencode' } = {}) {
  const program = programName(binary);
  if (program === 'claude') return 'claude-code';
  if (program === 'codex') return 'codex';
  return executor === 'fake' ? 'opencode' : executor;
}

export function executorArgs(executor, task = {}) {
  if (executor === 'fake') {
    // Harness only: the binary is --runtime-bin and its dialect is opencode's.
    return [];
  }
  if (executor === 'codex') {
    // Measured 2026-12-01: codex's own sandbox (bwrap namespaces) does not start in
    // this environment, so `workspace-write` leaves the model unable to run a shell
    // and it cannot write plan.md. `danger-full-access` still runs the node inside
    // its own cwd / process group / input wall; it only drops codex's own sandbox.
    // A node can opt into another mode with `node.runtime.sandbox`.
    const mode = task.sandbox ?? 'danger-full-access';
    const base = ['exec', '--json', '--skip-git-repo-check', '--ephemeral'];
    return mode === 'none' ? [...base, '-'] : [...base, '--sandbox', mode, '-'];
  }
  if (executor === 'claude-code') {
    // #93 C (measured on claude 2.1.335, 2026-12-15): without full permissions a
    // claude run is confined by Claude Code's own permission system to the directory
    // it is given: `--permission-mode acceptEdits` lets the model write files in the
    // working directory (the node's own dir) without asking a person, and
    // `--add-dir <nodeDir>` names that directory explicitly. Reads/writes outside it
    // and shell access to system files are refused by the permission system (not a
    // kernel sandbox). A node with `full_permissions: true` gets
    // `--dangerously-skip-permissions` instead (see runDesign below) and never these
    // two: `--permission-mode` + `--dangerously-skip-permissions` conflict.
    const base = ['-p', '--output-format', 'json'];
    if (task.full_permissions === true) return base;
    const nodeDir = task.node_dir ?? task.run_dir ?? null;
    return [...base, '--permission-mode', 'acceptEdits', ...(typeof nodeDir === 'string' && nodeDir ? ['--add-dir', nodeDir] : [])];
  }
  return opencodeArgs();
}

// One executor's environment: the live-run names never reach any of them, and
// each gets only the switches it needs to read its prompt from stdin.
// #111: the claude model name the gateway answers. `free-model[1m]` was the old
// spec value (the `[1m]` suffix is a context-window hint, not a model id); the
// gateway's model list has `free-model` only. Anything else passes through as-is.
export function claudeModelName(model) {
  if (typeof model !== 'string') return model;
  const m = /^free-model\[[^\]]*\]$/.exec(model.trim());
  return m ? 'free-model' : model;
}

export function runtimeEnv(executor, env) {
  if (executor === 'opencode' || executor === 'fake') return { ...opencodeEnv(env), OPENCODE: '' };
  if (executor === 'claude-code') return cleanEnv(env);
  return cleanEnv(env);
}

function readRuntimeVersion(binary, cwd) {
  return new Promise((resolve) => {
    // The probe gets a wall clock too (8 s): a runtime binary that hangs on
    // `--version` must not hang the stage. detached so it can be killed as its own
    // group. The 8 s timer is ref'ed on purpose (NOT unref'd): an unref'd timer left
    // the child's stdio in blocking mode, and the stage timer below could then fire
    // only after the probe's own timeout (measured 2026-12-01).
    const p = spawn(binary, ['--version'], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const t = setTimeout(() => {
      try { process.kill(-p.pid, 'SIGKILL'); } catch { /* already gone */ }
      done('unknown');
    }, 8000);
    p.stdout.on('data', (c) => (out += c));
    p.on('error', () => {
      clearTimeout(t);
      done('unknown');
    });
    p.on('close', () => {
      clearTimeout(t);
      done(out.trim().split('\n')[0] || 'unknown');
    });
  });
}

// A bare program name -> the first file on PATH that names it (executable); the name
// itself when nothing matches (the spawn's own error then names what was looked for).
function resolveOnPath(name, pathValue = process.env.PATH ?? '') {
  const n = String(name ?? '');
  if (!n || n.includes('/')) return n || null;
  for (const dir of String(pathValue).split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, n);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch { /* next */ }
  }
  return n;
}

// #72: does the runtime's own answer say a write was refused? (claude's non-interactive
// mode answers e.g. "the write was blocked because permission … wasn't granted").
function refusalIn(text) {
  return /permission|denied|not granted|not allowed|read-only|cannot write|can't write|unable to write|refused/i.test(String(text ?? ''));
}

// Run one design stage with `opencode run --archived --format json`.
// No credential is read or forwarded by us: opencode uses its own state, and a
// node credential, if the flow names one, arrives in `env` (the orchestrator's
// injection, #流水线:#23) — it is never printed back.
// resolveOnTimeout: the orchestrator owns the process-wide timeout; this hook
// only decides what to do if it fires (kill the whole process group).
export async function runDesign({ binary, task, runDir, timeoutS, resolveOnTimeout }) {
  // #78: the book's `timeout_s` is the limit the step runs on — the agent's own
  // `runtime.timeout_s` (src/run.js wrote the rule's default `120` over it) — and the
  // caller's `timeoutS` (the adapter's, minus its margin) is only the backstop.
  // #117: the explicit wall-clock deadline (`timeout_s`) is optional now — when
  // nothing names one, there is no cap on how long a node may keep working, only
  // the idle watchdog (DEFAULT_IDLE_TIMEOUT_S) that kills a runtime with no activity.
  const hardS = Number.isInteger(task?.timeout_s) && task.timeout_s > 0 ? task.timeout_s : (Number.isInteger(timeoutS) && timeoutS > 0 ? timeoutS : null);
  const idleS = Number.isInteger(task?.idle_timeout_s) && task.idle_timeout_s > 0 ? task.idle_timeout_s : DEFAULT_IDLE_TIMEOUT_S;
  const startedAt = Date.now();
  // The program that runs is resolved here, once, from what names THIS node; the
  // version probe, the argv/dialect and the event parsing all follow it (a codex node
  // once reported "opencode").
  // #72 (员工一号's trace request, and a real fault it found): in a run
  // FORGE_RUNTIME_BIN is the node's EXECUTOR NAME (`claude-code`) — not a program — and
  // #70's order ran it as one ("runtime claude-code could not start: ENOENT", recorded
  // in .forge-runtime-trace.json).
  // #78 (a DRAW node's record said claude while an opencode binary answered): the run's
  // `--runtime-bin` is one pin for ONE node, and the book's `runtime_bin` (src/run.js:
  // this node's own executor file, absolute) is every other node's program. So the
  // order is: a pin (an absolute one), the caller's path, the book's, then a name —
  // resolved on THIS process's PATH (the runtime's env is a cleaned copy, where a bare
  // name finds nothing). A relative `--runtime-bin` (`./fake.js`) is not a path: the
  // program starts in the node's own directory.
  // #90 (员工一号's order): an ABSOLUTE `FORGE_RUNTIME_BIN` is still the final say (a
  // deployment or a person pinned it); then the book's `runtime_bin` when it is an
  // absolute path that exists here (this node's own program — what a real run hands in);
  // then the caller's absolute path; then a bare name (`--runtime-bin claude`, or the
  // env when it is not a path — never the value `1`, which is a switch, not a program);
  // then the node's executor. A name is resolved on THIS process's PATH.
  {
    const fromEnv = process.env.FORGE_RUNTIME_BIN;
    const envPath = fromEnv && fromEnv.includes('/') ? fromEnv : null;
    const envName = fromEnv && !fromEnv.includes('/') && !/^[01]$/.test(fromEnv) ? fromEnv : null;
    const given = typeof binary === 'string' && binary ? binary : null;
    const givenPath = given && path.isAbsolute(given) ? given : null;
    const bookBin = typeof task.runtime_bin === 'string' && task.runtime_bin && path.isAbsolute(task.runtime_bin) ? task.runtime_bin : null;
    const bookHere = bookBin && fs.existsSync(bookBin) ? bookBin : null;
    const name = envPath ?? bookHere ?? givenPath
      ?? (bookBin && fs.existsSync(bookBin) ? bookBin : null)
      ?? (given && !given.includes('/') ? given : null)
      ?? envName ?? task.executor ?? null;
    binary = name && !String(name).includes('/') ? resolveOnPath(String(name)) : name;
  }
  const version = await readRuntimeVersion(binary, runDir);
  // #26: one fixed prefix per executor, then the variable part.
  // prompts/<executor>.md lives in the PROJECT, not in the node's cwd: the
  // orchestrator fills the prompt into the task book (`task.prompt`); fall back to
  // the project it names, then to buildPrompt.
  // The prompt is normally filled by src/run.js (it knows the program that runs, #72);
  // here it is a fallback only, and it follows the same program as the argv below.
  const prompt = task.prompt
    ?? buildRuntimePrompt({ rootDir: task.project_dir ?? process.cwd(), executor: dialectOf({ binary, executor: task.executor ?? 'opencode' }), task })
    ?? buildPrompt(task);
  const fail = (code, fix) => {
    const err = structuredError({ code, severity: 'block', locatable: false, path: 'runtime', ids: ['stage:design'], fix });
    err.exitCode = 3;
    return err;
  };
  return new Promise((resolve, reject) => {
    // The adapter itself is the node's group leader (spawned `detached` by
    // src/run.js). The runtime stays in THAT group's session: `detached: false`
    // (detaching would make it a new session that a group kill of the leader
    // misses, measured 2026-12-01). Not a leader -> keep our old own-group start.
    const executor = task.executor ?? 'opencode';
    // #48: a pinned bare program name (`--runtime-bin claude`, not a path) whose
    // executor is not the node's — e.g. main.yaml's design node, whose executor is
    // the platform default — must still speak THAT program's dialect: claude got
    // opencode's `--archived` and refused it (员工一号 84d9729f). argv and event
    // parsing follow the program that actually runs.
    const dialect = dialectOf({ binary, executor });
    const argv = executorArgs(dialect, task);
    // #51: an explicit `runtime.full_permissions: true` (claude-code only, decided by
    // src/run.js) is claude's own escape of the write gate; nothing else turns it on.
    if (dialect === 'claude-code' && task.full_permissions === true) argv.push('--dangerously-skip-permissions');
    // A model pin, when the node names one (#26): same position for both CLIs that
    // take it as a flag (`-m` before the message/stdin marker).
    //
    // #111 (2026-12-16): a claude-code node whose spec still says `free-model[1m]`
    // (the old #83 value in every copied project — the gateway answers only
    // `free-model`) gets `--model free-model`. Passing the bracket name through
    // made claude answer `unrecognized_model`, which surfaced as E_RUNTIME_NO_ARTIFACT.
    const modelPin = dialect === 'claude-code' ? claudeModelName(task.model) : task.model;
    if (modelPin) {
      const at = dialect === 'codex' ? argv.length - 1 : 0;
      const flag = { codex: '-m', opencode: '-m', 'claude-code': '--model' }[dialect] ?? '-m';
      argv.splice(at, 0, flag, String(modelPin));
    }
    // #70: this node's own provider (stored on this machine for THIS executor) is
    // handed to the program that actually runs — set after the clean env, so a mapped
    // binary (claude/codex) gets it and no other executor does. It is never printed:
    // argv is unchanged and every error path below scrubs the values.
    const providerEnv = task.provider && typeof task.provider === 'object' && !Array.isArray(task.provider) ? Object.fromEntries(Object.entries(task.provider).filter(([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && typeof v === 'string' && v)) : {};
    const runtimeChildEnv = { ...runtimeEnv(executor, process.env), ...providerEnv };
    // #72 (员工一号's request): FORGE_RUNTIME_TRACE=1 records what is actually spawned —
    // argv, the env's names that differ from this process (values masked when their name
    // looks like a key), HOME/config dirs — to <node dir>/.forge-runtime-trace.json.
    // Off by default; never a value of a credential-shaped name.
    if (process.env.FORGE_RUNTIME_TRACE === '1' || process.env.FORGE_RUNTIME_PROMPT_DUMP) {
      // 员工一号's step 1: the prompt as it is about to be written to the runtime's stdin
      try { fs.writeFileSync(process.env.FORGE_RUNTIME_PROMPT_DUMP || path.join(runDir, '.forge-runtime-prompt.txt'), prompt); } catch { /* best effort */ }
    }
    if (process.env.FORGE_RUNTIME_TRACE === '1') {
      const mask = (k, v) => (/(KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/i.test(k) && String(v).length ? '[masked]' : v);
      const missing = Object.keys(process.env).filter((k) => !(k in runtimeChildEnv));
      const names = ['PATH', 'HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
      try {
        fs.writeFileSync(path.join(runDir, '.forge-runtime-trace.json'), JSON.stringify({ binary, argv, cwd: runDir, removed: missing, env: Object.fromEntries(names.map((k) => [k, k in runtimeChildEnv ? mask(k, runtimeChildEnv[k]) : '(unset)'])), providerKeys: task.provider ? Object.keys(task.provider) : [] }, null, 2) + '\n');
      } catch { /* a trace is best effort */ }
    }
    const child = spawn(binary, argv, {
      cwd: runDir,
      // The prompt is on stdin; opencode must not pre-read it as its own message.
      env: runtimeChildEnv,
      detached: process.env.FORGE_NODE_LEADER !== '1',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timedOutNote = null;
    let idleKilled = false;
    const vals = () => [process.env.FORGE_INJECTED_VALUES];
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    // #117: the activity watchdog. A tick every second looks at (a) stdout/stderr
    // bytes, (b) the newest mtime in the node dir and the project dir, (c) the
    // process group's CPU time; any change resets the idle clock. A runtime with no
    // activity for idleS is killed (idleKilled) — a hard timeout_s is an extra
    // ceiling only when one was named.
    let lastActivity = Date.now();
    let lastActivityKey = '';
    // #117: "activity" is the runtime's own output, the files it writes (its node
    // dir and the project) and the runtime process's CPU time — the adapter's own
    // CPU (this process) is excluded: it ticks while waiting, which hid a hung
    // runtime. `/proc/<pid>/stat` utime+stime of the child and its group.
    // #117c: the runtime runs in the adapter's process GROUP (design.js spawns it
    // non-detached under the leader marker), so its processes are NOT a group with
    // pgid == child.pid — they are DONE processes of the whole process tree rooted
    // at the adapter (ppid chain). Counting only pgid == child.pid found just the
    // adapter (which sleeps), so a model thinking for 300 s (no output, no file
    // write) looked "idle" and was killed. Now the CPU of every descendant counts.
    const groupCpuTicks = (rootPid) => {
      let total = 0;
      const kids = new Map();
      const own = new Map();
      const statOf = (e) => {
        const st = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
        const parts = st.slice(st.lastIndexOf(')') + 2).split(' ');
        // fields: state(0) ppid(1) pgrp(2) ... utime(11) stime(12)
        return { ppid: Number(parts[1]), ticks: Number(parts[11]) + Number(parts[12]) };
      };
      try {
        for (const e of fs.readdirSync('/proc')) {
          if (!/^\d+$/.test(e)) continue;
          try {
            const s = statOf(e);
            own.set(Number(e), s.ticks);
            if (!kids.has(s.ppid)) kids.set(s.ppid, []);
            kids.get(s.ppid).push(Number(e));
          } catch { /* process went away */ }
        }
      } catch { /* no /proc */ }
      const stack = [rootPid];
      const seen = new Set();
      while (stack.length) {
        const p = stack.pop();
        if (seen.has(p)) continue;
        seen.add(p);
        total += own.get(p) ?? 0;
        for (const k of kids.get(p) ?? []) stack.push(k);
      }
      return total;
    };
    const activityKey = () => `${stdout.length}:${stderr.length}:${newestMtimeMs(runDir)}:${newestMtimeMs(process.cwd())}:${groupCpuTicks(child.pid)}`;
    lastActivityKey = activityKey();
    const idleTimer = setInterval(() => {
      const key = activityKey();
      if (key !== lastActivityKey) { lastActivityKey = key; lastActivity = Date.now(); return; }
      if (Date.now() - lastActivity >= idleS * 1000) {
        idleKilled = true;
        timedOut = true;
        timedOutNote = `no activity for ${idleS}s (idle watchdog; #117) — output, files and CPU all unchanged`;
        killTree();
      }
    }, Math.max(200, Math.min(1000, idleS * 250)));
    idleTimer.unref?.();
    const hardTimer = hardS ? setTimeout(() => {
      timedOut = true;
      timedOutNote = `the runtime was killed by the stage timer (${hardS}s)`;
      killTree();
    }, hardS * 1000) : null;
    const clearTimers = () => { clearInterval(idleTimer); if (hardTimer) clearTimeout(hardTimer); };
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', (e) => {
      clearTimers();
      // The runtime binary itself could not be started: this is a crash of the
      // environment, not a classified runtime failure (A5.8: exit 2, one line).
      const err = new Error(`runtime ${binary} could not start: ${e.code ?? e.message}`);
      err.cause = e;
      err.exitCode = 2;
      err.errors = [structuredError({ code: 'E_RUNTIME_UNAVAILABLE', severity: 'block', locatable: false, path: `runtime:${binary}`, ids: ['stage:design'], fix: { action: 'install the runtime or check FORGE_RUNTIME_BIN', detail: e.code ?? e.message } })];
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimers();
      const elapsed = Date.now() - startedAt;
      const endsAt = new Date(startedAt + elapsed).toISOString();
      const parsed = parseExecutorEvents(stdout, dialect);
      // #113 (shangxinha's 12-zodiac load test, 2026-12-16): under 10 parallel
      // runs the gateway now and then answered a LATER request of a node with an
      // error (`unrecognized_model` for a model this run never sent, or "Request too
      // large" for a 160 KB conversation) while the node's own product was already
      // complete — the model had answered with the output line and the file was on
      // disk. Claude Code reports that as one document with `is_error: true` and the
      // gateway's text as `result`. Refusing the whole node on `is_error` alone threw
      // that finished product away (7 of 12 runs failed, 5 of them with the product
      // written). A document with `is_error` is now held until the product checks
      // below have run: a complete product is a pass, and an incomplete one fails
      // with the gateway's text (the classification an auth refusal keeps).
      let claudeErrorDoc = null;
      let claudeAnswerDoc = null;
      if (dialect === 'claude-code') {
        // #115: the error is the last document; the answer (when there was one) is the
        // last earlier document with `is_error` false — not the earlier text
        // concatenated with the gateway's error text.
        const docs = [];
        for (const line of stdout.split('\n')) {
          try { const d = JSON.parse(line); if (d && typeof d === 'object') docs.push(d); } catch { /* not a document */ }
        }
        for (const doc of docs) {
          if (doc.is_error) claudeErrorDoc = doc;
          else if (typeof doc.result === 'string') claudeAnswerDoc = doc;
        }
      }
      // #113: while a claude error document is held, a product that turns out
      // incomplete is reported as the gateway's failure (the old classification: an
      // auth refusal stays E_RUNTIME_AUTH, anything else E_RUNTIME_UNAVAILABLE), not
      // as a missing output line the model did in fact print.
      // The product facts (artifact, events, exit) stay on the error; its code, action
      // and detail are the gateway's.
      const failHeld = (fix) => (claudeErrorDoc
        ? fail(/401|unauthori[sz]ed|api key|invalid x-api-key/i.test(String(claudeErrorDoc.result)) ? 'E_RUNTIME_AUTH' : 'E_RUNTIME_UNAVAILABLE', { ...fix, action: 'none: rerun to retry', runtime: dialect, detail: errorDetail(String(claudeErrorDoc.result ?? ''), stdout, vals()) })
        : fail('E_RUNTIME_NO_ARTIFACT', fix));
      // #115 (shangxinha's 12-zodiac load test, 2026-12-16): the error document is
      // not the answer. When the gateway refused a LATER request after the model
      // had already answered (is_error: true, result = the gateway text), the
      // answer — plan.md was written and the reply's LAST line carries the outputs —
      // is the earlier success document on the same stdout, not the error text.
      // Without this a finished product failed as "no artifact" only because the
      // model's own output line was looked for inside the error message.
      const reply = scrub(claudeErrorDoc && claudeAnswerDoc ? claudeAnswerDoc.result : parsed.text, vals());
      const detail = errorDetail(stderr, stdout, vals());
      if (timedOut || signal) {
        // #78: say whether the step ran on the agent's own limit (`node.runtime.timeout_s`)
        // or on the platform's default — the agent's answer is "give this step more".
        // #117: a runtime that went silent (idle watchdog) is E_RUNTIME_IDLE — "it
        // stopped being active", not "the clock ran out"; an explicit timeout_s is
        // still E_RUNTIME_TIMEOUT.
        const code = idleKilled ? 'E_RUNTIME_IDLE' : 'E_RUNTIME_TIMEOUT';
        return reject(Object.assign(structuredError({ code, severity: 'block', locatable: false, path: 'runtime', ids: ['stage:design'], fix: { action: 'none: rerun to retry', stage: 'design', timeout_s: hardS ?? null, idle_timeout_s: idleS, timeout_from: task.timeout_from ?? null, signal: signal ?? null, detail: timedOutNote ? `${timedOutNote}; ${detail}` : detail } }), { exitCode: 1 }));
      }
      // #70: this can be the endpoint this node's provider named refusing the
      // credential it holds — what the canvas's 「更换」 is for (key never in it).
      if (code === 401 || /401|unauthori[sz]ed|invalid.?x-?api-?key|api key/i.test(stderr)) {
        return reject(fail('E_RUNTIME_AUTH', { action: 'ask-credential-holder', runtime: executor, detail }));
      }
      if (/quota|rate.?limit|429|insufficient/i.test(stderr)) {
        return reject(fail('E_RUNTIME_QUOTA', { action: 'stop; do not auto-resume', detail }));
      }
      // #113: a claude document with `is_error` is not refused on its exit code
      // either — the product checks below decide (see claudeErrorDoc above). Every
      // other non-zero exit is.
      if (code !== 0 && !claudeErrorDoc) {
        return reject(fail('E_RUNTIME_UNAVAILABLE', { action: 'none: rerun to retry', exit: code, detail }));
      }
      // Exit 0 is not success: the runtime must have said something in its JSON
      // event stream and must have written plan.md. A conversation alone proves
      // nothing (员工一号 3d9f848d / #24). #72: an empty plan.md is no plan either —
      // it used to pass this gate and be published as a product.
      const abs = path.join(runDir, 'plan.md');
      const planPath = planPathOf(task, abs);
      const planText = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
      // #88 (员工一号's live run of #87): a step that declares a `file` output has its
      // product on disk — a drawing node wrote page.html and said {"outputs":{"page":
      // "page.html"}} but skipped plan.md, and a rerun passed. plan.md is NOT required
      // for such a step when every declared file output is a non-zero regular file
      // inside the node's own directory; nothing else is relaxed (a missing or empty
      // key, a missing file, an escaping path all still fail, naming it).
      const contract0 = structuredOutputContract(task);
      const fileOutput = fileOutputProblem(task, contract0, reply);
      if (timedOut && !planText.trim()) {
        return reject(fail(idleKilled ? 'E_RUNTIME_IDLE' : 'E_RUNTIME_TIMEOUT', {
          action: 'none: rerun to retry',
          stage: 'design',
          timeout_s: hardS ?? null,
          idle_timeout_s: idleS,
          signal: signal ?? null,
          detail: `${timedOutNote}; ${detail}`,
          evidence: [{ check: 'plan-written', cmd: `test -s ${planPath}`, exit: 1, log: detail }],
          finished_at: endsAt,
        }));
      }
      if (!planText.trim() && !fileOutput.ok) {
        // #72 (员工一号): a non-interactive CLI can answer "I could not write it" and
        // still exit 0 — say so, and say what the step needs, in the error itself.
        // #88: a step whose declared file product IS on disk passes instead — and when
        // it says a file output but the file is not a usable product, that is the error.
        if (fileOutput.hasFile && fileOutput.why) {
          return reject(failHeld({ action: fileOutput.why, artifact: planPath, exit: code, events: parsed.events, bad_lines: parsed.bad, outputs: contract0.schema, detail }));
        }
        const refused = refusalIn(tail(reply || '', 300)) || refusalIn(tail(detail, 300));
        return reject(failHeld({
          action: refused
            ? 'the runtime answered that it could not write plan.md (a non-interactive program refuses file writes unless the node grants them: this node needs runtime.full_permissions: true on this machine, which a person decides)'
            : 'make the runtime write plan.md in its own directory, or fix the prompt/runtime',
          artifact: planPath,
          exit: code,
          events: parsed.events,
          bad_lines: parsed.bad,
          ...(refused ? { note: 'no-write', refused_by_runtime: true } : {}),
          ...(reply ? { answer: tail(reply, 300) } : {}),
          detail: timedOutNote ? `${timedOutNote}; ${detail}` : detail,
          evidence: [{ check: 'plan-written', cmd: `test -s ${planPath}`, exit: 1, log: detail }],
          finished_at: endsAt,
        }));
      }
      if (parsed.events === 0) {
        return reject(failHeld({
          action: 'the runtime printed no JSON events: check that it got the prompt on stdin (an empty one is no task) and that --format json reaches it',
          artifact: planPath,
          exit: code,
          events: 0,
          bad_lines: parsed.bad,
          detail,
          evidence: [],
          finished_at: endsAt,
        }));
      }
      const extras = productLine(reply) ?? {};
      const contract = structuredOutputContract(task);
      // #78: a text output's escapes are read once (a model that serialised twice put
      // literal `\n` in the string); a file output (a path) is never touched.
      if (extras.outputs && typeof extras.outputs === 'object') {
        for (const [name, v] of Object.entries(extras.outputs)) {
          if (typeof v === 'string' && (contract?.outputs?.[name] === 'text' || contract?.outputs?.[name] === 'string')) extras.outputs[name] = unescapeText(v);
        }
      }
      if (contract) {
        // The block declares structured outputs (#46): a reply without the product
        // line, or with one that does not fit the schema, is not a deliverable —
        // however good plan.md is — and the refusal names every wrong field.
        if (!extras.outputs) {
          // #120 (shangxinha: 「有没有更通用的解决办法来规避类似的问题」): a node that
          // does its real work ON DISK (it wrote plan.md, or a declared file output)
          // is not thrown away because the answer line is missing — the product is
          // the product; the outputs line only matters when a downstream node reads
          // a value from it (`{{stage.output}}`). A node that wrote NOTHING still
          // fails with the same message as before (#48): say where the line goes.
          const productOnDisk = Boolean(planText.trim() || fileOutput.ok);
          if (productOnDisk) {
            // the node passes on its product; `outputs` stays absent (no value was
            // stated). Its reply may have been garbled or a gateway error document.
            extras.outputs = undefined;
          } else {
            // #48: say where the line goes and that a file does not stand in for it.
            // #78: name the keys the node declares — a missing `prompt` is what stopped the
            // next node (E_UNBOUND_INPUT), so the refusal says it here.
            const need = contract.required.length ? ` (this node declares: ${contract.required.join(', ')})` : '';
            return reject(failHeld({ action: `the LAST line of your answer must be one JSON line {"outputs": {...}} carrying this node\'s declared outputs${need}; a file that holds them does not count`, outputs: contract.schema, required: contract.required, detail }));
          }
        }
      }
      if (contract && extras.outputs) {
        const problems = [...missingRequired(contract, extras.outputs), ...validate(contract.schema, extras.outputs, 'outputs')];
        // #81: a page that must show its picture on its own (the block's x-contract asks
        // for it) and only points at a file beside it is not a picture — refuse it here,
        // not on the records page later (78-real-9 showed an empty frame)
        const pageOut = selfContainedOutput(contract);
        if (pageOut && !problems.length && typeof extras.outputs[pageOut] === 'string' && !selfContainedPage(runDir, extras.outputs[pageOut])) {
          return reject(failHeld({ action: `the page you wrote shows no picture of its own: inline the drawing in it (an <svg> element, or an <img src="data:...">) — a page that points at another file beside it opens empty (the output is "${pageOut}")`, outputs: contract.schema, output: pageOut, page: extras.outputs[pageOut], detail }));
        }
        if (problems.length) {
          return reject(failHeld({ action: `the output line does not fit this node\'s schema — ${problemsText(problems)}`, problems, outputs: contract.schema, required: contract.required, detail }));
        }
      }
      // #48: the program that ran (`claude`, from its basename), not a fixed label;
      // `version` stays whatever that program printed, whole.
      if (!planText.trim() && fileOutput.ok) {
        // the product is the declared file, not plan.md: the submit's evidence says both
        const submit = buildSubmit({ reply, planPath, planText: '', runtime: { name: programName(binary) ?? executor, version, program: binary, ...(task.full_permissions === true && dialect === 'claude-code' ? { permissions: 'full' } : {}), ...(parsed.usage ? { usage: parsed.usage } : {}) }, startedAt, extras });
        submit.status = 'ok';
        submit.artifacts = fileOutput.files.map((f) => ({ path: f, kind: 'file' }));
        submit.evidence = [
          { check: 'page-written', cmd: `test -s ${fileOutput.files[0]}`, exit: 0, log: `plan.md was not written; the product is ${fileOutput.files.join(', ')}` },
          { check: 'plan-written', cmd: `test -s ${planPath}`, exit: 1 },
        ];
        resolve(submit);
        return;
      }
      const submit = buildSubmit({ reply, planPath, planText, runtime: { name: programName(binary) ?? executor, version, program: binary, ...(task.full_permissions === true && dialect === 'claude-code' ? { permissions: 'full' } : {}), ...(parsed.usage ? { usage: parsed.usage } : {}) }, startedAt, extras });
      resolve(submit);
    });
    child.stdin.on('error', () => { /* the child may exit before reading its input */ });
    // opencode reads the instruction from stdin (`opencode run [message...]`, and
    // with no message it reads stdin: measured 2026-12-01, v2.2.7). The task book
    // is already reduced to this prompt; the node dir is named inside it.
    child.stdin.end(prompt);
  });
}
