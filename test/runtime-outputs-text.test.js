// #78 (员工一号's live failure): a block declaring `prompt: text` — the model's last JSON
// line must carry that whole text, the next node's `{{prompt.prompt}}` must bind, and a
// missing (or empty) text output is a failure that names the key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as child from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { structuredOutputContract, schemaPrompt, productLine, unescapeText, parseExecutorEvents } from '../src/runtime/design.js';
import { buildRuntimePrompt } from '../src/runtime/prefix.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

test('#78 a declared text output is in the answer line: the contract names it, says what a whole text is, and gives an example', () => {
  const c = structuredOutputContract({ stage: 'prompt', doc: { nodes: [{ id: 'prompt', uses: 'block:image-prompt@1' }] }, project_dir: REPO });
  assert.deepEqual(c.outputs, { prompt: 'text' });
  assert.deepEqual(c.required, ['prompt']);
  assert.deepEqual(c.schema.properties.prompt, { type: 'string', minLength: 1 });
  assert.equal(c.schema.properties.prompt.minLength, 1, 'an empty string is not a value');
  const text = schemaPrompt(c);
  assert.match(text, /a text output \(prompt\) is ONE whole piece of text/);
  assert.match(text, /newlines written as \\n/);
  assert.match(text, /example: \{"outputs":\{"prompt":"<the whole text>"\}\}/);
  assert.match(text, /required: prompt/);
  const d = structuredOutputContract({ stage: 'draw', doc: { nodes: [{ id: 'draw', uses: 'block:image-draw@1' }] }, project_dir: REPO });
  assert.deepEqual(d.outputs, { page: 'file' });
  assert.match(d.schema.properties.page.pattern, /\^\(\?!\\\//, 'a file output is a relative path');
  assert.match(schemaPrompt(d), /a file output \(page\) is a path RELATIVE/);
  // a tree output (the design stage's own plan) is not asked for as a line
  assert.equal(structuredOutputContract({ stage: 'x', doc: { nodes: [{ id: 'x', uses: 'block:design@1' }] }, project_dir: REPO }), null);
});

test('#78 the runtime prompt a text-output node receives carries that contract', () => {
  const task = { stage: 'prompt', run_id: 'r1', request: 'draw a cat', doc: { nodes: [{ id: 'start', type: 'start' }, { id: 'prompt', uses: 'block:image-prompt@1' }] }, project_dir: REPO };
  for (const executor of ['opencode', 'claude-code']) {
    // the contract rides the $OUTPUT_SCHEMA slot of every executor's prefix
    const prompt = buildRuntimePrompt({ rootDir: REPO, executor, task });
    assert.match(prompt, /a text output \(prompt\) is ONE whole piece of text/, executor);
    assert.match(prompt, /required: prompt/, executor);
  }
});

test('#78 productLine finds the whole text in the last JSON line, across prose, blank lines and a fence; no line is no product', () => {
  const p = productLine('Here is the prompt I wrote.\n\n```json\n{"outputs":{"prompt":"line one\\nline two"}}\n```\n');
  assert.equal(p?.outputs?.prompt, 'line one\nline two');
  assert.equal(productLine('no line at all'), null);
});

test('#78 a text output written with literal \\n is read as newlines; a path is never touched', () => {
  const BS = String.fromCharCode(92);
  const NL = String.fromCharCode(10);
  const cases = [
    ['a' + NL + 'b', 'a' + NL + 'b'],
    ['A cat.' + BS + 'nSoft light.', 'A cat.' + NL + 'Soft light.'],
    ['A cat.' + BS + BS + 'nSoft light.', 'A cat.' + BS + 'nSoft light.'],
    ['nothing to read', 'nothing to read'],
  ];
  for (const [i, o] of cases) assert.equal(unescapeText(i), o, JSON.stringify(i));
});

// A project whose two agent nodes run the same fake, with a flow giving each of them
// its own `runtime.timeout_s`: the prompt node's answer is slow (3 s), the limit 1 s.
function timedProject(root, timeoutS = 1) {
  fs.writeFileSync(path.join(root, 'flows', 'slow.yaml'), `id: slow-78
version: 1
entry: start
nodes:
  - id: start
    type: start
  - id: prompt
    uses: block:image-prompt@1
    runtime: { executor: claude-code, timeout_s: ${timeoutS} }
    with:
      request: "a cat"
  - id: draw
    uses: block:image-draw@1
    runtime: { executor: claude-code, timeout_s: ${timeoutS} }
    with:
      request: "{{prompt.prompt}}"
edges:
  - { from: start, to: prompt }
  - { from: prompt, to: draw }
`);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-78-slowbin-'));
  const bin = path.join(binDir, 'fake.js'); // no package.json: a loose .js is CommonJS
  fs.writeFileSync(bin, String.raw`#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('fake 1.0'); process.exit(0); }
const fs = require('fs');
let prompt = '';
try { prompt = fs.readFileSync(0, 'utf8'); } catch { /* none */ }
fs.writeFileSync('plan.md', '# plan\n' + prompt.slice(0, 40).replace(/\n/g, ' ') + '\n');
// this program speaks claude's argv (the nodes' executor); its answer is slow
setTimeout(() => { console.log(JSON.stringify({ type: 'result', result: 'thought about it' + String.fromCharCode(10) + JSON.stringify({ outputs: { prompt: 'a cat' } }) })); process.exit(0); }, 3000);
`, { mode: 0o755 });
  const fakeBin = path.join(root, 'fake-runtime-bin');
  fs.mkdirSync(fakeBin);
  for (const name of ['opencode', 'claude', 'codex']) fs.symlinkSync(bin, path.join(fakeBin, name));  // #123: these tests run the fake runner (FORGE_FAKE): agents must say runner: fake
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  return { PATH: `${fakeBin}${path.delimiter}/usr/local/bin:/usr/bin:/bin`, HOME: root, FORGE_ROOT: root, FORGE_ALLOW_RUN: '1', FORGE_CACHE_DIR: path.join(root, '.forge-cache') };
}

// #78 (a real 画图 flow): a draw node with its own limit was told "120" and killed at
// 120 s — the book carried `timeout_s` twice, the second time as the rule's default.
test('#78 a node\'s own runtime.timeout_s is its step\'s wall clock, not 120', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-78-slow-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  // #83: the sample agent is now a REAL-provider agent, so a node that names no runtime
  // would be a real run — the harness (`FORGE_FAKE`) keeps it on the fake runner here
  const env = { ...timedProject(root, 1), FORGE_FAKE: '1' };
  child.spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', 'slow1', '--flow', 'flows/slow.yaml'], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  const evs = readEvents(path.join(root, '.forge', 'runs', 'slow1', 'events.jsonl')).events;
  const pe = evs.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  assert.equal(pe.payload.error.code, 'E_RUNTIME_TIMEOUT', JSON.stringify(pe.payload.error ?? pe.payload));
  assert.equal(pe.payload.error.fix.timeout_s, 1, 'the step ran on the flow\'s own limit, not on 120');
  assert.equal(pe.payload.error.fix.timeout_from, 'node.runtime.timeout_s');
});

// #78 (员工三号's live trace): a model read the example literally and printed the
// product line on its own, without opencode's `type` — the reply still carries it, and
// that line is not a bad line.
test('#78 a product line printed alone (no executor `type`) is read, not counted as bad', () => {
  const out = '{"type":"text","part":{"text":"Here it is."}}\n{"outputs":{"prompt":"a cat"}}\n';
  const parsed = parseExecutorEvents(out, 'opencode');
  assert.equal(parsed.bad, 0, JSON.stringify(parsed));
  assert.equal(parsed.events, 1);
  // productLine finds nothing in the event text alone; the line is read from stdout
  const lines = out.trim().split('\n');
  const product = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((d) => d && d.outputs);
  assert.deepEqual(product.outputs, { prompt: 'a cat' });
});

// A project shaped like the butler's 「写提示词 → 画图 → 归档」 flow: the prompt node is
// executed by a fake runtime binary (opencode's JSONL on stdout, the prompt on stdin)
// and its whole text reaches the draw node's own claude-code program — resolved on
// PATH inside this project only, so this machine's real claude is never started.
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-78-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'draw.yaml'), `id: draw-78
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      goal: { type: string, default: "一只戴草帽的橘猫" }
  - id: prompt
    uses: block:image-prompt@1
    runtime: { executor: opencode }
    with:
      request: "{{params.goal}}"
  - id: draw
    uses: block:image-draw@1
    runtime: { executor: claude-code }
    with:
      request: "{{prompt.prompt}}"
  - id: archive
    type: archive
    include: ["**/*.html"]
edges:
  - { from: start, to: prompt }
  - { from: prompt, to: draw }
  - { from: draw, to: archive }
`);

  // A `.js` script under a directory outside the project (the project is a package,
  // `"type": "module"`, so a `.js` in it would fail on `require`): it is written as
  // CommonJS and speaks opencode's dialect (`--format json`, the prompt on stdin).
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-78-bin-'));
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n');
  const bin = path.join(binDir, 'fake.js');
  fs.writeFileSync(bin, String.raw`#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('fake 1.0'); process.exit(0); }
const fs = require('fs');
let prompt = '';
try { prompt = fs.readFileSync(0, 'utf8'); } catch { /* none */ }
fs.writeFileSync('plan.md', '# plan\n' + prompt.slice(0, 80).replace(/\n/g, ' ') + '\n');
// opencode's stream: one text event whose text holds the answer line
// (a runtime's env is not its environment: the draw node's answer comes from argv)
// (identify the node by the task's own working directory: with #83 both sample agents run
// the same executor, so argv alone cannot tell the prompt node from the draw node)
const isPromptNode = !/node[\\/]draw@/.test(process.cwd());
const say = (text) => console.log(JSON.stringify({ type: 'text', part: { text } }));
if (isPromptNode && process.env.FAKE_LINE) { say(Buffer.from(process.env.FAKE_LINE, 'base64').toString('utf8')); process.exit(0); }
// the draw node got the prompt node's WHOLE text, not a template still naming it
if (/\{\{\s*prompt\.prompt\s*\}\}/.test(prompt)) { console.log(JSON.stringify({ type: 'result', result: JSON.stringify({ outputs: { page: '../../../etc/passwd' } }) })); process.exit(0); }
// the draw node gets its own program (claude-code) and its own block's contract
// claude's non-interactive call is -p --output-format json: one JSON document back
// (the environment it gets is cleaned: take the runtime's own name from argv, not env)
if (!isPromptNode) {
  fs.writeFileSync('page.html', '<html><body><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg></body></html>');
  console.log(JSON.stringify({ type: 'result', result: 'drew page.html as inline SVG' + String.fromCharCode(10) + JSON.stringify({ outputs: { page: 'page.html' } }) }));
  process.exit(0);
}
`, { mode: 0o755 });
  // the draw node's program, found by its executor's name on PATH inside this project
  const fakeBin = path.join(root, 'fake-runtime-bin');
  fs.mkdirSync(fakeBin);
  for (const name of ['opencode', 'claude', 'codex']) fs.symlinkSync(bin, path.join(fakeBin, name));
  const line = (o) => Buffer.from(JSON.stringify({ outputs: o })).toString('base64');
  const run = (id, lineB64) => child.spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/draw.yaml', '--runtime', 'prompt', '--runtime-bin', bin, '--max-runtime-calls', '2'], {
    cwd: root,
    // a clean environment: this runner carries no model-provider variables for a real
    // CLI to pick up, and the fake is the only program those names find. The prompt node
    // takes the test's fake through `--runtime-bin`; a further step that names no
    // runtime (this flow has none) would be a REAL run now that the sample agent is a
    // real-provider agent (#83) — the harness marker keeps it on the fake runner.
    env: { PATH: `${fakeBin}${path.delimiter}/usr/local/bin:/usr/bin:/bin`, HOME: root, FORGE_ROOT: root, FORGE_ALLOW_RUN: '1', FORGE_FAKE: '1', FORGE_CACHE_DIR: path.join(root, '.forge-cache'), FAKE_LINE: lineB64 ?? '' },
    encoding: 'utf8',
    timeout: 60000,
  });
  return { root, run, line };
}

