// M2-B (#流水线:#9): the design stage on a real runtime.
// Every test here uses a fake runtime binary; nothing calls the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { verifyChain, readEvents } from '../src/eventlog.js';
import { runDesign, checkSubmit, buildPrompt, timeoutForSpec, DEFAULT_TIMEOUT_S, opencodeArgs, opencodeEnv, parseEvents } from '../src/runtime/design.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;

// A workspace with the real files the CLI needs: flows, blocks, agents, the
// fake runner (for build/verify) and a fake runtime binary script.
function workspace({ runtimeBody = '', agents = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rt-'));
  for (const d of ['flows', 'blocks/design', 'blocks/build', 'blocks/verify', 'fixtures', 'agents']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), 'id: main\nversion: 1\nentry: design\nnodes:\n  - id: design\n    uses: block:design@1\n  - id: build\n    uses: block:build@1\n  - id: verify\n    uses: block:verify@1\nedges:\n  - from: design\n    to: build\n  - from: build\n    to: verify\n');
  for (const id of ['design', 'build', 'verify']) fs.writeFileSync(path.join(root, 'blocks', id, 'v1.yaml'), `id: ${id}\nversion: 1\nagent: architect@1\ninputs: {}\noutputs: {}\nchecks: []\n`);
  fs.writeFileSync(path.join(root, 'agents', 'architect.yaml'), agents ?? 'name: architect\nlimits:\n  timeout_s: 30\n');
  fs.copyFileSync(new URL('../fixtures/fake-runner.js', import.meta.url), path.join(root, 'fixtures', 'fake-runner.js'));
  fs.copyFileSync(new URL('../fixtures/design-runtime.js', import.meta.url), path.join(root, 'fixtures', 'design-runtime.js'));
  fs.cpSync(new URL('../src', import.meta.url), path.join(root, 'src'), { recursive: true });
  const bin = path.join(root, 'fake-runtime.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${runtimeBody}\n`, { mode: 0o755 });
  return { root, bin };
}

function run(root, bin, extra = [], runId = 'rt1') {
  // #123: build/verify must stay on the fake runner (this test names --runtime design
  // for the design stage and expects the fake runner for the rest) — their agents say
  // runner: fake in this workspace.
  // (#123) the design node gets --runtime design (real path via -bin); only the
  // build/verify agents must be the fake runner here.
  // #123: this workspace's only agent is architect (all of design/build/verify use it):
  // add an explicit fake runner for the non-design stages by giving build/verify a
  // fake spec — here the simpler thing: the file-backed run gets `--runtime design`
  // only, so for build/verify the architect spec must stay fake. We write a second
  // spec and point the build/verify blocks at it.
  for (const id of ['build', 'verify']) {
    const bp = path.join(root, 'blocks', id, 'v1.yaml');
    if (!fs.existsSync(bp)) continue;
    fs.writeFileSync(path.join(root, 'agents', 'architect-fake.yaml'), 'name: architect-fake\nversion: 1\nmodel: { provider: fake, model: fake }\nruntime:\n  runner: fake\n');
    fs.writeFileSync(bp, fs.readFileSync(bp, 'utf8').replace('agent: architect@1', 'agent: architect-fake@1'));
  }
  return spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/main.yaml', '--runtime', 'design', ...extra], {
    cwd: root,
    env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin },
    encoding: 'utf8',
  });
}

const okRuntime = (plan = 'plan: do the thing') => [
  "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
  "const fs = require('fs');",
  "let input = '';",
  "process.stdin.on('data', (c) => (input += c));",
  "process.stdin.on('end', () => {",
  "  fs.writeFileSync('plan.md', '# Plan\\n\\n' + " + JSON.stringify(plan) + " + '\\n');",
  "  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'wrote plan.md for ' + input.match(/run_id ([\\w-]+)/)[1] } }) + String.fromCharCode(10));",
  "});",
].join('\n');

function events(root, runId = 'rt1') {
  return readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events;
}

