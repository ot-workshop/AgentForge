// Plain (non-agent) nodes: `type: script` and `type: judge` (#流水线:#29,
// 员工一号, shangxinha ab775a7f "简单任务别让 agent 去处理").
//
// A Flow node names one of these with `type:` instead of `uses: block:…`:
//
//   - id: fetch
//     type: script
//     run: node scripts/fetch.mjs          # explicit, no shell, run in the node dir
//     inputs: {}                            # optional; values from `with` / upstream
//     outputs: { items: file }              # names the script writes as <name>.json
//   - id: enough
//     type: judge
//     test: { from: items, count: { gte: 3 } }   # no code, no model, no process
//
// A script is confined like an agent node: its own directory, its own process
// group, the stage deadline, the same failure codes, and it may not write an
// event. It leaves its result as JSON files in its directory; the orchestrator
// reads them, checks the output names it declared, and hangs them on the
// Submit's `artifacts` so downstream nodes and edges can use them.
//
// A judge never runs a process and never talks to a model: it compares one
// value (a script's output field, or a parameter) against literal rules. Its
// verdict goes into the Submit's `status` ('ok' = true, 'failed' = false) so the
// existing `on: {status: …}` edges branch on it without a new control flow.
import fs from 'node:fs';
import path from 'node:path';
import { checkArchiveNode } from './archive.js';

// #74: `archive` is a plain node too — no process, no `with`, only `include` (the files
// another node of this run wrote). Its own checker lives in src/archive.js.
export const PLAIN_TYPES = ['script', 'judge', 'archive'];

// Words that would need a shell to mean anything; any one of them means the
// author wanted a shell, and that is refused (no shell, ever).
const SHELL_META = new Set(['|', '||', '&&', ';', '>', '>>', '<', '&', '$(', '`', '*', '?', '~']);

// `$NODE_DIR` / `$PROJECT` in a command are the node's own directory and the
// project root, filled by the orchestrator: a script node's cwd is its own
// directory, so a command names the project's files explicitly (never a free
// environment lookup, which is what a formatter could rewrite by accident).
export function fillCommand(argv, { nodeDir, rootDir }) {
  return argv.map((a) => a.replace(/\$\{?NODE_DIR\}?/g, nodeDir).replace(/\$\{?PROJECT\}?/g, rootDir));
}

export function parseScriptCommand(run) {
  const problems = [];
  if (typeof run !== 'string' || !run.trim()) {
    return { argv: null, problems: [{ action: 'script nodes need `run: <command> <args…>`', field: 'run' }] };
  }
  const argv = run.trim().split(/\s+/);
  for (const a of argv) {
    for (const meta of SHELL_META) {
      if (a.includes(meta)) problems.push({ action: 'the command is not run through a shell: quotes, pipes, redirects, globs and `$(…)` are refused; pass arguments as plain words', field: 'run' });
    }
  }
  // Inline code is not a script (员工一号 74e4fea2, approved): a program's own `-e`/
  // `--eval`/`-c` would be a small script hidden in the flow, which the pipeline
  // prompt tells the model not to write. Plain flags like `-v` or `--check` are fine.
  // Only node and python take `-e` / `--eval` / `-c` as code; for other programs
  // `-e` is an ordinary flag (docker run -e FOO=1), and `find … -exec` is a flag too.
  const inlineNames = ['node', 'python', 'python3'];
  if (inlineNames.includes(path.basename(argv[0]))) {
    const INLINE = /^(?:-[a-zA-Z]*[ec]|--eval(?:=.*)?|--command(?:=.*)?)$/;
    for (const a of argv.slice(1)) {
      if (INLINE.test(a)) problems.push({ action: `inline code is not a script: write a file under the project and name it (\`run: ${path.basename(argv[0])} $PROJECT/scripts/x.mjs\`); -e / --eval / -c are refused`, field: 'run' });
    }
  }
  for (const bad of ['bash', 'sh', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh']) {
    if (path.basename(argv[0]) === bad) problems.push({ action: `scripts run a command directly, not through ${bad}; name the program itself`, field: 'run' });
  }
  return { argv: problems.length ? null : argv, problems };
}

const isPlain = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v)) || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

