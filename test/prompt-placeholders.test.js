// #48: the task book a model reads carries no unresolved template text.
// 员工一号 84d9729f: `Task: {{input.request}}` reached the model verbatim, and the
// flow-nodes list printed `- start (undefined)` (a start node has no `uses`). A model
// spent its answer saying "the task is a placeholder" instead of doing the work.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRuntimePrompt, fixedPrefix } from '../src/runtime/prefix.js';

const REPO = new URL('..', import.meta.url).pathname;

test('#48 the flow-nodes list names a plain node by its type, never "(undefined)"', () => {
  const task = {
    stage: 'design',
    request: 'write a plan',
    doc: { nodes: [{ id: 'start', type: 'start' }, { id: 'design', uses: 'block:design@1' }, { id: 'check', type: 'script' }] },
    run_id: 'r1',
  };
  for (const ex of ['opencode', 'claude-code', 'codex']) {
    const prompt = buildRuntimePrompt({ rootDir: REPO, executor: ex, task });
    assert.ok(prompt.startsWith(fixedPrefix(REPO, ex)), `${ex}: the fixed prefix is unchanged`);
    assert.match(prompt, /- start \(start\)/);
    assert.match(prompt, /- design \(block:design@1\)/);
    assert.match(prompt, /- check \(script\)/);
    assert.ok(!prompt.includes('(undefined)'), `${ex}: no (undefined) in the prompt`);
  }
});

// The task book itself (src/run.js) is what the runtime is handed; a fake runtime
// records it as the model would see it.
test('#48 the task the runtime receives has no unresolved {{input.*}} placeholder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prompt-ph-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'));
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), 'id: main\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: design\n    uses: block:design@1\n    with: { request: "plan for {{input.request}}" }\nedges:\n  - from: start\n    to: design\n');
  const bin = path.join(root, 'fake-book.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node
process.argv[2] === '--version' && (console.log('fake-book 1.0'), process.exit(0));
const fs = require('fs');
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  fs.writeFileSync('stdin.txt', input);
  fs.writeFileSync('plan.md', '# plan\\n');
  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } }) + String.fromCharCode(10));
});
`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', 'ph1', '--flow', 'flows/main.yaml', '--runtime', 'design', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const prompt = fs.readFileSync(path.join(root, '.forge', 'runs', 'ph1', 'node', 'design@1', 'stdin.txt'), 'utf8');
  assert.match(prompt, /Task: plan for the request in this task/);
  assert.ok(!prompt.includes('{{input'), 'no unresolved input placeholder reaches the model');
  assert.match(prompt, /- start \(start\)/);
  assert.ok(!prompt.includes('(undefined)'));
});