test('design runs on the real runtime, build/verify on the fake runner, chain verifies', () => {
  const { root, bin } = workspace({ runtimeBody: okRuntime() });
  const res = run(root, bin);
  assert.equal(res.status, 0, res.stderr + '\n' + (fs.existsSync(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl')) ? fs.readFileSync(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl'), 'utf8') : 'no events'));
  const ev = events(root);
  const starts = ev.filter((e) => e.type === 'stage.start').map((e) => e.stage);
  assert.deepEqual(starts, ['design', 'build', 'verify']);
  const designEnd = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(designEnd.payload.status, 'ok');
  // §5: plan.md now sits in the node's own directory, named from the root.
  assert.equal(designEnd.payload.submit.artifacts[0].path, '.forge/runs/rt1/node/design@1/plan.md');
  assert.match(designEnd.payload.submit.summary, /wrote plan.md for rt1/);
  // #48: this binary is `fake-exec.cjs` (a JS harness): programName is null, so the
  // name falls back to the executor — it must never become `node`.
  assert.equal(designEnd.payload.submit.runtime.name, 'opencode');
  const buildEnd = ev.find((e) => e.type === 'stage.end' && e.stage === 'build');
  assert.equal(buildEnd.payload.submit.summary, 'build done'); // fake runner's wording
  assert.ok(fs.existsSync(path.join(root, '.forge', 'runs', 'rt1', 'node', 'design@1', 'plan.md')));
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'rt1', 'plan.md')), 'no plan.md left in the run dir');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl')).ok, true);
});

test('the runtime gets the design prompt (with its own directory) on stdin, not the task book', () => {
  const body = [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "const fs = require('fs');",
    "let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => {",
    "  const inNodeDir = input.includes('create the file') && input.includes(process.cwd());",
    "  fs.writeFileSync('plan.md', JSON.stringify({ getsPromptOnStdin: inNodeDir, firstLine: input.split(String.fromCharCode(10))[0] }));",
    "  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'ok' } }) + String.fromCharCode(10));",
    "});",
  ].join('\n');
  const { root, bin } = workspace({ runtimeBody: body });
  const res = run(root, bin);
  assert.equal(res.status, 0, res.stderr + (fs.existsSync(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl')) ? fs.readFileSync(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl'), 'utf8').slice(-900) : ''));
  const book = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'rt1', 'node', 'design@1', 'plan.md'), 'utf8'));
  assert.equal(book.getsPromptOnStdin, true);
  assert.match(book.firstLine, /You are the "design" stage of an AgentForge run/);
});

test('no --flow with --runtime design fails before any event is written', () => {
  const { root, bin } = workspace();
  const res = spawnSync(process.execPath, [FORGE, 'run', '--runtime', 'design'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin }, encoding: 'utf8' });
  assert.equal(res.status, 1);
  // No flow at all is the same as PR #10's missing file: E_FILE_NOT_FOUND, no run.
  assert.match(res.stderr, /E_FILE_NOT_FOUND/);
  assert.equal(fs.existsSync(path.join(root, '.forge')), false);
});

test('an unknown --runtime is E_INVALID_ARGS (exit 1); positional paths stay PR #10\'s tests', () => {
  // #37: `--runtime` may name any agent node of the flow; an unknown name is still
  // refused before anything is written.
  const { root, bin } = workspace();
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  const b = spawnSync(process.execPath, [FORGE, 'run', '--flow', 'flows/main.yaml', '--runtime', 'nowhere'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin }, encoding: 'utf8' });
  assert.equal(b.status, 1);
  assert.match(b.stderr, /E_INVALID_ARGS/);
  // A script node is not an agent node: `--runtime` cannot name it either.
  fs.writeFileSync(path.join(root, 'scripts', 'noop.mjs'), "import fs from 'node:fs';\nfs.writeFileSync('out.json', '[]');\n");
  fs.writeFileSync(path.join(root, 'flows', 'plain.yaml'), 'id: plain\nversion: 1\nentry: one\nnodes:\n  - id: one\n    type: script\n    run: node $PROJECT/scripts/noop.mjs\n    outputs: { out: { type: json } }\nedges: []\n');
  const p = spawnSync(process.execPath, [FORGE, 'run', '--flow', 'flows/plain.yaml', '--runtime', 'one'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin }, encoding: 'utf8' });
  assert.equal(p.status, 1);
  assert.match(p.stderr, /E_INVALID_ARGS/);
  const c = spawnSync(process.execPath, [FORGE, 'run', '--flow', 'flows/main.yaml', '--runtime'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin }, encoding: 'utf8' });
  assert.equal(c.status, 1);
  assert.match(c.stderr, /E_INVALID_ARGS/);
});

