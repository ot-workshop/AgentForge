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
import { fixedPrefix, promptFile, buildRuntimePrompt } from '../src/runtime/prefix.js';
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

// A shell that runs inside an AgentForge node carries FORGE_RUNTIME_BIN itself;
// that is a pin for the CLI, so no-pin tests start from an env without it.
function withoutBinPin(env) {
  const out = { ...env };
  delete out.FORGE_RUNTIME_BIN;
  delete out.FORGE_RUNTIME_PINNED;
  return out;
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

test('#41 the prompt names what the project remembers, last, and leaves the fixed prefix untouched', () => {
  const task = { stage: 'analyze', request: '采新闻', doc: { nodes: [{ id: 'analyze', uses: 'block:analyze@1' }] }, node_dir: '/n', run_id: 'r1', executor: 'opencode',
    memory: [{ id: 'l2-project-project-feed-aaaaaaaaaa', meta: { layer: 'L2', scope: 'project' }, body: '{"kind":"ok:feed","allowed_host":"news.example"}' }] };
  const prompt = buildRuntimePrompt({ rootDir: REPO, executor: 'opencode', task });
  const prefix = fixedPrefix(REPO, 'opencode');
  assert.ok(prompt.startsWith(prefix), 'the fixed prefix is byte-identical');
  assert.ok(prompt.indexOf('l2-project-project-feed-aaaaaaaaaa') > prompt.indexOf('Task: 采新闻'), 'the remembered notes come after the task');
  assert.match(prompt, /allowed_host/);
  // #48: the prompt never hands out an absolute node dir — claude refuses to write
  // outside its cwd when it sees one (员工一号 84d9729f).
  assert.ok(!prompt.includes('/n'), 'no absolute node dir in the prompt');
  for (const ex of ['opencode', 'claude-code', 'codex']) {
    assert.match(buildRuntimePrompt({ rootDir: REPO, executor: ex, task }), /working directory: the current directory/);
  }
  const none = buildRuntimePrompt({ rootDir: REPO, executor: 'opencode', task: { ...task, memory: [] } });
  assert.match(none, /What this project remembers[^]*\(none\)/);
  // a note's text is what is shown: a credential-shaped value was masked at write time
  // (memory.js), so nothing here unmasks it.
});

test('#26 argv per executor (measured on this machine; claude measured 2026-12-03)', () => {
  assert.deepEqual(executorArgs('opencode', {}), ['run', '--archived', '--format', 'json']);
  // danger-full-access is the default because codex's own sandbox (bwrap) does not
  // start on this host (measured 2026-12-01); the node is confined by its cwd + env.
  assert.deepEqual(executorArgs('codex', {}), ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'danger-full-access', '-']);
  assert.deepEqual(executorArgs('codex', { sandbox: 'read-only' }), ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-']);
  // #93 C: a claude node without full permissions is confined to its own directory
  assert.deepEqual(executorArgs('claude-code', {}), ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits']);
  assert.deepEqual(executorArgs('claude-code', { node_dir: '/r/node/design@1' }), ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--add-dir', '/r/node/design@1']);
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
    // #48: the name is the program that ran (the fake's basename `fake-exec.cjs`
    // is a JS harness -> programName null -> the executor, as before); `version` is
    // what that program printed for `--version`, whole (an sh shim may see the flag
    // itself — `--version 1.0` here), never parsed or replaced.
    assert.equal(end.payload.submit.runtime.name, executor);
    assert.match(end.payload.submit.runtime.version, /1\.0$/, 'the program\'s own --version output');
    const call = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', runId, 'node', 'design@1', 'calls', '0.json'), 'utf8'));
    // #93 C: claude carries the node's own directory as its --add-dir
    assert.deepEqual(call.argv, executorArgs(executor, executor === 'claude-code' ? { node_dir: path.join(root, '.forge', 'runs', runId, 'node', 'design@1') } : {}), 'the recorded argv is the executor\'s');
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

test('#48 a bare pinned `claude` on a node whose executor is the platform default still speaks claude', () => {
  const { root: raw } = workspace();
  const root = withRunner(raw, 'opencode'); // main.yaml's design: no node runtime, spec says opencode
  // a fake `claude` on PATH: it records argv + stdin, writes plan.md, speaks claude's
  // one-document dialect, and refuses `--archived` the way the real claude did.
  const dir = path.join(root, 'pin-bin');
  fs.mkdirSync(dir, { recursive: true });
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh
case "$1" in --version) echo "2.1.335 (Claude Code)"; exit 0;; esac
for a in "$@"; do case "$a" in --archived) echo "error: unknown option '--archived'" >&2; exit 1;; esac; done
mkdir -p calls
n=$(ls calls 2>/dev/null | wc -l | tr -d ' ')
{ printf '%s\\n' "$*"; cat; } > "calls/$n.txt"
printf '# plan\\n' > plan.md
printf '%s\\n' '{"type":"result","is_error":false,"result":"wrote plan.md"}'
`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'bare1', '--flow', 'flows/main.yaml', '--runtime', 'design', '--runtime-bin', 'claude'], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, PATH: `${dir}${path.delimiter}${process.env.PATH}` }, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const call = fs.readFileSync(path.join(root, '.forge', 'runs', 'bare1', 'node', 'design@1', 'calls', '0.txt'), 'utf8');
  assert.match(call.split('\n')[0], /^-p --output-format json --permission-mode acceptEdits --add-dir .+node\/design@1$/, 'not opencode\'s run --archived; confined to the node dir (#93 C)');
  assert.equal(designEnd(root, 'bare1').payload.submit.runtime.name, 'claude');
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

test("#26 routing through PATH, no --runtime-bin: only the node executor's binary is called (red if any of the three routing fixes is removed)", () => {
  const { root: raw } = workspace();
  const root = withRunner(raw, 'codex');
  // The workspace's package.json says {"type":"module"}; the fakes live outside it,
  // one per executor, and record every call and the env they were started with.
  const bindir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  const logFile = path.join(bindir, 'calls.log');
  const envFile = path.join(bindir, 'env.jsonl');
  const body = (name) => [
    '#!/usr/bin/env node',
    `const fs = require('fs');`,
    `fs.appendFileSync(${JSON.stringify(envFile)}, JSON.stringify({ FORGE_RUNTIME_BIN: process.env.FORGE_RUNTIME_BIN, FORGE_RUNTIME_PINNED: process.env.FORGE_RUNTIME_PINNED }) + String.fromCharCode(10));`,
    `fs.appendFileSync(${JSON.stringify(logFile)}, 'called ' + ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + String.fromCharCode(10));`,
    `if (process.argv.includes('--version')) { console.log(${JSON.stringify(name)} + ' 9.9.9'); process.exit(0); }`,
    `let input = '';`,
    `process.stdin.on('data', (c) => (input += c));`,
    `process.stdin.on('end', () => {`,
    `  try { fs.writeFileSync('plan.md', '# plan by ' + ${JSON.stringify(name)} + String.fromCharCode(10)); } catch (e) { process.stderr.write('write failed: ' + e.message + String.fromCharCode(10)); }`,
    `  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'wrote plan via ' + ${JSON.stringify(name)} } }) + String.fromCharCode(10));`,
    `});`,
  ].join('\n');
  for (const n of ['codex', 'opencode']) fs.writeFileSync(path.join(bindir, n), body(n), { mode: 0o755 });
  // No --runtime-bin and no inherited pin: the adapter's binary must come from the
  // node's executor, and the version probe must ask that same program.
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'path1', '--flow', 'flows/main.yaml', '--runtime', 'design'], {
    cwd: root, env: withoutBinPin({ ...process.env, FORGE_ROOT: root, PATH: `${bindir}${path.delimiter}${process.env.PATH}` }), encoding: 'utf8', timeout: 180000,
  });
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
  assert.equal(r.status, 0, `rc=${r.status} stderr=${r.stderr.slice(-500)} log=${JSON.stringify(log)}`);
  assert.equal(log.length, 2, JSON.stringify(log));  // probe + run, nothing else
  assert.equal(log.filter((l) => l.endsWith(' --version')).length, 1, 'exactly one version probe: ' + JSON.stringify(log));
  assert.ok(log.every((l) => l.startsWith('called codex ')), JSON.stringify(log) + ' PATH=' + bindir);
  assert.ok(log.some((l) => l.includes(' --version')), 'the version probe asked codex');
  assert.ok(log.some((l) => /^called codex exec --json/.test(l)), 'the run used codex argv');
  assert.ok(!log.some((l) => l.startsWith('called opencode ')), 'opencode was never involved');
  // Exactly a probe and a run, both codex: if the probe had gone to another
  // program (or run twice), the list would carry its call too.
  assert.equal(new Set(log.map((l) => l.split(' ')[1])).size, 1, 'probe and run asked the same program: ' + JSON.stringify(log));
  // The pin the orchestrator hands the adapter is the node's executor and is marked
  // unpinned; a pin value there is what made the adapter ignore the node.
  const envs = fs.readFileSync(envFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.notEqual(envs[0].FORGE_RUNTIME_BIN, undefined, 'the adapter was handed a binary: ' + JSON.stringify(envs));
  assert.equal(envs[0].FORGE_RUNTIME_PINNED, '0', JSON.stringify(envs));
  const end = designEnd(root, 'path1');
  assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload));
  // The adapter's version is the one it probed: the program that ran, not the
  // adapter's own default.
  assert.equal(end.payload.submit.runtime.name, 'codex');
  assert.equal(end.payload.submit.runtime.version, 'codex 9.9.9', JSON.stringify(end.payload.submit.runtime));
});
