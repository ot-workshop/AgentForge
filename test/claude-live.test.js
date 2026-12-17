// #48: the pipeline runs Claude Code as itself.
// The regression 员工一号 hit: `forge run --runtime design --runtime-bin ~/.local/bin/claude`
// reached the adapter with the binary but not the executor, so it ran opencode's argv
// (`run --archived --format json`) and claude answered `unknown option '--archived'`.
// Fake binaries only (a sh script speaking `claude -p --output-format json`); no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { executorArgs, parseExecutorEvents, programName } from '../src/runtime/design.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-claude-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'prompts']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  return root;
}

// A sh fake for claude: `--version` answers like the real one; a run records its
// argv and stdin, writes plan.md and prints one claude JSON document. It refuses
// flags claude does not have (`--archived` is opencode's) the way claude did.
function fakeClaude(root) {
  const file = path.join(root, 'claude');
  fs.writeFileSync(file, `#!/bin/sh
case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac
for a in "$@"; do case "$a" in --archived) echo "error: unknown option '--archived'" >&2; exit 1;; esac; done
mkdir -p calls
n=$(ls calls 2>/dev/null | wc -l | tr -d ' ')
{ printf '%s\\n' "$*"; cat; } > "calls/$n.txt"
printf '# plan\\n' > plan.md
printf '%s\\n' '{"type":"result","is_error":false,"result":"wrote plan.md"}'
`, { mode: 0o755 });
  return file;
}

function setRunner(root, name) {
  const f = path.join(root, 'agents', 'architect.yaml');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/runtime:\n  runner: [a-z-]+/, `runtime:\n  runner: ${name}`));
}

const runOne = (root, bin, runId, flow = 'flows/main.yaml') => spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', flow, '--runtime', 'design', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 120000 });
const designEnd = (root, runId) => readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events.find((e) => e.type === 'stage.end' && e.stage === 'design');
const argvOf = (root, runId) => fs.readFileSync(path.join(root, '.forge', 'runs', runId, 'node', 'design@1', 'calls', '0.txt'), 'utf8').split('\n')[0];

test('#48 a claude-code node pinned to a claude binary gets claude\'s argv and the program\'s own name/version', () => {
  const root = workspace();
  setRunner(root, 'claude-code');
  const r = runOne(root, fakeClaude(root), 'cl1');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // #93 C: a claude node without full permissions is confined to its own dir
  assert.equal(argvOf(root, 'cl1'), `-p --output-format json --permission-mode acceptEdits --add-dir ${path.join(root, '.forge', 'runs', 'cl1', 'node', 'design@1')}`);
  const end = designEnd(root, 'cl1');
  assert.equal(end.payload.status, 'ok');
  assert.equal(end.payload.submit.runtime.name, 'claude', 'the program that ran, not the executor label');
  assert.equal(end.payload.submit.runtime.version, '2.1.335 (Claude Code)', 'its own --version');
});