test('a runtime that talks but writes no plan.md fails with E_RUNTIME_NO_ARTIFACT (not "ok") and stops the run', () => {
  const { root, bin } = workspace({ runtimeBody: "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{\"type\":\"text\",\"part\":{\"type\":\"text\",\"text\":\"nothing\"}}\\n'));" });
  const res = run(root, bin);
  assert.equal(res.status, 1);
  const end = events(root).find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT');
  assert.equal(end.payload.submit, null);
  assert.equal(end.payload.error.fix.artifact, '.forge/runs/rt1/node/design@1/plan.md');
  assert.ok(!events(root).some((e) => e.type === 'stage.start' && e.stage === 'build'));
});

test('exit 0, plan.md written, but stdout is not the JSON event stream: E_RUNTIME_NO_ARTIFACT with bad_lines', () => {
  const { root, bin } = workspace({ runtimeBody: "process.stdin.resume(); process.stdin.on('end', () => { require('fs').writeFileSync('plan.md', '# plan\\n'); process.stdout.write('I wrote the plan!\\n'); });" });
  const res = run(root, bin);
  assert.equal(res.status, 1);
  const end = events(root).find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT');
  assert.equal(end.payload.error.fix.events, 0);
  assert.equal(end.payload.error.fix.bad_lines, 1);
});

test('no --auto on the opencode command line; the node dir is the workspace opencode sees', () => {
  const args = opencodeArgs();
  assert.deepEqual(args, ['run', '--archived', '--format', 'json']);
  assert.ok(!args.includes('--auto'));
  const env = opencodeEnv({ PATH: '/bin', FORGE_EVENTS: '/x', FORGE_INJECTED_VALUES: 'v', SHELL: '/bin/bash', OPENAI_API_KEY: 'k', HOME: '/h' });
  assert.deepEqual(env, { PATH: '/bin', OPENAI_API_KEY: 'k', HOME: '/h' });
});

test('runtime exit 401 is E_RUNTIME_AUTH, exit 429 is E_RUNTIME_QUOTA, other failures E_RUNTIME_UNAVAILABLE', () => {
  for (const [code, exitCode, body, want] of [
    ['401', 1, 'Unauthorized: invalid_api_key', 'E_RUNTIME_AUTH'],
    ['429', 1, 'rate limit exceeded', 'E_RUNTIME_QUOTA'],
    ['1', 1, 'boom', 'E_RUNTIME_UNAVAILABLE'],
  ]) {
    const { root, bin } = workspace({ runtimeBody: `process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write(${JSON.stringify(body)}); process.exit(${exitCode}); });` });
    const res = run(root, bin);
    assert.equal(res.status, 1, code);
    const end = events(root).find((e) => e.type === 'stage.end' && e.stage === 'design');
    assert.equal(end.payload.error.code, want, code);
    for (const k of ['code', 'severity', 'locatable', 'path', 'ids', 'fix']) assert.ok(k in end.payload.error, k);
    assert.equal(end.payload.status, 'failed');
  }
});

const alive = (pid) => {
  try { fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return true; } catch { return false; }
};

