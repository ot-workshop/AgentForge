// #51: claude-code's full-permissions switch is an explicit per-node option.
// shangxinha 29f2622f chose B for the web-digest demo; everything else stays off,
// and another executor that names the flag is told it was ignored, never granted it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { buildRuntimePrompt, fixedPrefix } from '../src/runtime/prefix.js';
import { permissionsBadge } from '../ui/records-live.js';
import { executorArgs } from '../src/runtime/design.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fullperm-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'prompts', 'ui']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  return root;
}

// a fake claude on PATH: records argv, writes plan.md, speaks claude's dialect
function fakeClaude(root) {
  // a JS shim (the runtime argv is fixed, so the fake is found by name on PATH)
  const dir = path.join(root, 'pin-bin');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'claude');
  fs.writeFileSync(f, `#!/bin/sh
exec "$(dirname "$0")/claude.cjs" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'claude.cjs'), `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('2.1.335 (Claude Code)'); process.exit(0); }
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  fs.mkdirSync('calls', { recursive: true });
  const n = fs.readdirSync('calls').length;
  fs.writeFileSync('calls/' + n + '.txt', process.argv.slice(2).join(' ') + String.fromCharCode(10) + input);
  fs.writeFileSync('plan.md', '# plan' + String.fromCharCode(10));
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'wrote plan.md' }) + String.fromCharCode(10));
});
`, { mode: 0o755 });
  return { dir, f };
}

const setRunner = (root, name) => {
  const f = path.join(root, 'agents', 'architect.yaml');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/runtime:\n  runner: [a-z-]+/, `runtime:\n  runner: ${name}`));
};
const writeFlow = (root, runtime) => fs.writeFileSync(path.join(root, 'flows', 'fp.yaml'), `id: fp
version: 1
entry: start
nodes:
  - id: start
    type: start
  - id: design
    uses: block:design@1
    runtime: ${runtime}
    with: { request: write a plan }
edges:
  - from: start
    to: design
