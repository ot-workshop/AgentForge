// #70: runtime detection and a node's own provider (this machine only).
// Every executor here is a fake script; nothing calls a model or the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from '../src/serve.js';
import { runDesign } from '../src/runtime/design.js';
import { detectRuntimes, parseOpencodeModels, localClaudeModels, EXECUTOR_BINARIES } from '../src/runtime/detect.js';
import { writeProvider, providerStatus, readProvider, providerFile } from '../src/runtime/providers.mjs';
import { readEvents } from '../src/eventlog.js';
import { HOMER_PROMPT, HOMER_PIPELINE_PROMPT } from '../src/homer.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');
const KEY = 'sk-provider-test-0123456789abcdef';

// A project with one agent node (`design`, under a start node) whose executor the
// test names; the block/agent are real, the runtime is a script.
function workspace({ executor = null, extraNodes = '', extraEdges = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-provider-'));
  for (const d of ['bin', 'fixtures', 'roles', 'checks', 'prompts', 'agents', 'flows']) {
    if (fs.existsSync(path.join(REPO, d))) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(REPO, 'src'), path.join(root, 'src'), { recursive: true });
  for (const b of ['design', 'build']) fs.cpSync(path.join(REPO, 'blocks', b), path.join(root, 'blocks', b), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  fs.writeFileSync(path.join(root, 'flows', 'p.yaml'), `id: provider
version: 1
entry: start
nodes:
  - id: start
    type: start
  - id: design
    uses: block:design@1
    runtime:
      executor: ${executor ?? 'fake'}
    with:
      request: "write a plan"
${extraNodes}edges:
  - { from: start, to: design }
${extraEdges}`);
    for (const f of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
return root;
}

// A runtime that writes plan.md, prints opencode's JSON text, and reports (in its
// submit's summary) whether the key this test planted is in its environment.
function runtimeBody({ mark = 'ok' } = {}) {
  return [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "const fs = require('fs');",
    `const planted = ${JSON.stringify(KEY)};`,
    "const seen = Object.fromEntries(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CODEX_HOME'].map((k) => [k, process.env[k] ?? '']));",
    "const leaked = Object.values(seen).some((v) => v.includes(planted)) || Object.keys(seen).length === 0;",
    "let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync('plan.md', '# Plan\\n\\nwrote it\\n');",
    `  const text = ${JSON.stringify(mark)} + ' seen=' + JSON.stringify({ base: seen.ANTHROPIC_BASE_URL, bearer: Boolean(seen.ANTHROPIC_AUTH_TOKEN), key: Boolean(seen.ANTHROPIC_API_KEY), codex: Boolean(seen.CODEX_HOME) });`,
    // echo the key back on purpose: the orchestrator must mask it
    // claude prints ONE JSON document; its `result` is the answer. (An opencode-style
    // `text` event came first and is shown when the answer does not fit a summary.)
    "  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text } }) + String.fromCharCode(10));",
    "  process.stdout.write(JSON.stringify({ type: 'result', result: text + '; the key was ' + planted }) + String.fromCharCode(10));",
    "});",
  ].join('\n');
}

// A binary named `fake-exec` in a PATH-only directory: the run finds it by the
// executor's name (`claude`), while the program itself has an ordinary name, so the
// adapter keeps the executor's dialect (#48: `claude`/`codex` as basenames switch it).
// (Node's own process is started from the real PATH by the run's env.)
function namedBin(dir, name, body) {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return bin;
}
function withPath(binDir, env) {
  return { ...env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` };
}

function run(root, runId, env = {}) {
  return spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/p.yaml', '--runtime', 'design'], {
    cwd: root,
    env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: 'ok', ...env },
    encoding: 'utf8',
  });
}

// Every file the run wrote under the project: flows/, .forge/runs/ (events, contexts,
// node dirs) and a records/ dir when one exists. .forge/credentials/ is this machine's
// own store, not something a run writes, so it is left out.
function everyText(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (fs.statSync(f).isFile()) out.push(`${f}\n${fs.readFileSync(f, 'utf8')}`);
    }
  };
  for (const d of ['flows', path.join('.forge', 'runs'), 'records']) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d));
  return out;
}

test('a stored provider reaches the claude-code runtime alone, and its key is in no file the run writes', () => {
  const root = workspace({ executor: 'claude-code' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  namedBin(binDir, 'fake-exec', runtimeBody());
  writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://example.invalid/api', auth: 'bearer', key: KEY });
  const mode = fs.statSync(providerFile(root, 'design')).mode & 0o777;
  const res = run(root, 'p1', { FORGE_RUNTIME_BIN: path.join(binDir, 'fake-exec') });
  assert.equal(res.status, 0, res.stderr);
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p1', 'events.jsonl')).events;
  const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(end.payload.status, 'ok');
  // the runtime got the endpoint and the bearer token — and the key was echoed back
  // on purpose: what was recorded is masked
  // #70 order: what this node's provider names (bearer) is what claude is given —
  // a key already in the butler's own prompt is not substituted for it
  assert.match(end.payload.submit.summary, /seen=\{"base":"https:\/\/example\.invalid\/api","bearer":true,"key":false,"codex":false\}/);
  assert.match(end.payload.submit.summary, /the key was \[masked\]/);
  assert.equal(end.payload.submit.runtime.provider, 'local provider');
  assert.equal(mode, 0o600, 'the provider file is 0600');
  // nothing the run wrote carries the key
  for (const t of everyText(root)) assert.ok(!t.includes(KEY), `the key appears in a file the run wrote: ${t.slice(0, 80)}`);
  // the status answer never carries it either
  const st = providerStatus(root, 'design');
  assert.deepEqual(st, { configured: true, executor: 'claude-code', base_url: 'https://example.invalid/api', auth: 'bearer' });
});

test('x-api-key goes to ANTHROPIC_API_KEY; a provider stored for another executor is not used', () => {
  const body = runtimeBody({ mark: 'ok' });
  // ① claude-code with x-api-key
  {
    const root = workspace({ executor: 'claude-code' });
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
    namedBin(binDir, 'fake-exec', body);
    writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://example.invalid/api', auth: 'x-api-key', key: KEY });
    const res = run(root, 'p2', { FORGE_RUNTIME_BIN: path.join(binDir, 'fake-exec') });
    assert.equal(res.status, 0, res.stderr);
    const ev = readEvents(path.join(root, '.forge', 'runs', 'p2', 'events.jsonl')).events;
    const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
    assert.match(end.payload.submit.summary, /"bearer":false,"key":true/);
  }
  // ② codex node, provider written for claude-code: ignored, and the record says so
  {
    const root = workspace({ executor: 'codex' });
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
    namedBin(binDir, 'fake-exec', body);
    writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://example.invalid/api', auth: 'bearer', key: KEY });
    const res = run(root, 'p3', { FORGE_RUNTIME_BIN: path.join(binDir, 'fake-exec') });
    const ev = readEvents(path.join(root, '.forge', 'runs', 'p3', 'events.jsonl')).events;
    const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
    assert.equal(end.payload.submit.runtime.provider, 'not used: stored for claude-code');
    // the record still says what the runtime saw (its answer did not fit a summary)
    assert.match(JSON.stringify(end.payload.submit.runtime), /provider":"not used: stored for claude-code"/);
  }
});

test('a codex provider is a temporary CODEX_HOME, deleted when the step ends', () => {
  const root = workspace({ executor: 'codex' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  // codex reads its config from CODEX_HOME; the binary is named `codex`, so the adapter
  // speaks codex's dialect (argv: exec --json …).
  const body = [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "const fs = require('fs');",
    "const home = process.env.CODEX_HOME || '';",
    "const cfg = home ? fs.readFileSync(require('path').join(home, 'config.toml'), 'utf8') : '';",
    "fs.writeFileSync('plan.md', '# Plan\\n\\nwrote it\\n');",
    "process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-home=' + home + ' file=' + (cfg.indexOf('https://example.invalid/codex') >= 0 ? 'endpoint' : 'none') + ' key=' + (cfg.indexOf(KEY) >= 0 ? 'yes' : 'no') } }) + String.fromCharCode(10));",
  ].join('\n').replace('KEY', JSON.stringify(KEY));
  namedBin(binDir, 'codex', body);
  writeProvider(root, 'design', { executor: 'codex', base_url: 'https://example.invalid/codex', auth: 'x-api-key', key: KEY });
  const res = run(root, 'p4', { FORGE_RUNTIME_BIN: path.join(binDir, 'codex') });
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p4', 'events.jsonl')).events;
  assert.equal(res.status, 0, 'events: ' + JSON.stringify(ev.filter((e) => e.type === 'stage.end').map((e) => e.payload.error?.fix ?? e.payload.status)).slice(0, 600));
  const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.match(end.payload.submit.summary, /file=endpoint key=yes/);
  const home = /codex-home=([^ ]+)/.exec(end.payload.submit.summary)?.[1];
  assert.ok(home && home.startsWith(path.join(root, '.forge', 'credentials')), `the temporary home was under .forge: ${home}`);
  assert.equal(fs.existsSync(home), false, 'the temporary CODEX_HOME is gone after the step');
  for (const t of everyText(root)) assert.ok(!t.includes(KEY), `the key appears in a file the run wrote: ${t.slice(0, 80)}`);
});

test('a codex temporary CODEX_HOME is removed even when the step is aborted (#72)', { skip: process.platform !== 'linux' }, async () => {
  const root = workspace({ executor: 'codex' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  // this fake codex hangs: a person aborts the step before it ever answers
  const body = [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "setInterval(() => {}, 1000);",
  ].join('\n');
  namedBin(binDir, 'codex', body);
  writeProvider(root, 'design', { executor: 'codex', base_url: 'https://example.invalid/codex', auth: 'x-api-key', key: KEY });
  const env = { ...process.env, FORGE_ROOT: root, FORGE_FAKE: 'ok', FORGE_RUNTIME_BIN: path.join(binDir, 'codex') };
  const child = spawn(process.execPath, [FORGE, 'run', '--run', 'p6', '--flow', 'flows/p.yaml'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const credDir = path.join(root, '.forge', 'credentials');
  const homes = () => (fs.existsSync(credDir) ? fs.readdirSync(credDir).filter((f) => f.startsWith('codex-home-')) : []);
  // abort the running step and look afterwards: a temporary home is made once, where
  // the node runs. (It lived through its whole step before #72's fix — made at the reuse
  // decision, never removed when the step was aborted.)
  const evFile = path.join(root, '.forge', 'runs', 'p6', 'events.jsonl');
  for (let i = 0; i < 200; i++) {
    if (fs.existsSync(evFile) && readEvents(evFile).events.some((e) => e.type === 'stage.start' && e.stage === 'design')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 150));
  const ab = spawnSync(process.execPath, [FORGE, 'abort', '--run', 'p6', '--by', 'shangxinha', '--reason', 'test'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(ab.status, 0, ab.stdout + ab.stderr);
  const status = await new Promise((resolve) => child.on('close', (c) => resolve(c)));
  assert.equal(status, 1, out);
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p6', 'events.jsonl')).events;
  assert.equal(ev.find((e) => e.type === 'stage.end')?.payload.error?.code, 'E_STAGE_ABORTED');
  for (let i = 0; i < 40 && homes().length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(homes(), [], 'the aborted step left no CODEX_HOME behind');
});

test('writeProvider: node ids and fields are validated, and the file mode is 0600', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prov-'));
  assert.throws(() => providerFile(root, '../x'), /node id/);
  assert.throws(() => providerFile(root, ''), /node id/);
  assert.throws(() => writeProvider(root, 'design', { executor: 'python', base_url: 'https://a', key: 'k' }), /executor/);
  assert.throws(() => writeProvider(root, 'design', { executor: 'claude-code', base_url: 'ftp://a', key: 'k' }), /http/);
  assert.throws(() => writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://a', auth: 'cookie', key: 'k' }), /auth/);
  assert.throws(() => writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://a', auth: 'bearer', key: 'a\nb' }), /one non-empty line/);
  assert.throws(() => writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://a', auth: 'bearer' }), /key/);
  assert.deepEqual(providerStatus(root, 'design'), { configured: false });
  assert.deepEqual(writeProvider(root, 'design', { executor: 'codex', model: 'gpt-5', base_url: 'https://a', auth: 'x-api-key', key: 'k' }), { configured: true, executor: 'codex', model: 'gpt-5', base_url: 'https://a', auth: 'x-api-key' });
  assert.equal(fs.statSync(providerFile(root, 'design')).mode & 0o777, 0o600);
  assert.deepEqual(readProvider(root, 'design'), { executor: 'codex', model: 'gpt-5', base_url: 'https://a', auth: 'x-api-key', key: 'k' });
});

test('a provider stored for opencode says it is not injected (the answer and the node record)', async () => {
  // ① the interface: the save's answer names it
  const root = workspace({ executor: 'opencode' });
  const server = createServer({ rootDir: root, scheduler: false, detect: async () => ({}) });
  const port = await listen(server);
  try {
    const oc = await call(port, 'POST', '/node-provider', { node: 'design', flow: 'flows/p.yaml', executor: 'opencode', base_url: 'https://example.invalid/oc', auth: 'bearer', key: KEY });
    assert.equal(oc.status, 200, oc.text);
    assert.equal(oc.json.injected, false);
    assert.match(oc.json.note, /not injected/);
    assert.ok(!oc.text.includes(KEY), 'no key in the answer');
    // a provider for claude carries no such flag: it IS injected
    const cl = await call(port, 'POST', '/node-provider', { node: 'design', flow: 'flows/p.yaml', executor: 'claude-code', base_url: 'https://example.invalid', auth: 'bearer', key: KEY });
    assert.equal(cl.status, 200, cl.text);
    assert.equal(cl.json.injected, undefined);
  } finally {
    server.close();
  }
  // ② the run: the same file is stored, but this node's record says it was not used
  writeProvider(root, 'design', { executor: 'opencode', base_url: 'https://example.invalid/oc', auth: 'bearer', key: KEY });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  namedBin(binDir, 'fake-exec', runtimeBody({ mark: 'ok' }));
  const res = run(root, 'p5', { FORGE_RUNTIME_BIN: path.join(binDir, 'fake-exec') });
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p5', 'events.jsonl')).events;
  const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload.error ?? ''));
  assert.equal(end.payload.submit.runtime.provider, 'not used: opencode needs a config file, not an environment switch');
});

test('parseOpencodeModels keeps exactly the opencode/<name> lines', () => {
  const out = '   \nopencode/a-free\nopencode/b\nbanner line\nopencode/a-free\n';
  assert.deepEqual(parseOpencodeModels(out), ['opencode/a-free', 'opencode/b']);
  assert.deepEqual(parseOpencodeModels(''), []);
});

test('detectRuntimes: missing binaries are undetected; opencode models come from `opencode models`', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-detect-'));
  const script = (name, body) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const oc = script('opencode', 'if [ "$1" = "--version" ]; then echo "fake-opencode 9.9"; else printf "opencode/one-free\\nopencode/two\\n"; fi');
  const cl = script('claude', 'echo "9.9.9 (fake claude)"');
  const paths = { opencode: oc, 'claude-code': cl, codex: path.join(dir, 'not-there') };
  const r = await detectRuntimes({ paths, cwd: dir, home: dir, env: { ...process.env, PATH: dir } });
  assert.deepEqual(Object.keys(r).sort(), Object.keys(EXECUTOR_BINARIES).sort());
  assert.equal(r.opencode.detected, true);
  assert.equal(r.opencode.version, 'fake-opencode 9.9');
  assert.deepEqual(r.opencode.models, ['opencode/one-free', 'opencode/two']);
  assert.equal(r['claude-code'].detected, true);
  assert.equal(r['claude-code'].models, null);
  assert.equal(r.codex.detected, false);
  assert.match(r.codex.error, /not installed/);
  // localClaudeModels reads only the mapping's names
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ model: { 'free-model[1m]': 'x' } }));
  assert.deepEqual(localClaudeModels(dir), ['free-model[1m]']);
});

// ---- the canvas routes -------------------------------------------------------
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function call(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('GET /runtime-info: an undetected executor is listed as undetected; per-node providers never carry the key', async () => {
  const root = workspace({ executor: 'claude-code' });
  const detect = async () => ({
    opencode: { executor: 'opencode', detected: true, version: 'x', models: ['opencode/a'] },
    'claude-code': { executor: 'claude-code', detected: true, version: 'y', models: null },
    codex: { executor: 'codex', detected: false, models: null, error: 'not installed (not on PATH)' },
  });
  writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://example.invalid', auth: 'bearer', key: KEY });
  const server = createServer({ rootDir: root, scheduler: false, detect });
  const port = await listen(server);
  try {
    const r = await call(port, 'GET', '/runtime-info?flow=flows/p.yaml');
    assert.equal(r.status, 200);
    assert.equal(r.json.executors.codex.detected, false);
    assert.deepEqual(r.json.executors.opencode.models, ['opencode/a']);
    assert.deepEqual(r.json.nodes, [{ node: 'design', executor: 'claude-code', from: 'node.runtime', model: null, provider: { configured: true, executor: 'claude-code', base_url: 'https://example.invalid', auth: 'bearer', model: undefined } }].map((n) => JSON.parse(JSON.stringify(n))));
    assert.ok(!r.text.includes(KEY), 'no key in /runtime-info');
    const plain = await call(port, 'GET', '/runtime-info');
    assert.equal(plain.json.nodes, undefined);
    const missing = await call(port, 'GET', '/runtime-info?flow=flows/nope.yaml');
    assert.match(missing.json.flowMissing, /existing/);
  } finally {
    server.close();
  }
});

test('POST/DELETE /node-provider: only an agent node of the named flow, key never echoed', async () => {
  const root = workspace({ executor: 'opencode' });
  const server = createServer({ rootDir: root, scheduler: false, detect: async () => ({}) });
  const port = await listen(server);
  try {
    const ok = await call(port, 'POST', '/node-provider', { node: 'design', flow: 'flows/p.yaml', executor: 'claude-code', base_url: 'https://example.invalid', auth: 'bearer', key: KEY });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.json, { node: 'design', configured: true, executor: 'claude-code', base_url: 'https://example.invalid', auth: 'bearer' });
    assert.ok(!ok.text.includes(KEY), 'the answer never echoes the key');
    assert.equal(fs.statSync(path.join(root, '.forge', 'credentials', 'design.json')).mode & 0o777, 0o600);
    const st = await call(port, 'GET', '/node-provider?node=design');
    assert.deepEqual(st.json, { node: 'design', configured: true, executor: 'claude-code', base_url: 'https://example.invalid', auth: 'bearer' });
    assert.ok(!st.text.includes(KEY));
    // a plain node and a node of another flow are refused
    const plain = await call(port, 'POST', '/node-provider', { node: 'start', flow: 'flows/p.yaml', executor: 'claude-code', base_url: 'https://a', auth: 'bearer', key: 'k' });
    assert.equal(plain.status, 400);
    assert.deepEqual(plain.json.nodes, ['design']);
    const other = await call(port, 'POST', '/node-provider', { node: 'ghost', flow: 'flows/p.yaml', executor: 'claude-code', base_url: 'https://a', auth: 'bearer', key: 'k' });
    assert.equal(other.status, 400);
    const badPath = await call(port, 'POST', '/node-provider', { node: 'design', flow: '../etc/passwd', executor: 'claude-code', base_url: 'https://a', auth: 'bearer', key: 'k' });
    assert.equal(badPath.status, 400);
    const badField = await call(port, 'POST', '/node-provider', { node: 'design', flow: 'flows/p.yaml', executor: 'claude-code', base_url: 'https://a', auth: 'nope', key: 'k' });
    assert.equal(badField.status, 400);
    assert.match(badField.json.errors[0].fix.action, /auth/);
    const del = await call(port, 'DELETE', '/node-provider?node=design');
    assert.deepEqual(del.json, { node: 'design', configured: false });
    assert.equal(fs.existsSync(path.join(root, '.forge', 'credentials', 'design.json')), false);
  } finally {
    server.close();
  }
});

// (The test runner may hand back this callback's return value; it is a promise of
// nothing, never the engine's own result, so the assertion runs inside it.)
test('runDesign hands a task provider to the program it starts (between the clean env and the CLI)', async (t) => {
  const outerVals = process.env.FORGE_INJECTED_VALUES;
  t.after(() => {
    // #70: the key travels to the adapter (and its scrub list) through the task book
    // and FORGE_INJECTED_VALUES; inside one process, restore the outer value.
    if (outerVals === undefined) delete process.env.FORGE_INJECTED_VALUES; else process.env.FORGE_INJECTED_VALUES = outerVals;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-design-prov-'));
  // #70: the orchestrator hands the adapter the binary it resolved; this script is
  // the stage's program: it probes `--version`, writes plan.md, answers, and says
  // which endpoint it saw — the one the task's provider names.
  const bin = path.join(dir, 'fake.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${[
    "const fs = require('fs');",
    "if (process.argv[2] === '--version') { console.log('fake 1'); process.exit(0); }",
    "fs.writeFileSync('plan.md', '# Plan\\n\\nok\\n');",
    "process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'base=' + (process.env.ANTHROPIC_BASE_URL || 'none') } }) + String.fromCharCode(10));",
  ].join('\n')}\n`, { mode: 0o755 });
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const submit = await runDesign({ binary: bin, task: { v: 1, stage: 'design', executor: 'fake', prompt: 'do it', project_dir: dir, run_id: 'prov1', provider: { ANTHROPIC_BASE_URL: 'https://example.invalid' } }, runDir, resolveOnTimeout: () => {}, timeoutS: 20 });
  assert.match(submit.summary, /base=https:\/\/example\.invalid/);
});

test('#72: a binary named by PATH runs as the file PATH names, and keeps its dialect', () => {
  // The #72 report: a node whose executor is claude-code ended "could not start: ENOENT"
  // although `claude` is installed (a PATH entry outside /usr/bin). A script named
  // `claude` in a PATH directory stands in for the CLI; the run names it by path.
  const root = workspace({ executor: 'claude-code' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  const body = [
    "if (process.argv[2] === '--version') { console.log('9.9.9 (fake claude)'); process.exit(0); }",
    "const fs = require('fs');",
    "fs.writeFileSync('plan.md', '# Plan\\n\\nwrote it\\n');",
    "process.stdout.write(JSON.stringify({ type: 'result', result: 'wrote plan' }) + String.fromCharCode(10));",
  ].join('\n');
  namedBin(binDir, 'claude', body);
  // FORGE_RUNTIME_BIN carries PATHS only (a name there is the executor, not a file).
  const res = run(root, 'p7', withPath(binDir, { FORGE_RUNTIME_BIN: path.join(binDir, 'claude') }));
  assert.equal(res.status, 0, res.stderr);
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p7', 'events.jsonl')).events;
  const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload.error ?? ''));
  assert.equal(end.payload.submit.runtime.version, '9.9.9 (fake claude)', 'the probe asked the file PATH names');
  // and the dialect stayed claude's: a single `result` document was read as the answer
  assert.match(JSON.stringify(end.payload.submit), /wrote plan/);
});

// #72: the prompt reaches the program the adapter starts. The run's own prompt lives
// in the task book; a prompt that never arrives is a run with nothing to do (claude's
// `--print` with an empty stdin answers nothing) — so a whole prompt must be on the
// runtime's stdin, starting with the executor's fixed prefix and carrying the request.
test('#72: the runtime gets the prompt on stdin (a whole one), not an empty pipe', () => {
  const root = workspace({ executor: 'claude-code' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  // a claude-shaped fake: says what version it is, reads its stdin to EOF, writes
  // plan.md and answers with the first line of what it got (one JSON document)
  const body = [
    "if (process.argv[2] === '--version') { console.log('2.1.335 (fake claude)'); process.exit(0); }",
    "let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => {",
    "  require('fs').writeFileSync('plan.md', '# plan by the fake claude\\n');",
    "  process.stdout.write(JSON.stringify({ type: 'result', result: 'got ' + input.length + ' bytes | ' + input.split(String.fromCharCode(10)).find((l) => l.trim()) }) + String.fromCharCode(10));",
    "});",
  ].join('\n');
  namedBin(binDir, 'claude', body);
  const res = run(root, 'p8', withPath(binDir, { FORGE_RUNTIME_BIN: path.join(binDir, 'claude') }));
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p8', 'events.jsonl')).events;
  const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.ok(end, res.stderr);
  const submit = end.payload.submit;
  assert.ok(submit, JSON.stringify(end.payload.error ?? {}));
  assert.equal(submit.status, 'ok');
  // the answer is the fake's sentence about the prompt it received
  const m = /got (\d+) bytes \| (.*)$/.exec(submit.summary ?? '');
  assert.ok(m, submit.summary);
  assert.ok(Number(m[1]) > 500, `the prompt arrived whole (${m[1]} bytes)`);
  // it starts with the executor's fixed prefix (prompts/claude-code.md up to its first slot)
  const prefixFile = fs.readFileSync(path.join(REPO, 'prompts', 'claude-code.md'), 'utf8');
  const cut = /\$[A-Z_]+/.exec(prefixFile)?.index ?? prefixFile.length;
  const fixed = prefixFile.slice(0, cut).split('\n').find((l) => l.trim());
  assert.ok(m[2].includes(fixed.trim()), `the prompt opens with the prefix line: ${m[2]}`);
});

test('#72: a pinned claude binary on an opencode node gets claude\'s prefix, flag by flag with the argv that runs', () => {
  // The node names no executor: it resolves to the AgentSpec's runner (opencode). The
  // pin is a program named `claude`. Prefix and argv must follow the PROGRAM (claude) —
  // before this fix the prefix was opencode's while the argv was claude's, and a real
  // claude answered without writing a file (员工一号's run on #124).
  const root = workspace({ executor: null });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  const body = [
    "if (process.argv[2] === '--version') { console.log('2.1.335 (fake claude)'); process.exit(0); }",
    "let input = '';",
    "const argv = process.argv.slice(2).join(' ');",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => {",
    "  require('fs').writeFileSync('plan.md', '# plan\\n');",
    // one JSON document; the headers of the prompt it got (the first three `[AgentForge …]` lines)
    "  const heads = input.split(String.fromCharCode(10)).filter((l) => l.includes('AgentForge runtime prefix')).slice(0, 3).join(' / ');",
    "  process.stdout.write(JSON.stringify({ type: 'result', result: 'argv=' + argv + ' | prefixes=' + heads }) + String.fromCharCode(10));",
    "});",
  ].join('\n');
  namedBin(binDir, 'claude', body);
  const res = run(root, 'p9', withPath(binDir, { FORGE_RUNTIME_BIN: path.join(binDir, 'claude') }));
  const ev = readEvents(path.join(root, '.forge', 'runs', 'p9', 'events.jsonl')).events;
  const end = ev.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.ok(end, res.stderr);
  const submit = end.payload.submit;
  assert.ok(submit, JSON.stringify(end.payload.error ?? {}));
  const m = /argv=(.*?) \| prefixes=(.*)$/.exec(submit.summary ?? '');
  assert.ok(m, submit.summary);
  assert.match(m[1], /-p --output-format json/, "claude's argv");
  // the prompt starts with claude's fixed prefix and never carries opencode's
  assert.ok(m[2].startsWith('[AgentForge runtime prefix: claude-code]'), `claude's prefix first: ${m[2]}`);
  assert.ok(!m[2].includes('[AgentForge runtime prefix: opencode]'), `not opencode's prefix: ${m[2]}`);
});

test('#72: FORGE_RUNTIME_TRACE=1 records what the runtime was spawned with, key values masked', () => {
  const root = workspace({ executor: 'claude-code' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  namedBin(binDir, 'claude', runtimeBody({ mark: 'ok' }));
  writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://example.invalid/api', auth: 'bearer', key: KEY });
  // a `claude` name gives claude's argv; the run itself may end without a plan, which
  // is not what this test reads
  const res = run(root, 'p10', { FORGE_RUNTIME_BIN: path.join(binDir, 'claude'), FORGE_RUNTIME_TRACE: '1', ANTHROPIC_API_KEY: KEY });
  assert.ok([0, 1].includes(res.status), res.stderr);
  const trace = JSON.parse(fs.readFileSync(path.join(root, '.forge/runs', 'p10', 'node', 'design@1', '.forge-runtime-trace.json'), 'utf8'));
  assert.ok(Array.isArray(trace.argv) && trace.argv.includes('--output-format'));
  // the FORGE_* names this process was started with are the ones the runtime never sees
  const forgeNames = Object.keys({ FORGE_ROOT: 1, FORGE_FAKE: 1, FORGE_RUNTIME_BIN: 1, FORGE_RUNTIME_TRACE: 1, ...{ FORGE_TASK_BOOK: 1 } });
  assert.ok(trace.removed.includes('FORGE_TASK_BOOK'), trace.removed.join(','));
  assert.ok(!trace.removed.some((k) => !k.startsWith('FORGE_')), 'only the harness names are removed');
  void forgeNames;
  assert.ok(!JSON.stringify(trace).includes(KEY), 'no key value in the trace');
  assert.equal(trace.env.HOME, process.env.HOME);
});

test('#72: the directive names the file by the name the node was given (no doubled directory)', async () => {
  // 员工一号's real run: the last line of the prompt said
  // `.forge/runs/<id>/node/design@1/.forge/runs/<id>/node/design@1/plan.md` — a path that
  // cannot be written (ENOENT), so a model that follows it writes nothing (and a model
  // that does not follow it would break the node's contract).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prompt-dir-'));
  const bin = path.join(dir, 'fake.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${[
    "const fs = require('fs');",
    "if (process.argv[2] === '--version') { console.log('fake 1'); process.exit(0); }",
    // the whole prompt, saved by the runtime; a plan, so the run itself is fine
    "let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => { fs.writeFileSync(process.env.PROMPT_DUMP, input); fs.writeFileSync('plan.md', '# p\\n'); process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'ok' } }) + String.fromCharCode(10)); });",
  ].join('\n')}\n`, { mode: 0o755 });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prompt-run-'));
  const dump = path.join(dir, 'prompt.txt');
  const nodeDir = path.join(runDir, 'node', 'design@1');
  fs.mkdirSync(nodeDir, { recursive: true });
  // the orchestrator's own directive (buildPrompt), with the absolute node_dir it hands
  const task = { v: 1, run_id: 'pd1', stage: 'design', iteration: 1, doc: null, request: 'write a plan', node_dir: nodeDir, project_dir: dir };
  const old = process.env.PROMPT_DUMP;
  process.env.PROMPT_DUMP = dump;
  try {
    await runDesign({ binary: bin, task, runDir, timeoutS: 20 });
  } finally {
    if (old === undefined) delete process.env.PROMPT_DUMP; else process.env.PROMPT_DUMP = old;
  }
  const prompt = fs.readFileSync(dump, 'utf8');
  const occurrences = prompt.split(nodeDir).length - 1;
  assert.equal(occurrences, 1, `the node dir is named once: ${prompt}`);
  assert.ok(prompt.includes(`${nodeDir}/plan.md`), prompt);
  assert.ok(!prompt.includes(`${nodeDir}/${nodeDir}`), 'no doubled path');
});

test('#72: the trace and the prompt dump are written only when asked, and the trace never carries a key', () => {
  const root = workspace({ executor: 'claude-code' });
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fakebin-'));
  namedBin(binDir, 'claude', runtimeBody({ mark: 'ok' }));
  writeProvider(root, 'design', { executor: 'claude-code', base_url: 'https://example.invalid/api', auth: 'bearer', key: KEY });
  const dirOf = (runId) => path.join(root, '.forge', 'runs', runId, 'node', 'design@1');
  const traceOf = (runId) => path.join(dirOf(runId), '.forge-runtime-trace.json');
  const dumpOf = (runId) => path.join(dirOf(runId), '.forge-runtime-prompt.txt');
  // off: neither file
  const off = run(root, 'e0', { FORGE_RUNTIME_BIN: path.join(binDir, 'claude'), ANTHROPIC_API_KEY: KEY });
  void off;
  assert.equal(fs.existsSync(traceOf('e0')), false, 'no trace unless asked');
  assert.equal(fs.existsSync(dumpOf('e0')), false, 'no prompt dump unless asked');
  // on: both, under .forge/runs/<id>/, and no key value in either
  const on = run(root, 'e1', { FORGE_RUNTIME_BIN: path.join(binDir, 'claude'), FORGE_RUNTIME_TRACE: '1', ANTHROPIC_API_KEY: KEY });
  void on;
  assert.ok(fs.existsSync(traceOf('e1')), 'trace written when asked');
  const trace = fs.readFileSync(traceOf('e1'), 'utf8');
  assert.ok(!trace.includes(KEY), 'no key value in the trace');
  assert.ok('env' in JSON.parse(trace));
  // a prompt dump path outside the run dir is used when the variable names one
  const dumpPath = path.join(root, 'outside-prompt.txt');
  run(root, 'e2', { FORGE_RUNTIME_BIN: path.join(binDir, 'claude'), FORGE_RUNTIME_PROMPT_DUMP: dumpPath });
  assert.ok(fs.existsSync(dumpPath), 'the named dump path is used');
  assert.match(fs.readFileSync(dumpPath, 'utf8'), /AgentForge runtime prefix/);
});

test('#72: a binary NAME is not a file — runDesign resolves it on PATH, never spawns it as given', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-name-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  // a program named `fake-claude` that answers a version and leaves a marker
  const marker = path.join(dir, 'ran');
  const body = [
    "const fs = require('fs');",
    "fs.writeFileSync(process.env.MARKER, 'ran');",
    "if (process.argv[2] === '--version') { console.log('fake 7.0'); process.exit(0); }",
    "fs.writeFileSync('plan.md', '# p');",
    "process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'ok' } }) + String.fromCharCode(10));",
  ].join('\n');
  fs.writeFileSync(path.join(binDir, 'fake-claude'), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-name-run-'));
  const oldPath = process.env.PATH;
  const oldMarker = process.env.MARKER;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  process.env.MARKER = marker;
  try {
    // the name alone (a task book's `runtime_bin` on a machine where PATH has it)
    const submit = await runDesign({ binary: 'fake-claude', task: { v: 1, run_id: 'n1', stage: 'design', executor: 'fake', prompt: 'x', project_dir: dir, node_dir: runDir }, runDir, timeoutS: 20 });
    assert.equal(submit.status, 'ok', JSON.stringify(submit));
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran', 'the file PATH names ran');
    assert.equal(submit.runtime.version, 'fake 7.0');
    assert.equal(submit.runtime.program, path.join(binDir, 'fake-claude'), 'the resolved file is what ran');
  } finally {
    process.env.PATH = oldPath;
    if (oldMarker === undefined) delete process.env.MARKER; else process.env.MARKER = oldMarker;
  }
});
