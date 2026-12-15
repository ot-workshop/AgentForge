// #104 (shangxinha: 「20261215072848-f429 你确定提示词成功传给 draw 了嘛？为什么画的还是狗」):
// a draw node's `with` is `{prompt: "{{prompt.prompt}}"}` — it has no `request`. The
// task text a runtime receives used to be `with.request` only, so the draw node's
// `Task:` was empty and the model drew the flow's default animal instead of the
// prompt the prompt node produced. Now the task text is the node's bound `with`
// values: `request` when it has one, otherwise the other inputs by name.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRuntimePrompt } from '../src/runtime/prefix.js';

const REPO = new URL('..', import.meta.url).pathname;

test('#104 a node with `with.prompt` (no `request`) gets that value as its task text', () => {
  const taskA = {
    stage: 'draw', run_id: 'r1', request: 'prompt: A GREEN DRAGON ON A BICYCLE', memory: [],
    doc: { nodes: [{ id: 'draw', uses: 'block:image-draw@1', with: { prompt: 'x' } }] },
  };
  const taskB = {
    stage: 'draw', run_id: 'r1', request: 'prompt: A GREEN DRAGON ON A BICYCLE', memory: [],
    doc: { nodes: [{ id: 'draw', uses: 'block:image-draw@1', with: { prompt: 'x' } }] },
  };
  const a = buildRuntimePrompt({ rootDir: REPO, executor: 'claude-code', task: taskA });
  assert.match(a, /Task: prompt: A GREEN DRAGON ON A BICYCLE/, 'the prompt value reaches the runtime prompt on the Task line');
  assert.equal(a, buildRuntimePrompt({ rootDir: REPO, executor: 'claude-code', task: taskB }));
  // a design node's `with.request` is unchanged
  const d = buildRuntimePrompt({ rootDir: REPO, executor: 'claude-code', task: { stage: 'design', run_id: 'r1', request: 'plan ai', memory: [], doc: { nodes: [{ id: 'design', uses: 'block:design@1' }] } } });
  assert.match(d, /Task: plan ai/);
});

test('#104 a draw node run for real (fake claude) is handed the prompt node\'s output, not the default animal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-104-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  fs.mkdirSync(path.join(root, 'flows'));
  fs.writeFileSync(path.join(root, 'flows', 'zz.yaml'), `id: zz104
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      animal: { type: string, default: "狗" }
  - id: prompt
    uses: block:image-prompt@1
    with:
      request: "画一只{{params.animal}}骑脚踏车"
  - id: draw
    uses: block:image-draw@1
    with:
      prompt: "{{prompt.prompt}}"
  - id: collect
    type: archive
    include: ["**/*.html"]
edges:
  - { from: start, to: prompt }
  - { from: prompt, to: draw }
  - { from: draw, to: collect }
`);
  const bin = path.join(root, 'fakeclaude.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('2.1.335 (Claude Code)'); process.exit(0); }
const fs = require('fs');
let stdin = '';
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const m = new RegExp('^Stage: ([A-Za-z0-9_-]+)', 'm').exec(stdin);
  const book = { stage: m ? m[1] : '' }; // the runtime sees the prompt, not the book: the adapter strips FORGE_TASK_BOOK
  fs.writeFileSync('_book.json', JSON.stringify(book));
  fs.writeFileSync('_stdin.txt', stdin);
  fs.writeFileSync('plan.md', '# plan\\n');
  if (book.stage === 'draw') fs.writeFileSync('page.html', '<html><body><svg><circle r="4"/></svg></body></html>');
  const out = book.stage === 'draw' ? { outputs: { page: 'page.html' } } : { outputs: { prompt: 'DRAGON-PROMPT-XYZ' } };
  console.log(JSON.stringify({ type: 'result', result: 'ok' + String.fromCharCode(10) + JSON.stringify(out) }));
});`, { mode: 0o755 });
  const r = spawnSync(process.execPath, ['bin/forge.js', 'run', '--run', 'r104', '--flow', 'flows/zz.yaml', '--param', 'animal=龙', '--agent-bin', `prompt=${bin}`, '--agent-bin', `draw=${bin}`], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const drawDir = path.join(root, '.forge', 'runs', 'r104', 'node', 'draw@1');
  const stdin = fs.readFileSync(path.join(drawDir, '_stdin.txt'), 'utf8');
  assert.match(stdin, /Task: prompt: DRAGON-PROMPT-XYZ/, 'the draw node was handed the prompt node\'s value');
  assert.ok(!/Task: \n/.test(stdin), 'the Task line is not empty');
  // a node whose `with` is only `request` (design, analyze) is unchanged: the Task
  // line is that request, not a `request: ...` list
  const promptDir = path.join(root, '.forge', 'runs', 'r104', 'node', 'prompt@1');
  assert.match(fs.readFileSync(path.join(promptDir, '_stdin.txt'), 'utf8'), /Task: 画一只龙骑脚踏车/);
});
