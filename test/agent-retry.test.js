// #119 (shangxinha: "有没有更通用的解决办法来规避类似的问题"): an AGENT node honours
// `retry: {count, backoff_s}` the way a script node does (#39) — the failure of a
// gateway-sparked attempt (e.g. `unrecognized_model` -> E_RUNTIME_NO_ARTIFACT) is
// retried; each attempt its own stage.start/stage.end marked `retry`.
// A fake claude binary is used; no model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agentretry-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  fs.writeFileSync(path.join(root, 'flows', 'f.yaml'), [
    'id: ar', 'version: 1', 'entry: start', 'nodes:',
    '  - id: start', '    type: start',
    '  - id: design', '    uses: block:image-prompt@1', '    retry: { count: 2, backoff_s: 0 }', '    with:', '      request: "x"',
    'edges:', '  - { from: start, to: design }', '',
  ].join('\n'));
  return root;
}

// A fake claude: first run fails like the gateway did (a wrong outputs line /
// unrecognized_model), the second run answers correctly. `n` counts calls.
function flakyClaude(root) {
  const file = path.join(root, 'claude');
  const NL = String.fromCharCode(10);
  const ok = JSON.stringify({ type: 'result', is_error: false, result: 'done' + NL + NL + '{"outputs":{"prompt":"a dog"}}' });
  // #120: the first attempt fails like the gateway outage did — a WRONG outputs line
  // (missing the declared key), so the schema check refuses it and the retry fires.
  const bad = JSON.stringify({ type: 'result', is_error: false, result: 'I wrote plan.md.' + NL + NL + '{"outputs":{"nope":"x"}}' });
  const err = JSON.stringify({ type: 'result', is_error: true, result: '[claude-code:unrecognized_model] {"model":"free-model[1m]"}' });
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac',
    'cat > /dev/null',
    'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count',
    "printf '# plan\\n' > plan.md",
    `if [ "$n" = "1" ]; then printf '%s\\n' '${bad}' '${err}'; exit 1; fi`,
    `printf '%s\\n' '${ok}'`,
    'exit 0',
    '',
  ].join(NL), { mode: 0o755 });
  return file;
}

const run = (root, bin) => spawnSync(process.execPath, [FORGE, 'run', '--run', 'ar1', '--flow', 'flows/f.yaml', '--runtime', 'design', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });

test('#119 an agent node with retry: {count: 2} retries a failed attempt and succeeds on the next one', () => {
  const root = workspace();
  const r = run(root, flakyClaude(root));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'ar1', 'events.jsonl')).events;
  const starts = evs.filter((e) => e.type === 'stage.start');
  const ends = evs.filter((e) => e.type === 'stage.end');
  assert.equal(starts.length, 2, 'two attempts');
  assert.equal(starts[1].payload.retry, 2);
  assert.equal(ends.length, 2, 'each attempt has its own stage.end');
  assert.equal(ends[0].payload.status, 'failed');
  assert.deepEqual(ends[0].payload.retry, { attempt: 1, of: 2, next: 2 });
  assert.equal(ends[1].payload.status, 'ok');
  assert.deepEqual(ends[1].payload.submit.outputs, { prompt: 'a dog' });
  assert.equal(evs.at(-1).type, 'run.end');
  assert.equal(evs.at(-1).payload.status, 'ok');
});

test('#119 an agent node with retry exhausted fails with the last attempt\'s error (no more attempts)', () => {
  const root = workspace();
  const file = path.join(root, 'claude');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac',
    'cat > /dev/null',
    "printf '# plan\n' > plan.md",
    `printf '%s\\n' '{"type":"result","is_error":true,"result":"[claude-code:unrecognized_model] {"model":"free-model[1m]"}"}'`,
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  const r = run(root, file);
  assert.notEqual(r.status, 0);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'ar1', 'events.jsonl')).events;
  const ends = evs.filter((e) => e.type === 'stage.end');
  assert.equal(ends.length, 3, '1 + retry.count(2) attempts');
  assert.equal(ends.at(-1).payload.status, 'failed');
  assert.equal(ends.at(-1).payload.error.code, 'E_RUNTIME_UNAVAILABLE');
  assert.equal(evs.at(-1).payload.status, 'failed');
});

test('#119 a timeout is NOT retried even with retry: {count: 2}', () => {
  const root = workspace();
  const file = path.join(root, 'claude');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac',
    'cat > /dev/null',
    'sleep 5',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  // the flow node has no timeout_s -> no wall clock; use an explicit one for the test
  fs.writeFileSync(path.join(root, 'flows', 'f.yaml'), fs.readFileSync(path.join(root, 'flows', 'f.yaml'), 'utf8').replace('retry: { count: 2, backoff_s: 0 }', 'retry: { count: 2, backoff_s: 0 }\n    runtime: { timeout_s: 1 }'));
  const r = run(root, file);
  assert.notEqual(r.status, 0);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'ar1', 'events.jsonl')).events;
  const ends = evs.filter((e) => e.type === 'stage.end');
  assert.equal(ends.length, 1, 'a timeout is not retried');
  assert.equal(ends[0].payload.error.code, 'E_RUNTIME_TIMEOUT');
});

// #121: `on: {after: fail}` — a failed node can continue to a next stage (e.g. a failed
// review must not block test): the edge is taken when the node ended failed, not on ok.
test('#121 on: {after: fail} continues after a failed node; a normal edge still needs ok', async () => {
  const { pickEdge } = await import('../src/run.js');
  const cont = { from: 'review', to: 'test', on: { after: 'fail' } };
  const okEdge = { from: 'review', to: 'test' };
  assert.equal(pickEdge([okEdge, cont], 'failed', 'failed')?.edge, cont, 'failed review takes the after-fail edge');
  assert.equal(pickEdge([okEdge, cont], 'ok', 'ok')?.edge, okEdge, 'an ok review takes the normal edge');
  assert.equal(pickEdge([cont], 'ok', 'ok'), null, 'after: fail alone is not taken on ok');
});

test('#121 validate: on: {after: fail} is accepted; an unknown after is refused', async () => {
  const { validateFlow } = await import('../src/validate.js');
  const mk = (on) => ({ id: 'f', version: 1, entry: 'start', nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'script', run: 'node -e 1', outputs: { x: { type: 'json' } } }, { id: 'b', type: 'script', run: 'node -e 1' }], edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'b', on }] });
  const onErrs = (on) => validateFlow(mk(on), { file: 'flows/f.yaml', projectDir: '/none', p0: false }).filter((e) => e.path.includes('.on'));
  assert.equal(onErrs({ after: 'fail' }).length, 0);
  assert.ok(onErrs({ after: 'nope' }).some((e) => e.code === 'E_CONTRACT_MISMATCH'));
});
