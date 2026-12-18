// #43 ② `--strict-start`: the transition period's E_START_REQUIRED warning becomes
// the block it will always be. The switch is `forge validate --strict-start`, `forge
// run --strict-start`, `forge serve --strict-start` / FORGE_STRICT_START=1, and
// `createServer({strictStart})` — independent of `allowRun`. Without it nothing
// changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createServer } from '../src/serve.js';
import { applyStrictStart, strictStartFrom, validateFlow } from '../src/validate.js';
import { parseYaml } from '../src/yamlish.js';

const ROOT = new URL('..', import.meta.url).pathname;
const FORGE = path.join(ROOT, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-strict-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
    for (const f of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
return root;
}
const forge = (root, args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8' });

// A flow from before the start node: params at the top level, no start.
const LEGACY_PARAMS = `id: legacy-p
version: 1
entry: design
params:
  topic: { type: string, default: ai }
nodes:
  - id: design
    uses: block:design@1
    with:
      request: "{{params.topic}}"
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
// …and one with no params at all: the transition period says nothing about it;
// strict-start refuses it like any other flow without a start node.
const LEGACY_PLAIN = `id: legacy-x
version: 1
entry: ops
nodes:
  - id: ops
    uses: block:ops@1
edges: []
`;
const STARTED = fs.readFileSync(path.join(ROOT, 'flows', 'main.yaml'), 'utf8');

test('#43 ② strictStartFrom: the flag, the environment, and nothing else', () => {
  assert.equal(strictStartFrom(true), true);
  assert.equal(strictStartFrom(false), false);
  assert.equal(strictStartFrom(false, { FORGE_STRICT_START: '1' }), true);
  assert.equal(strictStartFrom(false, { FORGE_STRICT_START: '0' }), false);
  assert.equal(strictStartFrom(false, {}), false);
  // the same report, one severity moved, code/path/fix untouched
  const errs = [{ code: 'E_START_REQUIRED', severity: 'warn', path: 'flows/x.yaml', fix: { action: 'add a start node' } }, { code: 'E_UNKNOWN_REF', severity: 'block', path: 'flows/x.yaml#entry' }];
  const strict = applyStrictStart(errs, true);
  assert.deepEqual(strict.map((e) => [e.code, e.severity]), [['E_START_REQUIRED', 'block'], ['E_UNKNOWN_REF', 'block']]);
  assert.deepEqual(strict[0].fix, errs[0].fix);
  assert.equal(applyStrictStart(errs, false), errs);
});

test('#43 ② strict makes every flow without a start node a block — with params or without; without strict nothing changes', () => {
  const root = project();
  for (const [name, body] of [['legacy-p.yaml', LEGACY_PARAMS], ['legacy-x.yaml', LEGACY_PLAIN], ['started.yaml', STARTED]]) {
    fs.writeFileSync(path.join(root, 'flows', name), body);
    const doc = parseYaml(body);
    const plain = validateFlow(doc, { file: `flows/${name}`, p0: false, projectDir: root });
    // the switch is ONE switch: the validator reads it directly (so the fix is the
    // one the flow needs, not a severity rewritten afterwards)
    const strict = validateFlow(doc, { file: `flows/${name}`, p0: false, projectDir: root, strictStart: true });
    if (name === 'started.yaml') {
      assert.deepEqual(plain, []);
      assert.deepEqual(strict, []);
    } else {
      assert.deepEqual(plain.map((e) => [e.code, e.severity]), name === 'legacy-p.yaml' ? [['E_START_REQUIRED', 'warn']] : [], `${name}: transition behaviour is unchanged`);
      assert.deepEqual(strict.map((e) => [e.code, e.severity]), [['E_START_REQUIRED', 'block']], `${name}: strict refuses it`);
    }
  }
});

test('#43 ② forge validate --strict-start: exit 1 with a structured block; without the flag the warning stays a warning', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'legacy-p.yaml'), LEGACY_PARAMS);
  fs.writeFileSync(path.join(root, 'flows', 'legacy-x.yaml'), LEGACY_PLAIN);
  fs.writeFileSync(path.join(root, 'flows', 'started.yaml'), STARTED);
  const v = (file, ...extra) => forge(root, ['validate', `flows/${file}`, '--json', ...extra]);
  const warn = v('legacy-p.yaml');
  assert.equal(warn.status, 0, warn.stdout + warn.stderr);
  assert.deepEqual(JSON.parse(warn.stdout).errors.map((e) => [e.code, e.severity]), [['E_START_REQUIRED', 'warn']]);
  for (const f of ['legacy-p.yaml', 'legacy-x.yaml']) {
    const r = v(f, '--strict-start');
    assert.equal(r.status, 1, `${f}: ${r.stdout}${r.stderr}`);
    const body = JSON.parse(r.stdout);
    assert.deepEqual(body.errors.map((e) => [e.code, e.severity]), [['E_START_REQUIRED', 'block']], f);
    assert.match(body.errors[0].fix.action, /type: start/);
  }
  const ok = v('started.yaml', '--strict-start');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { errors: [] });
  // the environment says the same as the flag
  const env = spawnSync(process.execPath, [FORGE, 'validate', 'flows/legacy-x.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_STRICT_START: '1' }, encoding: 'utf8' });
  assert.equal(env.status, 1);
  assert.equal(JSON.parse(env.stdout).errors[0].severity, 'block');
});

test('#43 ② forge run --strict-start refuses before any event; without it the legacy flow still runs with its warning', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'legacy-x.yaml'), LEGACY_PLAIN);
  fs.writeFileSync(path.join(root, 'flows', 'started.yaml'), STARTED);
  const strict = forge(root, ['run', '--run', 's1', '--flow', 'flows/legacy-x.yaml', '--strict-start']);
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  assert.match(strict.stdout + strict.stderr, /E_START_REQUIRED/);
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 's1', 'events.jsonl')), 'nothing was written for the refused run');
  const lax = forge(root, ['run', '--run', 'l1', '--flow', 'flows/legacy-x.yaml']);
  assert.equal(lax.status, 0, lax.stdout + lax.stderr);
  assert.match(lax.stderr, /warn: E_START_REQUIRED/);
  const ok = forge(root, ['run', '--run', 'g1', '--flow', 'flows/started.yaml', '--strict-start']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.doesNotMatch(ok.stderr, /E_START_REQUIRED/);
});

// The server side: /validate follows the switch, POST /run answers 400 (an invalid
// input, not a conflict), and the schedule tick skips the flow without recording it.
function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}
function request(port, { method = 'GET', p = '/', body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data ?? undefined);
  });
}

test('#43 ② serve --strict-start: /validate reports the block, POST /run is 400 E_START_REQUIRED, a started flow runs', async () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'legacy-x.yaml'), LEGACY_PLAIN);
  fs.writeFileSync(path.join(root, 'flows', 'started.yaml'), STARTED);
  for (const strictStart of [true, false]) {
    const server = createServer({ rootDir: root, allowRun: true, strictStart, scheduler: false });
    const port = await listen(server);
    try {
      const val = await request(port, { method: 'POST', p: '/validate', body: { flow: LEGACY_PLAIN, path: 'flows/legacy-x.yaml' } });
      // the route answers 200 with the report (its status never changed with
      // severity); `POST /run` is where a block is refused (400, below).
      assert.equal(val.status, 200);
      // (the transition period only reports the flows that used to carry a
      // flow-level config; this one has none, so without the switch it is silent —
      // the same as `forge validate` says)
      assert.deepEqual(val.body.errors.map((e) => [e.code, e.severity]), strictStart ? [['E_START_REQUIRED', 'block']] : []);
      const run = await request(port, { method: 'POST', p: '/run', body: { flowPath: 'flows/legacy-x.yaml' } });
      if (strictStart) {
        assert.equal(run.status, 400);
        assert.equal(run.body.errors[0].code, 'E_START_REQUIRED');
      } else {
        assert.equal(run.status, 200, JSON.stringify(run.body));
      }
      const good = await request(port, { method: 'POST', p: '/run', body: { flowPath: 'flows/started.yaml' } });
      assert.equal(good.status, 200, JSON.stringify(good.body));
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  }
});

test('#43 ② the schedule tick under strict-start skips a flow without a start node and does not record the minute', async () => {
  const root = project();
  // a flow with a schedule trigger but no start node (the transition form)
  fs.writeFileSync(path.join(root, 'flows', 'sched-legacy.yaml'), `id: sched-legacy\nversion: 1\nentry: ops\ntriggers:\n  - { type: schedule, cron: "0 8 * * *", params: {} }\nnodes:\n  - id: ops\n    uses: block:ops@1\nedges: []\n`);
  const { startScheduler } = await import('../src/serve.js');
  const { readLastFired } = await import('../src/triggers.js');
  for (const strictStart of [true, false]) {
    let clock = new Date(2026, 11, 4, 7, 59, 40).getTime();
    const started = [];
    const tick = startScheduler({ rootDir: root, now: () => clock, startRun: (a) => { started.push(a); return Promise.resolve({ exitCode: 0 }); }, strictStart });
    await tick();
    clock += 20000; // 08:00:00
    const t = await tick();
    if (strictStart) {
      assert.equal(t.starts.length, 0);
      assert.ok(t.held.some((h) => h.reason === 'E_START_REQUIRED'));
      assert.equal(readLastFired(root, 'flows/sched-legacy.yaml#0'), null, 'a skipped minute is not a fired minute');
    } else {
      assert.equal(t.starts.length, 1, 'the transition period still schedules it');
    }
    fs.rmSync(path.join(root, '.forge', 'schedule'), { recursive: true, force: true });
  }
});
