// Call nodes + connectors (#流水线:#30): `type: call` names a connector; the
// orchestrator makes the request itself against a LOCAL fake HTTP server — nothing
// here reaches the internet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { checkConnector, hostAllowed, httpRequest } from '../src/connectors.js';
import { parseYaml } from '../src/yamlish.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

const CONNECTOR = (extra = '') => `id: feed
kind: http
inputs:
  url: { type: text, required: true }
  headers: { type: map }
network:
  - "127.0.0.1"
output: { type: json }
${extra}`;

function flow(url) {
  return `id: news
version: 1
entry: fetch
nodes:
  - id: fetch
    type: call
    connector: feed
    with:
      url: "${url}"
  - id: after
    type: judge
    test: { from: stage.iteration, eq: 1 }
edges:
  - from: fetch
    to: after
    on: { from: check.result, status: pass }
`;
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-call-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'connectors']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'connectors', 'feed.yaml'), CONNECTOR());
  const forge = (args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 120000 });
  return { root, forge };
}
const eventsOf = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;

// Start the CLI without blocking this process (the fake HTTP server runs here).
function runAsync(root, args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => resolve({ status: code, stderr: out, stdout: '' }));
  });
}

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port }));
  });
}

test('#30 connector declarations: checkConnector accepts the shape and names every broken field', () => {
  assert.deepEqual(checkConnector(parseYaml(CONNECTOR())), []);
  const bad = (body) => checkConnector(parseYaml(body)).map((p) => p.field);
  assert.ok(bad(CONNECTOR().replace('kind: http', 'kind: ftp')).includes('kind'));
  assert.ok(bad(CONNECTOR().replace('  - "127.0.0.1"\n', '')).includes('network'));
  assert.ok(bad(CONNECTOR().replace('  - "127.0.0.1"\n', '  - "http://x/\n')).includes('network[0]'));
  assert.ok(bad(CONNECTOR('secret: "sk-literal"\nsecret_header: Authorization\n')).includes('secret'));
  assert.ok(bad(CONNECTOR('secret: "cred://api"\n')).includes('secret_header'));
});

test('#30 hostAllowed: only an exact allowlisted host over http(s), never anything else', () => {
  assert.equal(hostAllowed('http://127.0.0.1:8080/x', ['127.0.0.1']).ok, true);
  assert.equal(hostAllowed('https://Example.com/x', ['example.com']).ok, true);
  assert.equal(hostAllowed('https://example.com.evil/x', ['example.com']).ok, false);
  assert.equal(hostAllowed('file:///etc/passwd', ['127.0.0.1']).ok, false);
  assert.equal(hostAllowed('not a url', ['127.0.0.1']).ok, false);
});

test('#30 httpRequest: network refusal sends nothing; timeout, auth and network errors are classified', async () => {
  const refused = await httpRequest({ url: 'http://203.0.113.1/x', network: ['127.0.0.1'], timeoutMs: 1000 });
  assert.equal(refused.error.code, 'E_CONNECTOR_NETWORK');
  const { s, port } = await server((req, res) => {
    if (req.url === '/auth') { res.writeHead(401); return res.end('no'); }
    if (req.url === '/slow') { setTimeout(() => res.end('late'), 500); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const auth = await httpRequest({ url: `http://127.0.0.1:${port}/auth`, network: ['127.0.0.1'], timeoutMs: 2000 });
    assert.equal(auth.error.code, 'E_CONNECTOR_AUTH');
    const slow = await httpRequest({ url: `http://127.0.0.1:${port}/slow`, network: ['127.0.0.1'], timeoutMs: 100 });
    assert.equal(slow.error.code, 'E_CONNECTOR_TIMEOUT');
    const ok = await httpRequest({ url: `http://127.0.0.1:${port}/ok`, network: ['127.0.0.1'], timeoutMs: 2000 });
    assert.deepEqual(ok.value, { ok: true });
    assert.equal(ok.status, 200);
  } finally {
    s.close();
  }
});

test('#30 a call node end to end: result on submit.outputs, then the on: pass edge', async () => {
  const { root, forge } = workspace();
  const { s, port } = await server((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items: [1, 2, 3] }));
  });
  try {
    fs.writeFileSync(path.join(root, 'flows', 'news.yaml'), flow(`http://127.0.0.1:${port}/feed`));
    // `spawnSync` blocks this event loop, but the fake server lives IN it: start the
    // CLI in a child that does not block the server.
    const r = await runAsync(root, ['run', '--run', 'c1', '--flow', 'flows/news.yaml']);
    const evs = eventsOf(root, 'c1');
    const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'fetch');
    assert.ok(end, r.stderr + JSON.stringify(evs.map((e) => e.type)));
    assert.equal(end.payload.status, 'ok');
    assert.deepEqual(end.payload.submit.outputs, { result: { items: [1, 2, 3] } });
    assert.equal(end.payload.submit.connector.status, 200);
    // the `on: pass` edge was taken (fetch -> after)
    assert.ok(evs.some((e) => e.type === 'stage.start' && e.stage === 'after'), 'the on: pass edge was followed');
  } finally {
    s.close();
  }
});

