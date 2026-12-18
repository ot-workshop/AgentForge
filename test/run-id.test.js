// #85 (员工一号's test: `--run animal-html2-猫` ran, wrote `.forge/runs/animal-html2-猫`,
// and the records page then 400'd on every product). A run id is one directory name; it
// is checked BEFORE anything runs, one rule shared by the CLI, the server and the routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { validRunId, RUN_ID_RE, RUN_ID_HINT } from '../src/run-id.js';
import { validRunId as viaBundle } from '../src/bundle.js';
import { createServer } from '../src/serve.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-85-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
    for (const f of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
return root;
}
const forge = (root, args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_FAKE: '1', FORGE_ROOT: root }, encoding: 'utf8' });

test('#85 one rule: the CLI and the bundle import the same check', () => {
  assert.equal(viaBundle, validRunId, 'the bundle re-exports src/run-id.js, not its own copy');
  for (const ok of ['r1', 'animal-html2-cat', '20261208103646-06d2', 'a', 'A.b_c-1']) assert.equal(validRunId(ok), true, ok);
  for (const bad of ['animal-html2-猫', 'r 1', 'r/1', 'r\\1', '../r1', '.r1', '-r1', '', 'a'.repeat(129), 'r1\n']) assert.equal(validRunId(bad), false, JSON.stringify(bad));
  assert.match(RUN_ID_HINT, /no Chinese/);
});

test('#85 forge run --run refuses a Chinese id before anything is written; a safe id runs', () => {
  const root = workspace();
  const runsDir = path.join(root, '.forge', 'runs');
  const bad = forge(root, ['run', '--run', 'animal-html2-猫', '--flow', 'flows/main.yaml']);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout + bad.stderr, /E_INVALID_ARGS/);
  assert.match(bad.stdout + bad.stderr, /no Chinese/);
  assert.equal(fs.existsSync(runsDir) && fs.readdirSync(runsDir).length > 0, false, 'no run directory was made');
  const good = forge(root, ['run', '--run', 'animal-html2-cat', '--flow', 'flows/main.yaml']);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.ok(fs.existsSync(path.join(runsDir, 'animal-html2-cat', 'events.jsonl')));
});

test('#85 rerun --new-run and a pre-#85 Chinese directory are both refused with the same words', () => {
  const root = workspace();
  assert.equal(forge(root, ['run', '--run', 'r1', '--flow', 'flows/main.yaml']).status, 0);
  const bad = forge(root, ['rerun', '--run', 'r1', '--new-run', 'r2-猫']);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout + bad.stderr, /no Chinese/);
  assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'r2-猫')), false);
  // a directory recorded before the rule stays where it is; rerunning it says why
  fs.cpSync(path.join(root, '.forge', 'runs', 'r1'), path.join(root, '.forge', 'runs', 'animal-html2-猫'), { recursive: true });
  const old = forge(root, ['rerun', '--run', 'animal-html2-猫']);
  assert.equal(old.status, 1);
  assert.match(old.stdout + old.stderr, /E_INVALID_ARGS/);
  assert.match(old.stdout + old.stderr, /cannot be rerun/);
});

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const req = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    let s = '';
    res.on('data', (c) => (s += c));
    res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, body: json }); });
  }).on('error', reject);
});

test('#85 the routes refuse an invalid id with the same sentence — an old Chinese directory says why it cannot open', async () => {
  const root = workspace();
  assert.equal(forge(root, ['run', '--run', 'r1', '--flow', 'flows/main.yaml']).status, 0);
  fs.cpSync(path.join(root, '.forge', 'runs', 'r1'), path.join(root, '.forge', 'runs', 'animal-html2-猫'), { recursive: true });
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const id = encodeURIComponent('animal-html2-猫');
    for (const p of [`/records/run/${id}`, `/records/artifact-bundle?run=${id}`, `/records/artifact?run=${id}&path=node/design@1/plan.md`]) {
      const r = await req(port, p);
      assert.equal(r.status, 400, p);
      assert.equal(r.body.errors[0].code, 'E_INVALID_ARGS', p);
      assert.match(r.body.errors[0].fix.action, /no Chinese/, p);
    }
    const ok = await req(port, '/records/run/r1');
    assert.equal(ok.status, 200);
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  }
});
