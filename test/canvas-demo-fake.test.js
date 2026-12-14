// #91 (shangxinha「要」): the canvas's 演示 run is the fake executor through and
// through — every agent node, whatever its spec or a per-node pin says, so a demo run
// never starts this machine's claude/opencode and never costs a model call. The real
// choice and the CLI keep #79's behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/serve.js';
import { runLinear } from '../src/run.js';

const REPO = new URL('..', import.meta.url).pathname;
// the run's program is the test's fixture: an absolute FORGE_RUNTIME_BIN is the
// highest-priority program (design.js's order — it outranks the per-node pin)
const TEST_ENV = process.env;

// a flow whose agent node's agent names a real executor (the #79 shape), and a fixture
// program that leaves a marker when it runs
function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-91-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  // the drawing agent (#83) is a real-executor agent — the node itself names none
  fs.writeFileSync(path.join(root, 'flows', 'draw.yaml'), `id: draw-91
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      goal: { type: string, default: "a cat" }
  - id: prompt
    uses: block:image-prompt@1
    with:
      request: "{{params.goal}}"
edges:
  - { from: start, to: prompt }
`);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-91-bin-'));
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}');
  const bin = path.join(binDir, 'fixture-exec');
  const marker = path.join(root, 'fixture-ran.txt');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('fixture 1.0'); process.exit(0); }",
    "const fs = require('fs');",
    `fs.appendFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
    "fs.writeFileSync('plan.md', '# plan\\n');",
    // the prompt node's executor here (the illustrator agent) is claude-code: one JSON
    // document whose `result` carries the answer line
    "console.log(JSON.stringify({ type: 'result', result: 'ok' + String.fromCharCode(10) + JSON.stringify({ outputs: { prompt: 'a cat, watercolor' } }) }));",
    '',
  ].join('\n'), { mode: 0o755 });
  return { root, bin, marker, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: root, FORGE_RUNTIME_BIN: bin } };
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const post = (port, p, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
    let s = '';
    res.on('data', (c) => (s += c));
    res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, body: json }); });
  });
  req.on('error', reject);
  req.end(data);
});
const close = (server) => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
const events = (root, id) => fs.readFileSync(path.join(root, '.forge', 'runs', id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const promptEnd = (root, id) => events(root, id).find((e) => e.type === 'stage.end' && e.stage === 'prompt');

test('#91 a demo run never runs the node\'s own program, even with a per-node pin; a real run does', async () => {
  const { root, bin, marker, env } = workspace();
  const run = (executor, extraEnv = {}) => {
    const server = createServer({ rootDir: root, scheduler: false, allowRun: true, env: { ...env, ...extraEnv } });
    return listen(server).then(async (port) => {
      try {
        // the pin (the CLI's --agent-bin, the server's FORGE_AGENT_BIN) names the fixture
        const before = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
        const r = await post(port, '/run', { flowPath: 'flows/draw.yaml', params: {}, ...(executor ? { executor } : {}) });
        const after = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
        return { r, ran: after.length > before.length };
      } finally { await close(server); }
    });
  };
  // ① demo (no field), with a per-node pin: the fixture is NOT executed
  const demo = await run(undefined, { FORGE_AGENT_BIN: `prompt=${bin}` });
  assert.equal(demo.r.status, 200);
  assert.equal(demo.ran, false, 'demo: the pinned program did not run');
  const dStart = events(root, demo.r.body.run_id).find((e) => e.type === 'run.start');
  assert.equal(dStart.payload.executor, 'demo');
  assert.equal(dStart.payload.fake, 'ok');
  const dEnd = promptEnd(root, demo.r.body.run_id);
  assert.equal(dEnd.payload.status, 'ok');
  assert.ok(!dEnd.payload.submit.runtime || dEnd.payload.submit.runtime.name !== 'claude', 'the record does not claim a real program');

  // ② real (REAL_RUN=1), same pin: the fixture DOES run, and the record names it
  const real = await run('real', { REAL_RUN: '1', FORGE_AGENT_BIN: `prompt=${bin}` });
  assert.equal(real.r.status, 200);
  assert.equal(real.ran, true, 'real: the pinned program ran');
  const rEnd = promptEnd(root, real.r.body.run_id);
  assert.equal(rEnd.payload.status, 'ok', JSON.stringify(rEnd.payload.error ?? null));
  assert.equal(rEnd.payload.submit.runtime.program, bin);
});

test('#91 the CLI keeps #79: without the switch, an agent that names a program runs it', async () => {
  const { root, bin, marker } = workspace();
  const saved = TEST_ENV.FORGE_RUNTIME_BIN;
  TEST_ENV.FORGE_RUNTIME_BIN = bin;
  try {
  // runLinear directly, no forceFake: #79's rule decides — the pinned program runs
  const res = await runLinear({
    rootDir: root,
    flowPath: path.join(root, 'flows', 'draw.yaml'),
    fake: 'ok',
    runId: 'cli-91',
    params: {},
    agentBins: { prompt: bin },
  });
  assert.equal(res.exitCode, 0, JSON.stringify(res.error ?? null));
  assert.match(fs.readFileSync(marker, 'utf8'), /ran/, 'the pinned program ran (the agent names a real executor)');
  // and with forceFake (what the canvas demo passes) it does not
  fs.rmSync(marker);
  const forced = await runLinear({
    rootDir: root,
    flowPath: path.join(root, 'flows', 'draw.yaml'),
    fake: 'ok',
    runId: 'cli-91b',
    params: {},
    agentBins: { prompt: bin },
    forceFake: true,
  });
  assert.equal(forced.exitCode, 0, JSON.stringify(forced.error ?? null));
  assert.equal(fs.existsSync(marker), false, 'forceFake: the program did not run');
  } finally {
    if (saved === undefined) delete TEST_ENV.FORGE_RUNTIME_BIN; else TEST_ENV.FORGE_RUNTIME_BIN = saved;
  }
});
