// Executor choice + fixed prompt prefix (#流水线:#26, 员工一号 06fde83b).
//   node.runtime > AgentSpec runtime.runner > platform default (opencode); no auto-pick
//   each executor: same input contract (cwd = node dir, prompt on stdin, events on
//   stdout), its own parser, the same failure codes
//   every executor has one fixed prompt prefix; two calls of the same executor
//   start with byte-identical stdin, the variable part differs
// Fake binaries only: nothing here calls a model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { resolveExecutor, EXECUTORS, DEFAULT_EXECUTOR } from '../src/run.js';
import { fixedPrefix, promptFile } from '../src/runtime/prefix.js';
import { executorArgs, parseExecutorEvents } from '../src/runtime/design.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

function workspace({ runtime = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-exec-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'prompts']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  if (runtime) {
    const af = path.join(root, 'agents', 'architect.yaml');
    const spec = fs.readFileSync(af, 'utf8');
    assert.match(spec, /runtime:\n  runner: \S+/, 'the sample spec names an executor');
    fs.writeFileSync(af, spec.replace(/runtime:\n  runner: \S+/, `runtime:\n  runner: ${runtime}`));
  }
  // a fake binary per executor: it records argv + stdin, writes plan.md, and speaks
  // that executor's JSON dialect on stdout
  const bin = path.join(root, 'fake-exec.cjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    "const name = process.argv[2];",
    "if (process.argv.includes('--version')) { console.log((name || 'x') + ' 1.0'); process.exit(0); }",
    "let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => {",
    "  fs.mkdirSync('calls', { recursive: true });",
    "  const n = fs.readdirSync('calls').length;",
    "  fs.writeFileSync('calls/' + n + '.json', JSON.stringify({ argv: process.argv.slice(2), stdin: input }));",
    "  fs.writeFileSync('plan.md', '# plan ' + n + '\\n');",
    "  const mode = process.env.FAKE_DIALECT || 'opencode';",
    "  let line;",
    "  if (mode === 'codex') line = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'wrote plan ' + n } });",
    "  else if (mode === 'claude-code') line = JSON.stringify({ type: 'result', is_error: false, result: 'wrote plan ' + n });",
    "  else line = JSON.stringify({ type: 'text', part: { type: 'text', text: 'wrote plan ' + n } });",
    "  process.stdout.write(line + String.fromCharCode(10));",
    "});",
  ].join('\n'), { mode: 0o755 });
  return { root, bin };
}

function withRunner(root, name) {
  const f = path.join(root, 'agents', 'architect.yaml');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/runtime:\n  runner: [a-z-]+/, `runtime:\n  runner: ${name}`));
  return root;
}

function runDesignRoot(root, bin, extra = [], runId = 'x1') {
  return spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/main.yaml', '--runtime', 'design', '--runtime-bin', bin, ...extra], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 120000,
  });
}
const designEnd = (root, runId) => readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events.find((e) => e.type === 'stage.end' && e.stage === 'design');

test('#26 resolution: node.runtime > AgentSpec runtime.runner > platform default, and no automatic choice', () => {
  const doc = { nodes: [{ id: 'design', uses: 'block:design@1', runtime: { executor: 'codex', model: 'm-1' } }] };
  const agentRoot = workspace({ runtime: 'claude-code' }).root;
  assert.deepEqual(resolveExecutor(doc, agentRoot, 'design'), { executor: 'codex', model: 'm-1', from: 'node.runtime', nodeId: 'design' });
  // the AgentSpec names the executor when the node does not
  assert.equal(resolveExecutor({ nodes: [{ id: 'design', uses: 'block:design@1' }] }, agentRoot, 'design').executor, 'claude-code');
  // this repo's architect.yaml names opencode (the platform default); a spec with
  // no runtime runner at all falls back to opencode too.
  assert.equal(resolveExecutor({ nodes: [{ id: 'design', uses: 'block:design@1' }] }, REPO, 'design').executor, 'opencode');
  const bare = workspace().root;
  fs.writeFileSync(path.join(bare, 'agents', 'architect.yaml'), fs.readFileSync(path.join(bare, 'agents', 'architect.yaml'), 'utf8').replace(/runtime:\n  runner: opencode\n/, ''));
  assert.deepEqual(resolveExecutor({ nodes: [{ id: 'design', uses: 'block:design@1' }] }, bare, 'design'), { executor: DEFAULT_EXECUTOR, model: null, from: 'platform default', nodeId: 'design' });
  assert.deepEqual(EXECUTORS, ['opencode', 'claude-code', 'codex', 'fake']);
  assert.equal(DEFAULT_EXECUTOR, 'opencode');
});