test('#48 a node runtime.model goes to claude as --model (opencode\'s -m is a mode there)', () => {
  const root = workspace();
  const flow = fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8')
    .replace(/(\n  - id: design[^\n]*\n)/, '$1    runtime: { runner: claude-code, model: free-model }\n');
  fs.writeFileSync(path.join(root, 'flows', 'model.yaml'), flow);
  setRunner(root, 'opencode'); // the node's own runtime wins over the spec
  const r = runOne(root, fakeClaude(root), 'cm1', 'flows/model.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(argvOf(root, 'cm1'), `--model free-model -p --output-format json --permission-mode acceptEdits --add-dir ${path.join(root, '.forge', 'runs', 'cm1', 'node', 'design@1')}`);
  assert.equal(designEnd(root, 'cm1').payload.submit.runtime.name, 'claude');
});

test('#111 a claude node whose spec still says free-model[1m] runs the gateway name free-model', () => {
  const root = workspace();
  const flow = fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8')
    .replace(/(\n  - id: design[^\n]*\n)/, '$1    runtime: { runner: claude-code, model: "free-model[1m]" }\n');
  fs.writeFileSync(path.join(root, 'flows', 'model111.yaml'), flow);
  setRunner(root, 'opencode');
  const r = runOne(root, fakeClaude(root), 'cm111', 'flows/model111.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(argvOf(root, 'cm111'), /^--model free-model /, 'the bracket suffix is a context hint, not the model id');
  assert.doesNotMatch(argvOf(root, 'cm111'), /free-model\[1m\]/);
});

// #113 (shangxinha's 12-zodiac load test): a claude document with `is_error: true`
// whose product is nevertheless complete (the gateway refused a LATER request of the
// node after the model had answered) passes on its product; one with no product fails
// with the gateway's text, classified as before (never as a missing output line).
function fakeClaudeHeld(root, { product, plan = true }) {
  const file = path.join(root, 'claude');
  const NL = String.fromCharCode(10);
  const ok = JSON.stringify({ type: 'result', is_error: false, result: 'wrote plan.md' });
  const err = JSON.stringify({ type: 'result', is_error: true, result: '[claude-code:unrecognized_model] {"model":"free-model[1m]"}' });
  const lines = [
    '#!/bin/sh',
    'case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac',
    'cat > /dev/null',
    ...(plan ? ["printf '# plan\\n' > plan.md"] : []),
    ...(product ? [`printf '%s\\n' '${ok}'`] : []),
    `printf '%s\\n' '${err}'`,
    'exit 1',
    '',
  ];
  fs.writeFileSync(file, lines.join(NL), { mode: 0o755 });
  return file;
}

test('#113 a claude is_error document after a complete product does not throw the product away', () => {
  const root = workspace();
  setRunner(root, 'claude-code');
  const r = runOne(root, fakeClaudeHeld(root, { product: true }), 'cl113');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const end = designEnd(root, 'cl113');
  assert.equal(end.payload.status, 'ok', 'plan.md was written before the gateway error: the node passes on its product');
});

test('#113 a claude is_error document with no product is the gateway\'s failure, not a missing output line', () => {
  const root = workspace();
  setRunner(root, 'claude-code');
  const r = runOne(root, fakeClaudeHeld(root, { product: false, plan: false }), 'cl113b');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const end = designEnd(root, 'cl113b');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_RUNTIME_UNAVAILABLE');
  assert.match(end.payload.error.fix.detail, /unrecognized_model/);
});

test('#48 programName: the basename of the program, never a harness or a followed link', () => {
  assert.equal(programName('/home/raft/.local/bin/claude'), 'claude');
  assert.equal(programName('opencode'), 'opencode');
  assert.equal(programName('/usr/local/bin/claude-code.exe'), null);
  assert.equal(programName('node'), null);
  assert.equal(programName('/tmp/fake-exec.cjs'), null);
  assert.equal(programName('/tmp/fakeclaude.sh'), null, 'a shell wrapper says nothing about the program');
  assert.equal(programName(undefined), null);
});

test('#48 opencode and codex keep their own argv and model flags', () => {
  assert.deepEqual(executorArgs('opencode', {}), ['run', '--archived', '--format', 'json']);
  // #93 C: no full permissions → acceptEdits + the node dir (when the task names it)
  assert.deepEqual(executorArgs('claude-code', {}), ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits']);
  assert.deepEqual(executorArgs('claude-code', { node_dir: '/w/node/design@1' }), ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--add-dir', '/w/node/design@1']);
  assert.deepEqual(executorArgs('claude-code', { node_dir: '/w/node/design@1', full_permissions: true }), ['-p', '--output-format', 'json'], 'full permissions: skip-permissions only (added by runDesign), never acceptEdits');
  assert.equal(executorArgs('codex', {})[0], 'exec');
  const parsed = parseExecutorEvents('{"type":"result","is_error":false,"result":"wrote plan.md"}\n', 'claude-code');
  assert.deepEqual([parsed.events, parsed.text], [1, 'wrote plan.md']);
});

test('#115 the answer document is the reply even when the outputs line is its last line (the real monkey run)', () => {
  const root = workspace();
  setRunner(root, 'claude-code');
  const f = path.join(root, 'flows', 'cl115b.yaml');
  fs.writeFileSync(f, [
    'id: cl115b', 'version: 1', 'entry: start', 'nodes:',
    '  - id: start', '    type: start',
    '  - id: design', '    uses: block:image-prompt@1', '    with:', '      request: "a dog on a bike"',
    'edges:', '  - { from: start, to: design }', '',
  ].join('\n'));
  const file = path.join(root, 'claude');
  const NL = String.fromCharCode(10);
  const answer = JSON.stringify({ type: 'result', is_error: false, result: 'I wrote the prompt.' + NL + NL + '{"outputs":{"prompt":"a dog on a bike"}}' });
  const err = JSON.stringify({ type: 'result', is_error: true, result: '[claude-code:unrecognized_model] {"model":"free-model[1m]"}' });
  fs.writeFileSync(file, ['#!/bin/sh', 'case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac', 'cat > /dev/null', "printf '# plan\\n' > plan.md", `printf '%s\\n' '${answer}'`, `printf '%s\\n' '${err}'`, 'exit 1', ''].join('\n'), { mode: 0o755 });
  const r = runOne(root, file, 'cl115b', 'flows/cl115b.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const end = designEnd(root, 'cl115b');
  assert.ok(!String(end.payload.submit?.summary ?? '').includes('unrecognized_model'), 'reply must be the answer document: '+JSON.stringify(end.payload.submit?.summary));
  assert.equal(end.payload.status, 'ok');
  assert.deepEqual(end.payload.submit.outputs, { prompt: 'a dog on a bike' });
});

// #118: the output-schema prompt tells the model how to leave a note in project
// memory (memory_writes) — the write path existed (#35/#41) but nothing said so.
test('#118 schemaPrompt mentions optional memory_writes (L2) for durable notes', async () => {
  const { schemaPrompt } = await import('../src/runtime/design.js');
  const text = schemaPrompt({ outputs: { plan: 'text' }, schema: { type: 'object' }, required: ['plan'], contract: [] });
  assert.match(text, /memory_writes/);
  assert.match(text, /"layer":"L2"/);
});