// The rules a judge accepts. Every range is `{gt?, gte?, lt?, lte?, eq?, ne?}`;
// a range with no key is refused. Only one of eq / ne plus ranges is checked,
// so a rule reads the same way it is written.
const RANGE_KEYS = new Set(['gt', 'gte', 'lt', 'lte', 'eq', 'ne']);
export const JUDGE_KEYS = new Set(['from', 'len', 'equals', 'includes', 'count', 'number']);

export function checkJudgeTest(test) {
  const problems = [];
  const where = (k) => ({ action: 'a judge rule is {from, <one check>}', field: `test.${k}` });
  if (!test || typeof test !== 'object' || Array.isArray(test)) {
    return [{ action: 'a judge node needs `test:` with a value to compare', field: 'test' }];
  }
  if (typeof test.from !== 'string' || !test.from.trim()) problems.push({ action: '`test.from` names a value: a script output, a parameter, or `stage.iteration`', field: 'test.from' });
  const checks = Object.keys(test).filter((k) => k !== 'from');
  const unknown = checks.filter((k) => !JUDGE_KEYS.has(k) && !String(test.from).startsWith('stage.'));
  const stageChecks = String(test.from).startsWith('stage.') ? ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'] : [];
  for (const k of checks) {
    if (JUDGE_KEYS.has(k)) continue;
    if (stageChecks.includes(k)) continue;
    problems.push({ action: `unknown judge check ${JSON.stringify(k)}`, field: `test.${k}` });
  }
  if (test.equals !== undefined && checks.some((k) => k !== 'equals')) problems.push({ action: '`equals` is used alone (it is the whole comparison)', field: 'test.equals' });
  if (test.len !== undefined && (!Number.isInteger(test.len) || test.len < 0)) problems.push({ action: '`len` is a non-negative integer', field: 'test.len' });
  if (test.includes !== undefined && typeof test.includes !== 'string') problems.push({ action: '`includes` is a substring (string)', field: 'test.includes' });
  if (test.count !== undefined) {
    if (!test.count || typeof test.count !== 'object' || Array.isArray(test.count)) problems.push({ action: '`count` is a range object like {gte: 3}', field: 'test.count' });
    else {
      const keys = Object.keys(test.count);
      if (!keys.length) problems.push({ action: '`count` needs at least one of gt/gte/lt/lte/eq', field: 'test.count' });
      for (const k of keys) {
        if (!RANGE_KEYS.has(k)) problems.push({ action: `unknown count check ${JSON.stringify(k)}`, field: `test.count.${k}` });
        else if (typeof test.count[k] !== 'number') problems.push({ action: `count.${k} is a number`, field: `test.count.${k}` });
      }
    }
  }
  if (test.number !== undefined) {
    if (!test.number || typeof test.number !== 'object' || Array.isArray(test.number)) problems.push({ action: '`number` is a range object like {gte: 0.5}', field: 'test.number' });
    else {
      const keys = Object.keys(test.number);
      if (!keys.length) problems.push({ action: '`number` needs at least one of gt/gte/lt/lte/eq', field: 'test.number' });
      for (const k of keys) {
        if (!RANGE_KEYS.has(k)) problems.push({ action: `unknown number check ${JSON.stringify(k)}`, field: `test.number.${k}` });
        else if (typeof test.number[k] !== 'number') problems.push({ action: `number.${k} is a number`, field: `test.number.${k}` });
      }
    }
  }
  if (!['equals', 'len', 'includes', 'count', 'number'].some((k) => test[k] !== undefined) && !stageChecks.some((k) => test[k] !== undefined)) {
    problems.push({ action: 'a judge needs at least one check: equals, len, includes, count or number (or gt/gte/lt/lte/eq/ne on `stage.iteration`)', field: 'test' });
  }
  return problems;
}

// Node-level schema: what a plain node may carry, checked the same way the rest
// of the flow is (before anything is written).
// #39: a node may retry a FAILED attempt (never a timeout, never a human's abort):
// the same node, same turn, one more stage.start/stage.end pair per attempt. The
// field means the same on every node kind, so the flow validator checks it once.
export function checkNodeRetry(node) {
  const problems = [];
  const r = node?.retry;
  if (r === undefined) return problems;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [{ action: 'retry is {count: N, backoff_s?: M}', field: 'retry' }];
  if (!Number.isInteger(r.count) || r.count < 0 || r.count > 10) problems.push({ action: 'retry.count is 0..10 (0 = no retry)', field: 'retry.count', got: r.count ?? null });
  if (r.backoff_s !== undefined && (!Number.isInteger(r.backoff_s) || r.backoff_s < 0 || r.backoff_s > 300)) problems.push({ action: 'retry.backoff_s is 0..300 seconds', field: 'retry.backoff_s', got: r.backoff_s ?? null });
  for (const k of Object.keys(r)) if (!['count', 'backoff_s'].includes(k)) problems.push({ action: 'retry has only count and backoff_s', field: `retry.${k}` });
  return problems;
}

