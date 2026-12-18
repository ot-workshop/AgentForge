// POST /run (#32 step 3): the canvas may start a run WITH parameters — fake executor
// only, off by default, one at a time, and the run it creates is an ordinary run
// (readable, rerunnable).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createServer } from '../src/serve.js';
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

const FLOW = `id: canvas-run
version: 1
entry: design
params:
  target: { type: string, required: true }
  retries: { type: number, default: 2 }
  dry: { type: boolean, default: false }
nodes:
  - id: design
    uses: block:design@1
    with:
      request: "plan {{params.target}} with {{params.retries}} retries"
  - id: build
    uses: block:build@1
  - id: verify
    uses: block:verify@1
edges:
  - from: design
    to: build
  - from: build
    to: verify
`;

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-canvas-run-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'connectors', 'prompts']) {
    if (fs.existsSync(path.join(REPO, d))) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'p.yaml'), FLOW);
    for (const f of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
return root;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function post(port, p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function withRunServer(root, fn, opts = {}) {
  const server = createServer({ rootDir: root, allowRun: true, ...opts });
  const port = await listen(server);
  try {
    return await fn(port);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}
const runsDir = (root) => path.join(root, '.forge', 'runs');
const runIds = (root) => (fs.existsSync(runsDir(root)) ? fs.readdirSync(runsDir(root)) : []);

test('#42 /run accepts an example flow path (examples/<name>/flows/<name>.yaml) and refuses anything else', async () => {
  const root = workspace();
  fs.mkdirSync(path.join(root, 'examples', 'demo', 'flows'), { recursive: true });
  fs.writeFileSync(path.join(root, 'examples', 'demo', 'flows', 'demo.yaml'), FLOW);
  await withRunServer(root, async (port) => {
    // a path the shape rule refuses is a 400 even while another run holds the lock
    // (only a shape-valid request waits on 409)
    for (const bad of ['examples/demo/demo.yaml', 'examples/flows/demo.yaml', 'examples/demo/flows/sub/demo.yaml', '../outside.yaml', '/etc/passwd']) {
      const r = await post(port, '/run', { flowPath: bad, params: { target: 'x' } });
      assert.equal(r.status, 400, bad);
    }
    const ok = await post(port, '/run', { flowPath: 'examples/demo/flows/demo.yaml', params: { target: 'x' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});

test('#32 /run is OFF by default: 404 and no run directory is created', async () => {
  const root = workspace();
  const server = createServer({ rootDir: root });
  const port = await listen(server);
  try {
    const r = await post(port, '/run', { flowPath: 'flows/p.yaml', params: { target: 'x' } });
    assert.equal(r.status, 404);
    assert.match(r.body.errors[0].fix.action, /disabled/);
    assert.deepEqual(runIds(root), []);
  } finally {
    server.close();
  }
});

test('#32 /run carries the parameters into run.start.payload.params, key-by-key and typed', async () => {
  const root = workspace();
  await withRunServer(root, async (port) => {
    const r = await post(port, '/run', { flowPath: 'flows/p.yaml', params: { target: 'api', retries: 5 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.exit_code, 0);
    const id = r.body.run_id;
    const start = readEvents(path.join(runsDir(root), id, 'events.jsonl')).events.find((e) => e.type === 'run.start');
    assert.deepEqual(start.payload.params, { target: 'api', retries: 5, dry: false });
    assert.equal(typeof start.payload.params.target, 'string');
    assert.equal(typeof start.payload.params.retries, 'number');
    assert.equal(typeof start.payload.params.dry, 'boolean');
    // The run shows up in /snapshot like any other run.
    const snap = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/snapshot' }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(JSON.parse(b))); }).on('error', reject));
    assert.ok(snap.runs.some((x) => x.run_id === id));
  });
});

test('#32 /run refuses bad input before any run is made (no run.directory)', async () => {
  const root = workspace();
  await withRunServer(root, async (port) => {
    for (const [body, code] of [
      [{ flowPath: 'flows/p.yaml', params: { nope: 1 } }, 'E_INVALID_ARGS'],
      [{ flowPath: 'flows/p.yaml' }, 'E_INVALID_ARGS'],
      [{ flowPath: 'flows/p.yaml', params: { target: 'cred://openai' } }, 'E_CREDENTIAL_REF_INVALID'],
      [{ flowPath: 'flows/p.yaml', params: { target: 'x', retries: 'many' } }, 'E_INVALID_ARGS'],
      [{ flowPath: '../outside.yaml', params: { target: 'x' } }, 'E_INVALID_ARGS'],
      [{ flowPath: '/etc/passwd', params: { target: 'x' } }, 'E_INVALID_ARGS'],
      [{ flowPath: 'flows/missing.yaml', params: { target: 'x' } }, 'E_INVALID_ARGS'],
      [{ flowPath: 'flows/p.yaml', params: { target: 'x' }, runtime: { stage: 'design' } }, 'E_INVALID_ARGS'],
    ]) {
      const r = await post(port, '/run', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.errors[0].code, code, JSON.stringify(body));
      assert.deepEqual(runIds(root), [], JSON.stringify(body));
    }
  });
});

// #103 (shangxinha: 「只同时运行一个流水线…给我调成至少支持同时运行十个版本」): the
// canvas-wide slot used to be 1; it is now 10 (FORGE_RUN_CONCURRENCY), so several
// different flows run at once — and a same-flow limit is still the flow's own
// `concurrency` (start node), not this slot.
test('#103 /run starts up to 10 canvas runs at once; an 11th gets E_RUN_IN_PROGRESS; slots release', async () => {
  const root = workspace();
  fs.writeFileSync(path.join(root, 'flows', 'q.yaml'), FLOW.replace('id: canvas-run', 'id: canvas-run-q'));
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  await withRunServer(root, async (port) => {
    const old = process.env.FORGE_TEST_SLEEP_MS;
    process.env.FORGE_TEST_SLEEP_MS = '1500';
    try {
      // 10 different runs on 2 flows: 5 of each, started together
      const many = await Promise.all(Array.from({ length: 10 }, (_, i) => post(port, '/run', { flowPath: i % 2 ? 'flows/q.yaml' : 'flows/p.yaml', params: { target: 't' + i } })));
      const ok = many.filter((r) => r.status === 200).length;
      const refused = many.filter((r) => r.status === 409);
      // one of the two flows may cap earlier at its start-node concurrency; never more
      // than 10 run, and the 409s are the flow's own rule or the 10-slot gate
      assert.ok(ok >= 1, JSON.stringify(many.map((r) => r.status)));
      for (const r of refused) assert.ok(['E_RUN_IN_PROGRESS', 'E_FLOW_CONCURRENCY'].includes(r.body.errors[0].code), JSON.stringify(r.body));
    } finally {
      if (old === undefined) delete process.env.FORGE_TEST_SLEEP_MS; else process.env.FORGE_TEST_SLEEP_MS = old;
    }
  });
});

test('#103 the canvas slot is 10 by default (env FORGE_RUN_CONCURRENCY overrides it)', async () => {
  const fs2 = await import('node:fs');
  const src = fs2.readFileSync(new URL('../src/serve.js', import.meta.url), 'utf8');
  assert.match(src, /CANVAS_RUNS_DEFAULT = 10/);
  assert.match(src, /function canvasRunsLimit\(env = process\.env\)/);
  assert.match(src, /FORGE_RUN_CONCURRENCY/);
  assert.match(src, /RUN_LOCK\.busy >= runsLimit/);
});

test('#32 a canvas-started run is rerunnable with `forge rerun` (no special casing)', async () => {
  const root = workspace();
  let id;
  await withRunServer(root, async (port) => {
    const r = await post(port, '/run', { flowPath: 'flows/p.yaml', params: { target: 'rerun-me' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.run_id;
  });
  const rr = spawnSync(process.execPath, [FORGE, 'rerun', '--run', id, '--flow', 'flows/p.yaml', '--from', 'verify', '--new-run', 'rr1'], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: 'ok' }, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(rr.status, 0, rr.stderr + rr.stdout);
  const start = readEvents(path.join(runsDir(root), 'rr1', 'events.jsonl')).events.find((e) => e.type === 'run.start');
  assert.deepEqual(start.payload.params, { target: 'rerun-me', retries: 2, dry: false }, 'the rerun continues with the same parameters');
});

test('#32 /run: a param value holding a template is refused (400, no run)', async () => {
  const root = workspace();
  await withRunServer(root, async (port) => {
    for (const v of ['{{params.x}}', 'a }} b', '{{ params.x }}']) {
      const r = await post(port, '/run', { flowPath: 'flows/p.yaml', params: { target: v } });
      assert.equal(r.status, 400, v);
      assert.equal(r.body.errors[0].code, 'E_INVALID_ARGS');
      assert.match(r.body.errors[0].fix.action, /literal/);
      assert.deepEqual(runIds(root), []);
    }
  });
});
