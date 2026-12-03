// #48: the page's "Run" on the web-digest sample must reach `check`, not die after
// analyze. 员工一号's run of PR #76's first version showed the planning check was
// fixed but the runtime binding still refused: the fake runner's analyze submit has
// no `outputs`, so `{{analyze.plan}}` was resolved against an empty map and the run
// ended after analyze, before check's stage.start.
// The test binds the server's own `runLinear({ fake: 'ok' })` path to the template's
// fake analyze (so its plan is produced), then reads the events.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');
const FAKE_ANALYZE = path.join(REPO, 'test', 'fixtures', 'web-digest', 'fake-agent.sh');
const FAKE_DIGEST = path.join(REPO, 'test', 'fixtures', 'web-digest', 'digest-agent.sh');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-post-run-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(REPO, 'examples', 'web-digest'), path.join(root, 'examples', 'web-digest'), { recursive: true });
  return root;
}

test('#48 POST /run on the web-digest sample reaches check (and fails there, not after analyze)', async () => {
  const root = project();
  const product = { outputs: { plan: { kind: 'feed', allowed_host: '127.0.0.1', feed_url: 'http://127.0.0.1:1/feed.xml', fields: ['title'] } } };
  const port = 30000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [path.join(root, 'bin', 'forge.js'), 'serve', '--port', String(port)], {
    cwd: root,
    env: {
      ...process.env,
      FORGE_ROOT: root,
      FORGE_ALLOW_RUN: '1',
      // `POST /run` has no --agent-bin: the template's analyze node gets its fake
      // through FORGE_RUNTIME_BIN, which makes it a runtime node for the run.
      FORGE_RUNTIME_BIN: FAKE_ANALYZE,
      FAKE_PRODUCTS: JSON.stringify({ analyze: product }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  server.stdout.on('data', (c) => (out += c));
  server.stderr.on('data', (c) => (out += c));
  try {
    let res;
    for (let i = 0; i < 100; i++) {
      try {
        res = await fetch(`http://127.0.0.1:${port}/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ flowPath: 'examples/web-digest/flows/web-digest.yaml' }),
        });
        break;
      } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(res, `server did not start: ${out}`);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    const evs = readEvents(path.join(root, '.forge', 'runs', body.run_id, 'events.jsonl')).events;
    const started = evs.filter((e) => e.type === 'stage.start').map((e) => e.stage);
    assert.ok(started.includes('check'), `check must start; started: ${started.join(',')}`);
    const analyzeEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'analyze');
    assert.equal(analyzeEnd.payload.status, 'ok');
    const checkEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'check');
    // the canvas product is not a complete plan: check stops the run there
    assert.equal(checkEnd.payload.status, 'failed');
    assert.equal(checkEnd.payload.error.code, 'E_SCRIPT_FAILED');
  } finally {
    server.kill('SIGTERM');
  }
});