export function checkPlainNode(node) {
  const problems = [];
  const type = node?.type;
  if (!PLAIN_TYPES.includes(type)) {
    return [{ action: `a plain node has type script | judge | archive; unknown type ${JSON.stringify(type ?? null)} (agent nodes use uses: block:<id>@<n>)`, field: 'type' }];
  }
  if (type === 'archive') return checkArchiveNode(node);
  if (node.uses !== undefined) problems.push({ action: 'a plain node has no `uses:`; it names `type:` instead', field: 'uses' });
  if (node.agent !== undefined) problems.push({ action: 'a plain node has no `agent:`', field: 'agent' });
  const inputs = node.inputs ?? {};
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) problems.push({ action: '`inputs` is a map name → type', field: 'inputs' });
  else for (const [k, v] of Object.entries(inputs)) if (!v || typeof v !== 'object' || !['text', 'json', 'file', 'tree', 'number', 'boolean'].includes(v.type)) problems.push({ action: 'each input is {type: text|json|file|tree|number|boolean, required?}', field: `inputs.${k}` });
  const outputs = node.outputs ?? {};
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs)) problems.push({ action: '`outputs` is a map name → type', field: 'outputs' });
  else for (const [k, v] of Object.entries(outputs)) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(k)) problems.push({ action: 'an output name is 1-64 chars: a-z 0-9 _ - starting with a letter', field: `outputs.${k}` });
    if (!v || typeof v !== 'object' || !['text', 'json', 'file', 'tree', 'number', 'boolean'].includes(v.type)) problems.push({ action: 'each output is {type: text|json|file|tree|number|boolean}', field: `outputs.${k}` });
  }
  if (type === 'script') {
    // `with:` is how a script gets its inputs (literals, `{{params.x}}`, an earlier
    // node's output by value): a map name → value.
    if (node.with !== undefined && (!node.with || typeof node.with !== 'object' || Array.isArray(node.with))) problems.push({ action: '`with` is a map name → value', field: 'with' });
    if (node.test !== undefined) problems.push({ action: 'a script node has no `test:`; use type judge', field: 'test' });
    problems.push(...parseScriptCommand(node.run).problems);
  } else {
    if (node.run !== undefined) problems.push({ action: 'a judge node runs no command; use `test:`', field: 'run' });
    if (node.outputs !== undefined && Object.keys(node.outputs ?? {}).length) problems.push({ action: 'a judge node has no outputs; its verdict is the stage status', field: 'outputs' });
    problems.push(...checkJudgeTest(node.test));
  }
  return problems;
}

// ---- judge ----------------------------------------------------------------
function rangeOk(v, r) {
  if (typeof v !== 'number' || Number.isNaN(v)) return false;
  if (r.eq !== undefined && v !== r.eq) return false;
  if (r.ne !== undefined && v === r.ne) return false;
  if (r.gt !== undefined && !(v > r.gt)) return false;
  if (r.gte !== undefined && !(v >= r.gte)) return false;
  if (r.lt !== undefined && !(v < r.lt)) return false;
  if (r.lte !== undefined && !(v <= r.lte)) return false;
  return true;
}