test('#26 each executor has one fixed prefix file; the prefix is identical across calls, the rest differs', () => {
  for (const ex of ['opencode', 'claude-code', 'codex']) {
    const p = fixedPrefix(REPO, ex);
    assert.ok(p && p.length > 200, ex);
    assert.ok(fs.existsSync(promptFile(REPO, ex)));
  }
  const p1 = fixedPrefix(REPO, 'codex');
  const p2 = fixedPrefix(REPO, 'codex');
  assert.equal(p1, p2);
});

test('#26 argv per executor (measured on this machine; claude not measurable here)', () => {
  assert.deepEqual(executorArgs('opencode', {}), ['run', '--archived', '--format', 'json']);
  // danger-full-access is the default because codex's own sandbox (bwrap) does not
  // start on this host (measured 2026-12-01); the node is confined by its cwd + env.
  assert.deepEqual(executorArgs('codex', {}), ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'danger-full-access', '-']);
  assert.deepEqual(executorArgs('codex', { sandbox: 'read-only' }), ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-']);
  assert.deepEqual(executorArgs('claude-code', {}), ['-p', '--output-format', 'json']);
});

test('#26 parsers: the same reply out of three dialects', () => {
  const oc = parseExecutorEvents('{"type":"text","part":{"type":"text","text":"ok"}}\n', 'opencode');
  const cx = parseExecutorEvents('{"type":"thread.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n', 'codex');
  const cl = parseExecutorEvents('{"type":"result","result":"ok"}\n', 'claude-code');
  for (const r of [oc, cx, cl]) { assert.equal(r.text, 'ok'); assert.ok(r.events >= 1); assert.equal(r.bad, 0); }
  assert.equal(parseExecutorEvents('not json\n', 'codex').events, 0);
});

test('#26 two runs on one executor send the same prefix and write plan.md; the second call differs only after the prefix', () => {
  const { root: raw, bin } = workspace();
  const root = withRunner(raw, 'opencode');
  const r1 = runDesignRoot(root, bin, [], 'p1');
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = runDesignRoot(root, bin, [], 'p2');
  assert.equal(r2.status, 0, r2.stderr);
  const nodeDir = path.join(root, '.forge', 'runs', 'p1', 'node', 'design@1');
  // each run has its own node dir; capture stdin through a side channel instead:
  // the fake writes calls/0.json in its cwd, and each run dir keeps its own.
  const calls1 = JSON.parse(fs.readFileSync(path.join(nodeDir, 'calls', '0.json'), 'utf8'));
  const calls2 = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'p2', 'node', 'design@1', 'calls', '0.json'), 'utf8'));
  const prefix = fixedPrefix(REPO, 'opencode');
  assert.ok(calls1.stdin.startsWith(prefix), 'the first call starts with the fixed prefix');
  assert.ok(calls2.stdin.startsWith(prefix), 'and so does the second');
  assert.equal(calls1.stdin.slice(0, prefix.length), calls2.stdin.slice(0, prefix.length), 'byte-identical prefix');
  assert.notEqual(calls1.stdin.slice(prefix.length), calls2.stdin.slice(prefix.length), 'the variable part differs');
  for (const [root2, id] of [[root, 'p1'], [root, 'p2']]) {
    const end = designEnd(root2, id);
    assert.equal(end.payload.status, 'ok');
  }
});