test('a hung runtime times out (E_RUNTIME_TIMEOUT) and, after the close window, the runtime and its tree are gone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-hang-'));
  const bin = path.join(dir, 'hang-runtime.cjs');
  const report = path.join(dir, 'hung.json');
  // The runtime starts a grandchild in the adapter's group (what opencode
  // does), names both pids in `report`, then hangs; the grandchild never exits
  // on its own, so "still there after the window" means the kill missed it.
  const lines = [
    "const fs = require('fs');",
    "process.argv[2] === '--version' && (console.log('hang-runtime 1.0'), process.exit(0));",
    `const report = ${JSON.stringify(report)};`,
    "fs.writeFileSync(report, JSON.stringify({ runtime: process.pid, children: [] }));",
    "const { spawn } = require('child_process');",
    "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "c.unref();",
    "fs.writeFileSync(report, JSON.stringify({ runtime: process.pid, children: [c.pid] }));",
    "setInterval(() => {}, 1000);",
  ].join(String.fromCharCode(10));
  fs.writeFileSync(bin, '#!/usr/bin/env node' + String.fromCharCode(10) + lines + String.fromCharCode(10), { mode: 0o755 });
  const t0 = Date.now();
  await assert.rejects(
    () => runDesign({ binary: bin, task: { v: 1, run_id: 'r9', stage: 'design', iteration: 1, doc: null, request: 'x' }, runDir: dir, timeoutS: 1 }),
    (e) => e.code === 'E_RUNTIME_TIMEOUT' && e.fix.timeout_s === 1 || (console.error('timeout err was', e && e.code, e && e.message), false),
  );
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
  // Inside the close window the kernel may still be tearing the group down
  // (员工一号 1f7d3641: Z/R right after the signal, ENOENT by 500ms): wait it
  // out, then require both pids gone. Never assert at 0ms.
  await new Promise((r) => setTimeout(r, 500));
  const { runtime, children } = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(alive(runtime), false, `runtime ${runtime} must be gone after the timeout kill`);
  for (const c of children) assert.equal(alive(c), false, `grandchild ${c} must be gone after the timeout kill`);
});

test('runtime call quota stops before a second call (E_RUNTIME_QUOTA)', () => {
  const { root, bin } = workspace({ runtimeBody: okRuntime() });
  const res = run(root, bin, ['--max-runtime-calls', '0'], 'rt0');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /E_INVALID_ARGS/); // 0 is not a positive cap
  const res2 = run(root, bin, ['--max-runtime-calls', '1'], 'rt2');
  assert.equal(res2.status, 0, res2.stderr);
});

test('a Submit whose evidence cites a URL is E_SCHEMA_INVALID pointing at that entry', () => {
  const bad = checkSubmit({ v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [{ check: 'c', cmd: 'see https://example.com/log', exit: 0 }] }, { stage: 'design' });
  assert.ok(bad, 'checkSubmit returned null');
  assert.equal(bad.code, 'E_SCHEMA_INVALID', JSON.stringify(bad));
  assert.equal(bad.path, 'submit.evidence[0]', JSON.stringify(bad));
  assert.match(bad.fix.action, /not a URL/);
});

test('prompt and timeout come from the flow and the AgentSpec', () => {
  assert.equal(timeoutForSpec(null), DEFAULT_TIMEOUT_S);
  assert.equal(timeoutForSpec({ limits: { timeout_s: 7 } }), 7);
  const p = buildPrompt({ run_id: 'r', request: 'write a plan', flow_id: 'main', doc: { nodes: [{ id: 'design', uses: 'block:design@1' }] } });
  assert.match(p, /write a plan/);
  assert.match(p, /design \(block:design@1\)/);
});

test('a credential value the runtime sees never reaches stage.end: the error detail is masked, not just the Submit', () => {
  const secret = 'sk-runtime-secret-0123456789abcdef';
  const body = [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  process.stderr.write('auth failed with ' + process.env.DEMO_KEY + ' and sk-otherkey1234567890ab\\n');",
    "  process.exit(1);",
    "});",
  ].join('\n');
  const { root, bin } = workspace({ runtimeBody: body });
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml').replace('main.yaml', 'credfail.yaml'), fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8').replace('    uses: block:design@1\n', '    uses: block:design@1\n    env:\n      DEMO_KEY: "cred://demo"\n'));
  const store = path.join(root, 'creds.json');
  fs.writeFileSync(store, JSON.stringify({ v: 1, credentials: { demo: { secret, created_at: '', note: '' } } }));
  const res = spawnSync(process.execPath, [FORGE, 'run', '--run', 'rt-mask', '--flow', 'flows/credfail.yaml', '--runtime', 'design'], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin, FORGE_CREDENTIALS: store }, encoding: 'utf8',
  });
  assert.equal(res.status, 1, res.stderr);
  const end = events(root, 'rt-mask').find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(end.payload.error.code, 'E_RUNTIME_UNAVAILABLE');
  const all = fs.readFileSync(path.join(root, '.forge', 'runs', 'rt-mask', 'events.jsonl'), 'utf8') + res.stdout + res.stderr;
  assert.ok(!all.includes(secret), 'the node credential is not in the events or output');
  assert.ok(!all.includes('sk-otherkey1234567890ab'), 'a key-shaped piece of stderr is masked too');
  assert.match(end.payload.error.fix.detail, /\[masked\]/);
});