// The real path: two nodes, the second a claude-code node — a run's `--runtime-bin` names
// the prompt node only, so the draw node's program must be ITS OWN (before #78 it ran
// the prompt node's program and the record said claude while an opencode fake answered).
test('#78 a real run: the whole text reaches the next node, and a missing or empty text fails naming the key', () => {
  const { root, run, line } = project();
  const r = run('o1', line({ prompt: '一只戴草帽的橘猫，水彩\nsoft light' }));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'o1', 'events.jsonl')).events;
  const pe = evs.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  assert.equal(pe.payload.status, 'ok', JSON.stringify(pe.payload.error ?? pe.payload));
  assert.equal(pe.payload.submit.outputs.prompt, '一只戴草帽的橘猫，水彩\nsoft light');
  const de = evs.find((e) => e.type === 'stage.end' && e.stage === 'draw');
  assert.equal(de.payload.status, 'ok', JSON.stringify(de.payload.error ?? de.payload));
  assert.equal(de.payload.submit.outputs.page, 'page.html');

  for (const [i, b64] of [[2, null], [3, line({})], [4, line({ prompt: '' })]]) {
    const rr = run(`bad${i}`, b64);
    assert.equal(rr.status, 1, `case ${i}: ${rr.stdout}${rr.stderr}`);
    const ends = readEvents(path.join(root, '.forge', 'runs', `bad${i}`, 'events.jsonl')).events;
    const end = ends.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
    assert.equal(end.payload.status, 'failed', `case ${i}`);
    assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT', `case ${i}`);
    // the refusal names the key the next node needs
    assert.match(JSON.stringify(end.payload.error.fix), /prompt/, `case ${i}: ${JSON.stringify(end.payload.error.fix)}`);
    assert.equal(ends.some((e) => e.type === 'stage.end' && e.stage === 'draw'), false, `case ${i}: the next step never ran`);
  }
});
