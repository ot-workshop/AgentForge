// #90 (shangxinha「都做」, 员工一号's 口径): the canvas can run with REAL executors — each
// node's own model, which may cost money or use a credential on this machine. Two
// choices on the bar (演示 / 真执行器), default 演示; `/run` takes `executor: "real"` and
// refuses it with 403 on a server not started with REAL_RUN=1 (never a silent
// fallback to the fake executor).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/serve.js';

const REPO = new URL('..', import.meta.url).pathname;

// one agent node with an executor of its own; 'real' runs its program, 'demo' the fake
function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-90-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'one.yaml'), `id: one-90
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      goal: { type: string, default: "a thing" }
  - id: design
    uses: block:design@1
    # a real agent node: each node's own executor (never the machine's real claude in
    # this test — the test server's env pins the node's program, see workspace())
    runtime: { executor: opencode, timeout_s: 30 }
    with:
      request: "{{params.goal}}"
edges:
  - { from: start, to: design }
`);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-90-bin-'));
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}');
  // a flow with no agent node: start → archive (a script would need PATH programs)
  fs.writeFileSync(path.join(root, 'flows', 'empty.yaml'), `id: empty-90
version: 1
entry: start
nodes:
  - id: start
    type: start
  - id: done
    type: archive
    include: ["**/*.nothing"]
edges:
  - { from: start, to: done }
`);
  const bin = path.join(binDir, 'fake.js');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('real-exec 9.9'); process.exit(0); }",
    "const fs = require('fs');",
    "fs.appendFileSync(process.env.MARKER || '/dev/null', JSON.stringify({ program: process.argv[1], argv: process.argv.slice(2) }) + '\\n');",
    "fs.writeFileSync('plan.md', '# a real plan\\n');",
    "console.log(JSON.stringify({ type: 'text', part: { text: 'wrote plan.md' } }));",
    '',
  ].join('\n'), { mode: 0o755 });
  // #90: the node's program — a fixture that exists ONLY on this test's PATH (no
  // `claude`, no `opencode`): it writes a marker with its own argv, so the test can
  // say which program ran, and nothing on this machine's PATH is involved.
  for (const n of ['fixture-exec']) fs.symlinkSync(bin, path.join(binDir, n));
  return {
    root,
    bin,
    binDir,
    env: { PATH: `${binDir}${path.delimiter}/usr/sbin:/usr/bin:/sbin:/bin`, HOME: root, MARKER: path.join(root, 'programs-ran.jsonl') },
  };
}

// a flow with a node of its own executor: the per-node program is the test's fixture
// (the CLI's `--agent-bin <stage>=<path>`; the server takes the same as FORGE_AGENT_BIN)
function ownExecutorWorkspace() {
  const w = workspace();
  fs.writeFileSync(path.join(w.root, 'flows', 'one.yaml'), `id: one-90
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      goal: { type: string, default: "a thing" }
  - id: design
    uses: block:design@1
    runtime: { executor: opencode, timeout_s: 30 }
    with:
      request: "{{params.goal}}"
edges:
  - { from: start, to: design }
`);
  for (const n of ['opencode']) fs.symlinkSync(w.bin, path.join(w.binDir, n));
  // the server's PATH is the machine's (no fixture under a real executor's name);
  // the node's program is the fixture, pinned per node
  const env = { PATH: `/usr/sbin:/usr/bin:/sbin:/bin`, HOME: w.root, FORGE_AGENT_BIN: `design=${w.bin}` };
  return { ...w, agentBinEnv: env };
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const post = (port, p, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
    let s = '';
    res.on('data', (c) => (s += c));
    res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, body: json, text: s }); });
  });
  req.on('error', reject);
  req.end(data);
});
const close = (server) => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
const startEvent = (root, id) => fs.readFileSync(path.join(root, '.forge', 'runs', id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'run.start');
const endEvent = (root, id) => fs.readFileSync(path.join(root, '.forge', 'runs', id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'run.end');

test('#90 no executor (or "demo"): the run is the demo executor and says so', async () => {
  // The demo path itself (the fake runner's answers) is `runLinear(fake: 'ok')` — covered
  // by every canvas-run test; here the contract is what a demo RUN records and which
  // program could possibly start: none of this machine's executors. (A #79 node whose
  // agent names a program runs it even for `fake: 'ok'` — that predates #90 and is not
  // changed here, so this test uses a flow without such a node.)
  const { root } = workspace();
  const env = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: root };
  const server = createServer({ rootDir: root, scheduler: false, allowRun: true, env });
  const port = await listen(server);
  try {
    for (const [i, extra] of [[1, {}], [2, { executor: 'demo' }]]) {
      const r = await post(port, '/run', { flowPath: 'flows/empty.yaml', params: {}, ...extra });
      assert.equal(r.status, 200, r.text);
      const start = startEvent(root, r.body.run_id);
      assert.equal(start.payload.fake, 'ok', `run ${i}: the fake runner`);
      assert.equal(start.payload.executor, 'demo', `run ${i}: the record says demo`);
    }
  } finally { await close(server); }
});

test('#90 "real" on a server without REAL_RUN=1: 403 saying so — never a silent demo run', async () => {
  const { root, env } = workspace();
  const server = createServer({ rootDir: root, scheduler: false, allowRun: true, env });
  const port = await listen(server);
  try {
    const r = await post(port, '/run', { flowPath: 'flows/one.yaml', params: {}, executor: 'real' });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.errors[0].code, 'E_REAL_RUN_DISABLED');
    assert.match(r.body.errors[0].fix.action, /REAL_RUN=1/);
    assert.equal(fs.existsSync(path.join(root, '.forge', 'runs')), false, 'nothing ran');
  } finally { await close(server); }
});