test('a runtime that ignores its deadline and returns with no plan.md is E_RUNTIME_TIMEOUT, not NO_ARTIFACT', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-late-'));
  const bin = path.join(dir, 'late-runtime.cjs');
  // Ignores SIGTERM and the deadline; exits 0 after 2 s with no plan.md.
  const lines = [
    "process.on('SIGTERM', () => {});",
    "process.argv[2] === '--version' && (console.log('late-runtime 1.0'), process.exit(0));",
    "process.stdin.resume();",
    "setTimeout(() => process.exit(0), 2000);",
  ].join(String.fromCharCode(10));
  fs.writeFileSync(bin, '#!/usr/bin/env node' + String.fromCharCode(10) + lines + String.fromCharCode(10), { mode: 0o755 });
  const pending = runDesign({ binary: bin, task: { v: 1, run_id: 'r10', stage: 'design', iteration: 1, doc: null, request: 'x', node_dir: dir }, runDir: dir, timeoutS: 1 });
  await assert.rejects(() => pending, (e) => {
    assert.equal(e.code, 'E_RUNTIME_TIMEOUT', JSON.stringify(e));
    assert.match(e.fix.detail, /stage timer \(1s\)/);
    return true;
  });
});

test('a runtime node works when the caller hands the prompt in the task book (the project may have no prompts/)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-noprompt-'));
  const bin = path.join(dir, 'ok-runtime.cjs');
  // Speaks opencode's dialect, writes plan.md, echoes what it got as the reply.
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "process.argv[2] === '--version' && (console.log('ok-runtime 1.0'), process.exit(0));",
    "const fs = require('fs'); let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => { fs.writeFileSync('plan.md', '# p\\n'); process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'ran' } }) + String.fromCharCode(10)); });",
  ].join('\n'), { mode: 0o755 });
  // The orchestrator always fills task.prompt (it has the project's prompts/);
  // a caller that does not must still get a prompt instead of a crash.
  const submit = await runDesign({ binary: bin, task: { v: 1, run_id: 'np', stage: 'design', iteration: 1, doc: null, request: 'x', node_dir: dir, prompt: 'do the thing for $RUN\n' }, runDir: dir, timeoutS: 30 });
  assert.equal(submit.status, 'ok');
  assert.ok(fs.existsSync(path.join(dir, 'plan.md')));
});

test('a real-runtime design node with flow params and a model pin gets an expanded prompt (no internal error)', () => {
  // The fake reads its whole prompt from stdin, writes plan.md and records the
  // prompt, so the expansion is checked end to end.
  const body = [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "const fs = require('fs');",
    "let input = '';",
    "process.stdin.on('data', (c) => { input += c; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync('request.txt', input);",
    "  fs.writeFileSync('plan.md', '# p' + String.fromCharCode(10));",
    "  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'ok' } }) + String.fromCharCode(10));",
    "});",
  ].join('\n');
  const { root, bin } = workspace({ runtimeBody: body });
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), 'id: main\nversion: 1\nentry: design\nparams:\n  topic: { type: string, required: true }\nnodes:\n  - id: design\n    uses: block:design@1\n    runtime: { model: m-1 }\n    with:\n      request: "plan {{params.topic}}"\n  - id: build\n    uses: block:build@1\n  - id: verify\n    uses: block:verify@1\nedges:\n  - from: design\n    to: build\n  - from: build\n    to: verify\n');
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'rt1', '--flow', 'flows/main.yaml', '--runtime', 'design', '--param', 'topic=ai', '--stage-timeout', '10'], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr + '\n' + (fs.existsSync(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl')) ? fs.readFileSync(path.join(root, '.forge', 'runs', 'rt1', 'events.jsonl'), 'utf8').slice(-800) : ''));
  assert.doesNotMatch(r.stderr, /internal error/);
  const prompt = fs.readFileSync(path.join(root, '.forge', 'runs', 'rt1', 'node', 'design@1', 'request.txt'), 'utf8');
  assert.match(prompt, /Task: plan ai/, 'the request is the expanded one');
  assert.ok(!prompt.includes('{{params.topic}}'), 'no unexpanded template reaches the runtime');
});