`);
const run = (root, pinDir, id) => spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/fp.yaml', '--runtime', 'design', '--runtime-bin', 'claude'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, PATH: `${pinDir}${path.delimiter}${process.env.PATH}` }, encoding: 'utf8', timeout: 120000 });
const designEnd = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events.find((e) => e.type === 'stage.end' && e.stage === 'design');
const argvOf = (root, id) => fs.readFileSync(path.join(root, '.forge', 'runs', id, 'node', 'design@1', 'calls', '0.txt'), 'utf8').split('\n')[0];

test('#51 without the flag claude gets no --dangerously-skip-permissions and reports no permissions', () => {
  const root = workspace();
  setRunner(root, 'opencode');
  const { dir } = fakeClaude(root);
  writeFlow(root, '{ runner: claude-code }');
  const r = run(root, dir, 'off');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // #93 C: without the flag claude is confined to the node dir by its permission system
  assert.equal(argvOf(root, 'off'), `-p --output-format json --permission-mode acceptEdits --add-dir ${path.join(root, '.forge', 'runs', 'off', 'node', 'design@1')}`);
  assert.equal(designEnd(root, 'off').payload.submit.runtime.permissions, undefined);
});

test('#51 full_permissions: true on a claude-code node adds the flag and the record says "full"', () => {
  const root = workspace();
  setRunner(root, 'opencode');
  const { dir } = fakeClaude(root);
  writeFlow(root, '{ runner: claude-code, full_permissions: true, timeout_s: 300 }');
  const r = run(root, dir, 'on');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // #51/#93 C: full permissions is skip-permissions alone — never acceptEdits too
  assert.equal(argvOf(root, 'on'), '-p --output-format json --dangerously-skip-permissions');
  assert.equal(designEnd(root, 'on').payload.submit.runtime.permissions, 'full');
  assert.equal(permissionsBadge(designEnd(root, 'on')).label, '已全放开');
});

test('#51 the flag on another executor grants nothing; the record says it was ignored', () => {
  const root = workspace();
  setRunner(root, 'opencode');
  fakeClaude(root); // a program named `claude` that reports like opencode
  const oc = path.join(root, 'fake-opencode.cjs');
  fs.writeFileSync(oc, `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('opencode 2.2.7'); process.exit(0); }
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  fs.mkdirSync('calls', { recursive: true });
  const n = fs.readdirSync('calls').length;
  fs.writeFileSync('calls/' + n + '.txt', process.argv.slice(2).join(' ') + String.fromCharCode(10) + input);
  fs.writeFileSync('plan.md', '# plan' + String.fromCharCode(10));
  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'wrote plan.md' } }) + String.fromCharCode(10));
});
`, { mode: 0o755 });
  writeFlow(root, '{ runner: opencode, full_permissions: true }');
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'ign', '--flow', 'flows/fp.yaml', '--runtime', 'design', '--runtime-bin', oc], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const argv = argvOf(root, 'ign');
  assert.match(argv, /^run --archived --format json/, 'opencode argv');
  assert.ok(!argv.includes('--dangerously-skip-permissions'));
  const end = designEnd(root, 'ign');
  assert.match(String(end.payload.submit.runtime.permissions), /^ignored/);
  assert.equal(permissionsBadge(end).label, '权限选项已忽略');
});

function full0(REPO_, ex, base) {
  return buildRuntimePrompt({ rootDir: REPO_, executor: ex, task: { ...base, full_permissions: true } });
}

test('#51 the prompt of a full-permissions node says it is not confined; a normal node does not', () => {
  const doc = { nodes: [{ id: 'design', uses: 'block:design@1' }] };
  const base = { stage: 'design', request: 'x', doc, run_id: 'r1' };
  for (const ex of ['opencode', 'claude-code', 'codex']) {
    const plain = buildRuntimePrompt({ rootDir: REPO, executor: ex, task: base });
    assert.ok(plain.startsWith(fixedPrefix(REPO, ex)), `${ex}: prefix unchanged`);
    // #72: the node's real permissions, and no claim it does not have (the slot used to
    // read "(none)" while the fixed prefix said "runs with full permissions")
    assert.match(plain, /Permissions for this node[\s\S]*?runs with its own default permissions: it may write plan\.md/);
    assert.ok(!plain.includes('this node runs with full permissions'));
    assert.ok(!plain.includes('not confined to this directory'));
    assert.match(plain, /If you cannot write plan\.md, say which file was refused and why/);
    // neither version may claim a file was written that was not
    assert.match(full0(REPO, ex, base), /never claim you wrote a file you did not write/);
    const full = full0(REPO, ex, base);
    assert.ok(full.startsWith(fixedPrefix(REPO, ex)), `${ex}: prefix unchanged with the flag`);
    assert.match(full, /not confined to this directory: this node runs with full permissions/);
  }
});

test('#51 validate accepts runtime.full_permissions (a boolean field on the node form)', () => {
  const root = workspace();
  writeFlow(root, '{ runner: claude-code, full_permissions: true }');
  const r = spawnSync(process.execPath, [FORGE, 'validate', 'flows/fp.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// #93 C (员工一号's order): a claude-code node that is NOT full-permissions is
// confined by Claude Code's own permission system — argv carries
// `--permission-mode acceptEdits` and `--add-dir <node dir>`; full permissions is
// `--dangerously-skip-permissions` alone (the two conflict); others untouched.
test('#93 C executorArgs: claude-code without full permissions gets acceptEdits + --add-dir; with it, skip-permissions only; other executors unchanged', () => {
  const base = ['-p', '--output-format', 'json'];
  assert.deepEqual(executorArgs('claude-code', {}), [...base, '--permission-mode', 'acceptEdits'], 'default: acceptEdits, no --add-dir when no dir is named');
  assert.deepEqual(executorArgs('claude-code', { node_dir: '/r/.forge/runs/x/node/design@1' }), [...base, '--permission-mode', 'acceptEdits', '--add-dir', '/r/.forge/runs/x/node/design@1']);
  assert.deepEqual(executorArgs('claude-code', { run_dir: '/r/.forge/runs/x/node/design@1' }), [...base, '--permission-mode', 'acceptEdits', '--add-dir', '/r/.forge/runs/x/node/design@1'], 'run_dir is the fallback name');
  // full permissions: neither --permission-mode nor --add-dir here; runDesign adds only --dangerously-skip-permissions
  assert.deepEqual(executorArgs('claude-code', { node_dir: '/n', full_permissions: true }), base);
  // other executors do not see either flag
  for (const ex of ['opencode', 'codex', 'fake']) {
    const argv = executorArgs(ex, { node_dir: '/n', full_permissions: false });
    assert.ok(!argv.includes('--permission-mode') && !argv.includes('--add-dir') && !argv.includes('acceptEdits'), `${ex}: no claude permission flags`);
  }
});