// Evaluate a judge against the values it is allowed to read. Returns
// { status, reason, fact } — `fact` is the observed value, quoted in the event.
export function evalJudge(test, lookup) {
  const got = lookup(test.from);
  if (got.missing) return { status: 'failed', reason: `no value for ${test.from}`, fact: { from: test.from, missing: true } };
  const v = got.value;
  if (test.equals !== undefined) {
    const ok = JSON.stringify(v) === JSON.stringify(test.equals);
    return { status: ok ? 'ok' : 'failed', reason: `${test.from} ${ok ? 'equals' : 'does not equal'} ${JSON.stringify(test.equals)}`, fact: { from: test.from, value: v } };
  }
  if (test.len !== undefined) {
    const n = typeof v === 'string' || Array.isArray(v) ? v.length : null;
    const ok = n !== null && n === test.len;
    return { status: ok ? 'ok' : 'failed', reason: `length of ${test.from} ${ok ? 'is' : 'is not'} ${test.len}`, fact: { from: test.from, length: n } };
  }
  if (test.includes !== undefined) {
    const ok = typeof v === 'string' && v.includes(test.includes);
    return { status: ok ? 'ok' : 'failed', reason: `${test.from} ${ok ? 'contains' : 'does not contain'} ${JSON.stringify(test.includes)}`, fact: { from: test.from, includes: ok } };
  }
  if (test.count !== undefined) {
    const n = Array.isArray(v) ? v.length : null;
    const ok = n !== null && rangeOk(n, test.count);
    return { status: ok ? 'ok' : 'failed', reason: `count of ${test.from} is ${n ?? 'not a list'}${ok ? '' : ' (rule not met)'}`, fact: { from: test.from, count: n, rule: test.count } };
  }
  if (test.number !== undefined) {
    const ok = rangeOk(v, test.number);
    return { status: ok ? 'ok' : 'failed', reason: `${test.from} is ${typeof v === 'number' ? v : JSON.stringify(v)}${ok ? '' : ' (rule not met)'}`, fact: { from: test.from, value: v, rule: test.number } };
  }
  // stage.iteration comparisons: gt/gte/lt/lte/eq/ne read straight off `from`.
  const rule = Object.fromEntries(Object.entries(test).filter(([k]) => RANGE_KEYS.has(k)));
  const ok = rangeOk(v, rule);
  return { status: ok ? 'ok' : 'failed', reason: `${test.from} is ${typeof v === 'number' ? v : JSON.stringify(v)}${ok ? '' : ' (rule not met)'}`, fact: { from: test.from, value: v, rule } };
}

// ---- script ---------------------------------------------------------------
// The environment a script sees: the node's own values (never the orchestrator's
// own run files), and the inputs it was given. A script is a program, not an
// agent: it gets no task book, no event file, no checker file.
export function scriptEnv({ base, credentialEnv = {}, inputs = {}, nodeDir }) {
  const env = { ...base, ...credentialEnv };
  for (const k of ['FORGE_EVENTS', 'FORGE_CHECKS_FILE', 'FORGE_PREV_SEQ', 'FORGE_NODE_DIR', 'FORGE_NODE_LEADER', 'FORGE_TASK_BOOK', 'FORGE_INJECTED_VALUES', 'FORGE_RUNTIME_PINNED', 'FORGE_RUNTIME_BIN']) delete env[k];
  env.FORGE_SCRIPT_INPUTS = JSON.stringify(inputs);
  env.FORGE_NODE_DIR = nodeDir;
  return env;
}

// Read what the script left behind: one `<name>.json` per declared output.
export function readScriptOutputs(dir, outputs = {}) {
  const values = {};
  const missing = [];
  for (const name of Object.keys(outputs)) {
    const f = path.join(dir, `${name}.json`);
    if (!fs.existsSync(f)) {
      missing.push(name);
      continue;
    }
    try {
      values[name] = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      missing.push(name);
    }
  }
  return { values, missing };
}

// The Submit a script node hands the orchestrator: plain data, no agent claims.
export function scriptSubmit({ values, missing, exit, stdout, stderr, durationMs }) {
  const outputs = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v]));
  return {
    v: 1,
    status: missing.length || exit !== 0 ? 'failed' : 'ok',
    artifacts: [],
    summary: missing.length ? `missing outputs: ${missing.join(', ')}` : `outputs: ${Object.keys(values).join(', ') || '(none)'}`,
    evidence: [{ check: 'exit', cmd: 'script', exit }],
    outputs,
    ...(missing.length || exit !== 0 ? { next_hint: `script exited ${exit}${stderr ? `: ${String(stderr).slice(-300)}` : ''}${missing.length ? `; missing ${missing.join(', ')}` : ''}` } : {}),
    runtime: { name: 'script', duration_ms: durationMs },
  };
}

export const isPlainNode = (n) => n && PLAIN_TYPES.includes(n.type);