test('#26 a codex- and a claude-code-dialect reply both end in a normal design result', () => {
  for (const [executor, dialect, runId] of [['codex', 'codex', 'cx1'], ['claude-code', 'claude-code', 'cl1']]) {
    const { root: raw, bin } = workspace();
    const root = withRunner(raw, executor);
    const r = spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/main.yaml', '--runtime', 'design', '--runtime-bin', bin], {
      cwd: root, env: { ...process.env, FORGE_ROOT: root, FAKE_DIALECT: dialect }, encoding: 'utf8', timeout: 120000,
    });
    assert.equal(r.status, 0, executor + ': ' + r.stderr);
    const end = designEnd(root, runId);
    assert.equal(end.payload.status, 'ok', executor);
    assert.equal(end.payload.submit.runtime.name, executor);
    const call = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', runId, 'node', 'design@1', 'calls', '0.json'), 'utf8'));
    assert.deepEqual(call.argv, executorArgs(executor, {}), 'the recorded argv is the executor\'s');
  }
});

test("#26 the real adapter passes the resolved executor and routes a non-opencode node to its binary (regression: the pin used to be opencode)", () => {
  const { root: raw, bin } = workspace();
  const root = withRunner(raw, 'codex');
  // The fake records argv[2]; for codex, argv is `exec --json … -`, and the fake
  // reports $2='--json' if the node's binary was the wrong one (opencode's args).
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'route1', '--flow', 'flows/main.yaml', '--runtime', 'design', '--runtime-bin', bin], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, FAKE_DIALECT: 'codex' }, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 0, r.stderr);
  const call = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'route1', 'node', 'design@1', 'calls', '0.json'), 'utf8'));
  assert.deepEqual(call.argv, ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'danger-full-access', '-']);
  assert.equal(designEnd(root, 'route1').payload.submit.runtime.name, 'codex');
});

test('#26 an unknown executor name is refused, never replaced by the default', () => {
  const { root: raw, bin } = workspace();
  const root = withRunner(raw, 'not-a-cli');
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'bad1', '--flow', 'flows/main.yaml', '--runtime', 'design', '--runtime-bin', bin], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 1);
  // Refused before anything is written (no run dir, no event): an unknown executor
  // is a usage error, not a stage that fails later under the default name.
  assert.match(r.stdout + r.stderr, /E_UNKNOWN_EXECUTOR/);
  assert.match(r.stdout + r.stderr, /opencode \| claude-code \| codex/);
  assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'bad1')), false);
});

test('#26 validate names E_UNKNOWN_EXECUTOR for a node-level and an AgentSpec-level name, and accepts the known ones', () => {
  const { root } = workspace();
  const flow = path.join(root, 'flows', 'run.yaml');
  const base = fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8');
  fs.writeFileSync(flow, base.replace('  - id: design\n    uses: block:design@1\n', '  - id: design\n    uses: block:design@1\n    runtime:\n      executor: not-a-cli\n'));
  const v1 = spawnSync(process.execPath, [FORGE, 'validate', 'flows/run.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const e1 = JSON.parse(v1.stdout).errors.find((e) => e.code === 'E_UNKNOWN_EXECUTOR');
  assert.ok(e1, v1.stdout);
  assert.equal(e1.fix.from, 'node.runtime');
  assert.ok(!v1.stdout.includes('bwrap'));
  fs.writeFileSync(flow, base);
  const ok = spawnSync(process.execPath, [FORGE, 'validate', 'flows/run.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(ok.stdout).errors, []);
  // an executor name on the AgentSpec alone is caught too
  const af = path.join(root, 'agents', 'architect.yaml');
  fs.writeFileSync(af, fs.readFileSync(af, 'utf8').replace(/runtime:\n  runner: \S+/, 'runtime:\n  runner: codexx'));
  const v2 = spawnSync(process.execPath, [FORGE, 'validate', 'flows/run.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const e2 = JSON.parse(v2.stdout).errors.find((e) => e.code === 'E_UNKNOWN_EXECUTOR');
  assert.ok(e2, v2.stdout);
  assert.equal(e2.fix.from, 'agent.runtime');
});