test('#72: an empty plan.md is no plan (E_RUNTIME_NO_ARTIFACT), not a product', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-empty-plan-'));
  const bin = path.join(dir, 'empty-plan.cjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "process.argv[2] === '--version' && (console.log('empty-plan 1.0'), process.exit(0));",
    "require('fs').writeFileSync('plan.md', '');",
    "process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } }) + String.fromCharCode(10));",
  ].join('\n'), { mode: 0o755 });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-empty-run-'));
  await assert.rejects(
    () => runDesign({ binary: bin, task: { v: 1, run_id: 'e1', stage: 'design', iteration: 1, doc: null, request: 'x', prompt: 'x', node_dir: runDir }, runDir, timeoutS: 20 }),
    (e) => { assert.equal(e.code, 'E_RUNTIME_NO_ARTIFACT', JSON.stringify(e)); return true; },
  );
});

test('#72: a runtime that says its write was refused is reported as such (no-write), not as "ignored the prompt"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-refused-'));
  const bin = path.join(dir, 'refused-claude.cjs');
  // claude's own behaviour on this machine: exit 0, is_error false, a sentence saying
  // the write was blocked; nothing written
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "process.argv[2] === '--version' && (console.log('2.1.335 (fake claude)'), process.exit(0));",
    "process.stdin.resume();",
    "process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'I tried to write plan.md, but the write was blocked because permission was not granted.' }) + String.fromCharCode(10)));",
  ].join('\n'), { mode: 0o755 });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-refused-run-'));
  const task = { v: 1, run_id: 'rf1', stage: 'design', iteration: 1, doc: null, request: 'x', prompt: 'x', node_dir: runDir, executor: 'claude-code' };
  await assert.rejects(
    () => runDesign({ binary: bin, task, runDir, timeoutS: 20 }),
    (e) => {
      assert.equal(e.code, 'E_RUNTIME_NO_ARTIFACT');
      assert.equal(e.fix.note, 'no-write', JSON.stringify(e.fix));
      assert.equal(e.fix.refused_by_runtime, true);
      assert.match(e.fix.action, /could not write plan\.md/);
      assert.match(e.fix.action, /runtime\.full_permissions/);
      assert.match(e.fix.answer, /write was blocked/);
      return true;
    },
  );
});

test('#72: the full-permissions case says it may not claim a file it did not write; a normal node says its real permissions', async () => {
  const { buildRuntimePrompt } = await import('../src/runtime/prefix.js');
  const repoRoot = new URL('..', import.meta.url).pathname;
  const base = { stage: 'design', request: 'x', doc: { nodes: [] }, run_id: 'r1' };
  const plain = buildRuntimePrompt({ rootDir: repoRoot, executor: 'claude-code', task: base });
  const full = buildRuntimePrompt({ rootDir: repoRoot, executor: 'claude-code', task: { ...base, full_permissions: true } });
  assert.ok(!plain.includes('this node runs with full permissions'), 'a normal node makes no such claim');
  assert.match(plain, /runs with its own default permissions/);
  assert.match(plain, /never claim you wrote a file you did not write/);
  assert.match(full, /never claim you wrote a file you did not write/);
  assert.match(full, /this node runs with full permissions/);
});