test('#30 a target outside the allowlist is refused before any request (E_CONNECTOR_NETWORK) and the pass edge is not taken', async () => {
  const { root, forge } = workspace();
  fs.writeFileSync(path.join(root, 'flows', 'news.yaml'), flow('http://example.com/feed'));
  const r = forge(['run', '--run', 'c2', '--flow', 'flows/news.yaml']);
  const evs = eventsOf(root, 'c2');
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'fetch');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_CONNECTOR_NETWORK');
  assert.ok(!evs.some((e) => e.type === 'stage.start' && e.stage === 'after'));
});

test('#30 validate: a missing connector is E_UNKNOWN_REF, a header literal is E_CREDENTIAL_REF_INVALID at request time', async () => {
  const { root, forge } = workspace();
  fs.writeFileSync(path.join(root, 'flows', 'news.yaml'), flow('http://127.0.0.1:1/x').replace('connector: feed', 'connector: nope'));
  const v = forge(['validate', 'flows/news.yaml', '--json']);
  assert.equal(v.status, 1);
  assert.ok(JSON.parse(v.stdout).errors.some((e) => e.code === 'E_UNKNOWN_REF' && e.fix.refKind === 'connector'));
  // A literal header value is refused when the node runs, not sent.
  const { s, port } = await server((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  try {
    fs.writeFileSync(path.join(root, 'flows', 'news.yaml'), flow(`http://127.0.0.1:${port}/x`).replace('      url:', '      headers: { Authorization: "sk-plain-literal" }\n      url:'));
    const r = forge(['run', '--run', 'c3', '--flow', 'flows/news.yaml']);
    const end = eventsOf(root, 'c3').find((e) => e.type === 'stage.end' && e.stage === 'fetch');
    assert.equal(end.payload.error.code, 'E_CREDENTIAL_REF_INVALID');
    assert.ok(!JSON.stringify(eventsOf(root, 'c3')).includes('sk-plain-literal'), 'the literal never reaches an event');
  } finally {
    s.close();
  }
});

test('#30 a flow with no timeout anywhere still lets a slow (3 s) call finish', { timeout: 60000 }, async () => {
  const { root } = workspace();
  // 3 s, not 150 ms: the regression this pins is a 1 ms request timeout, and
  // `Math.max(1, null) * 1000` would also have failed at 150 ms — but slowly
  // enough to look like a flake on a loaded machine.
  const { s, port } = await server((req, res) => {
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }, 3000);
  });
  try {
    fs.writeFileSync(path.join(root, 'flows', 'news.yaml'), flow(`http://127.0.0.1:${port}/slow`));
    const r = await runAsync(root, ['run', '--run', 'slow1', '--flow', 'flows/news.yaml']);
    const evs = eventsOf(root, 'slow1');
    const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'fetch');
    assert.ok(end, r.stderr);
    assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload.error ?? null));
    const start = evs.find((e) => e.type === 'stage.start' && e.stage === 'fetch');
    assert.equal(start.payload.timeout_s, null, 'nothing set, nothing invented');
    // The connector ran with `null` (not 0 / not the executor's 120 s default): its
    // own default (120 s) applies to the request, recorded in the submit.
    assert.equal(end.payload.submit.connector.kind, 'http');
    assert.equal(end.payload.submit.connector.timeout_ms, 120000, 'the connector used its own default, not a 1 ms or executor default');
    assert.equal(end.payload.error ?? null, null);
  } finally {
    s.close();
  }
});