test('#90 an unknown executor value is a 400; "real" with REAL_RUN=1 runs the node\'s own program', async () => {
  const { root, env, bin, agentBinEnv } = ownExecutorWorkspace();
  const realProcs = () => {
    const out = execSync('ps -eo args 2>/dev/null || true', { encoding: 'utf8' });
    return out.split('\n').filter((l) => /(\.local\/bin\/claude|\/usr\/bin\/opencode|\/usr\/bin\/claude)/.test(l) && !/ps -eo/.test(l)).length;
  };
  const server = createServer({ rootDir: root, scheduler: false, allowRun: true, env: { ...agentBinEnv, REAL_RUN: '1' } });
  const port = await listen(server);
  try {
    const bad = await post(port, '/run', { flowPath: 'flows/one.yaml', params: {}, executor: 'fake' });
    assert.equal(bad.status, 400, bad.text);
    const before = realProcs();
    const r = await post(port, '/run', { flowPath: 'flows/one.yaml', params: {}, executor: 'real' });
    assert.equal(r.status, 200, r.text);
    assert.equal(realProcs(), before, 'this machine\'s claude/opencode did not start');
    const start = startEvent(root, r.body.run_id);
    assert.equal(start.payload.fake, null, 'a real run says so in run.start');
    assert.equal(start.payload.executor, 'real', 'and which executor it asked for');
    const end = endEvent(root, r.body.run_id);
    assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload.error ?? null));
    const evs = fs.readFileSync(path.join(root, '.forge', 'runs', r.body.run_id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const design = evs.find((e) => e.type === 'stage.end' && e.stage === 'design');
    assert.equal(design.payload.submit.runtime.version, 'real-exec 9.9', 'the node ran its own program');
    assert.equal(design.payload.submit.runtime.program, bin, 'the record names the program (the fixture, not this machine\'s claude)');
    // the fixture is the program that ran (the marker rides in the node's environment)
    const marker = path.join(root, 'programs-ran.jsonl');
    if (fs.existsSync(marker)) {
      const ran = fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      for (const x of ran) assert.equal(x.program, bin);
    }
    // and this machine's claude was not involved: the record's program is the fixture
    assert.match(design.payload.submit.runtime.program, /forge-90-bin-/);
    assert.doesNotMatch(design.payload.submit.runtime.program, /\.local\/bin\/claude|\/usr\/bin\/opencode/);
    void env;
  } finally { await close(server); }
});

test('#90 the page: the bar offers 演示 and 真执行器 (real marked), and a real choice sends executor "real" after one confirm', () => {
  const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /<select id="run-executor"/);
  assert.match(html, /value="demo" selected>演示/);
  assert.match(html, /value="real">真执行器/);
  assert.match(html, /id="run-real-note"[^>]*>这次会用真模型/);
  const js = fs.readFileSync(new URL('../ui/canvas.js', import.meta.url), 'utf8');
  assert.match(js, /export function runExecutorChoice/);
  assert.match(js, /window\.confirm\('这次会用真模型/);
  assert.match(js, /executor: 'real'/);
});
