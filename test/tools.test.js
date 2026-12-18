// Node lifecycle §7 (#流水线:#22): a stage's tool-call list is written on
// `stage.end.payload.tools` — always present, cut, masked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { toolList, safeText, hasSecretShape, toolsLeakSecrets, TOOL_TEXT_MAX } from '../src/tools.js';

const OK = { v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [{ check: 'c', cmd: 'x', exit: 0 }] };

test('§7 a missing or empty list becomes [] — the field is never omitted', () => {
  assert.deepEqual(toolList(undefined), []);
  assert.deepEqual(toolList({ ...OK }), []);
  assert.deepEqual(toolList({ ...OK, tools: [] }), []);
  assert.deepEqual(toolList({ ...OK, tools: 'not a list' }), []);
});

test('§7 every entry has all five fields; args/result may be objects and are serialised', () => {
  const out = toolList({ ...OK, tools: [
    { name: 'read_file', args: { path: 'a.txt' }, result: 'line1', duration_ms: 12.4, ok: true },
    { name: 'shell', args: 'ls -la', result: { lines: 3 }, duration_ms: 0, ok: false },
  ] });
  assert.deepEqual(out, [
    { name: 'read_file', args: '{"path":"a.txt"}', result: 'line1', duration_ms: 12, ok: true },
    { name: 'shell', args: 'ls -la', result: '{"lines":3}', duration_ms: 0, ok: false },
  ]);
  // Missing optional fields are present with their empty values.
  assert.deepEqual(toolList({ ...OK, tools: [{ name: 'x' }] }), [{ name: 'x', args: '', result: '', duration_ms: null, ok: null }]);
});

test('§7 strings are cut to 256 chars (plus the ellipsis)', () => {
  const long = 'a'.repeat(1000);
  const [t] = toolList({ ...OK, tools: [{ name: 'n', args: long, result: long }] });
  assert.equal(t.args.length, TOOL_TEXT_MAX + 1);
  assert.ok(t.args.endsWith('…'));
  assert.equal(safeText(long).length, TOOL_TEXT_MAX + 1);
});

test('§7 key shapes are masked before the event; the test that would catch a leak stays green', () => {
  const leaky = { ...OK, tools: [
    { name: 'curl', args: { headers: { Authorization: 'Bearer abcdef1234567890' } }, result: 'ok', ok: true },
    { name: 'call', args: 'sk-abcdefgh12345678 and AKIAABCDEFGHIJKLMNOP and ghp_' + 'a'.repeat(30), result: 'token=abcdef123456', ok: true },
    { name: 'pem', args: '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', result: '', ok: true },
    { name: 'json', args: '{"api_key": "abcdefgh1234", "x": 1}', result: '"password": "hunter22"', ok: true },
  ] };
  const out = toolList(leaky);
  assert.equal(toolsLeakSecrets(out), false, JSON.stringify(out));
  for (const t of out) {
    assert.ok(!/sk-[A-Za-z0-9_-]{8,}/.test(t.args), t.args);
    assert.ok(!/AKIA[0-9A-Z]{16}/.test(t.args), t.args);
    assert.ok(!/ghp_[A-Za-z0-9]{20,}/.test(t.args), t.args);
    assert.ok(!/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(t.args), t.args);
    assert.ok(!/PRIVATE KEY/.test(t.args), t.args);
    assert.ok(!/abcdefgh123456/.test(t.args), t.args);
  }
  // Masking keeps the surrounding text so the call is still readable.
  assert.match(out[0].args, /Authorization/);
  assert.ok(out[0].args.includes('[masked]'));
});

test('§7 hasSecretShape is a shape test only — ordinary words are not keys', () => {
  assert.equal(hasSecretShape('risk-assessment'), false);
  assert.equal(hasSecretShape('ghp_'), false);
  assert.equal(hasSecretShape('the password field'), false);
  assert.equal(hasSecretShape('sk-short'), false);
  assert.equal(hasSecretShape({ a: 'sk-abcdefgh1234' }), true);
  assert.equal(hasSecretShape(null), false);
});

test('§7 a malformed entry is kept as a failed entry, not dropped', () => {
  assert.deepEqual(toolList({ ...OK, tools: ['oops', 3] }), [
    { name: 'oops', args: '', result: '', duration_ms: null, ok: false },
    { name: '3', args: '', result: '', duration_ms: null, ok: false },
  ]);
});

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tools-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(new URL('..', import.meta.url).pathname, d), path.join(root, d), { recursive: true });
  }
  // #123: fake-runner tests: the agents say runner: fake (provider: fake alone no longer fakes)
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  return root;
}

test('§7 end to end: stage.end.payload.tools is [] for the plain fake runner', () => {
  const root = project();
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'r1', '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const ends = readEvents(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).events.filter((e) => e.type === 'stage.end');
  assert.equal(ends.length, 3);
  for (const e of ends) assert.deepEqual(e.payload.tools, []);
});

test('§7 end to end: a runner that reports tool calls gets them on stage.end, masked; the raw Submit is masked too', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'fixtures', 'fake-runner.js'), `
const stage = process.argv[2];
process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: stage, evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }],
  tools: [{ name: 'curl', args: { authorization: 'Bearer abcdef1234567890' }, result: 'ok', duration_ms: 7, ok: true }] }) + '\\n');
`);
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'r1', '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(root, '.forge', 'runs', 'r1', 'events.jsonl');
  const ends = readEvents(file).events.filter((e) => e.type === 'stage.end');
  for (const e of ends) {
    assert.equal(e.payload.tools.length, 1);
    assert.deepEqual(e.payload.tools[0], { name: 'curl', args: '{"authorization":"[masked]"}', result: 'ok', duration_ms: 7, ok: true });
    // The raw Submit on the same event is what the runner said; the event file as
    // a whole must not carry the key shape either.
    assert.ok(!/Bearer abcdef1234567890/.test(JSON.stringify(e)), 'the raw submit must not leak either');
  }
  assert.ok(!/abcdef1234567890/.test(fs.readFileSync(file, 'utf8')));
});
