// Credential objects (M3 block 4, 员工一号 7d5e5805): a value lives on this machine,
// a flow names it `cred://<name>`, the node gets it in its environment, and no
// output, event, task book or Submit carries the value. Fake executor only: no
// network, no real model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;
// A value shaped like a key (sk-…), so a scan for key shapes would catch a leak
// on top of the byte-for-byte check against this exact value.
const VALUE = 'sk-test0123456789abcdefPROBE';
const VALUE_SHA = crypto.createHash('sha256').update(VALUE).digest('hex').slice(0, 12);

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cred-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), [
    'id: main', 'version: 1', 'entry: design', 'nodes:',
    '  - id: design', '    uses: block:design@1', '    with:', '      request: "{{input.request}}"',
    '  - id: build', '    uses: block:build@1', '    env:', '      DEMO_KEY: "cred://demo"',
    '  - id: verify', '    uses: block:verify@1', 'edges:',
    '  - from: design', '    to: build', '  - from: build', '    to: verify', '',
  ].join('\n'));  // #123: these tests run the fake runner (FORGE_FAKE): agents must say runner: fake
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  const env = { ...process.env, FORGE_ROOT: root, FORGE_CREDENTIALS: path.join(root, 'credentials.json'), FORGE_FAKE: 'probe-build', FORGE_PROBE_KEY: 'DEMO_KEY' };
  delete env.DEMO_KEY; // never let an outside variable stand in for the module
  const forge = (args, input, extraEnv = {}) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8', input });
  return { root, env, forge };
}

const eventsOf = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
const rawOf = (root, id) => fs.readFileSync(path.join(root, '.forge', 'runs', id, 'events.jsonl'), 'utf8');
// Everything a person could read after a run: the log, the whole run directory,
// stdout/stderr of every command, the task book inputs the orchestrator wrote.
function allText(root, id, outputs) {
  const parts = [...outputs];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (fs.statSync(p).size < 2 * 1024 * 1024) parts.push(fs.readFileSync(p, 'latin1'));
    }
  };
  walk(path.join(root, '.forge', 'runs', id));
  return parts.join('\n');
}

test('§4.1 credential set stores a name only; list shows name + created_at + refs and no value; file is 0600', () => {
  const { root, forge } = workspace();
  const set = forge(['credential', 'set', 'demo', '--stdin', '--note', 'test'], VALUE + '\n');
  assert.equal(set.status, 0, set.stderr);
  assert.match(set.stdout, /stored demo/);
  assert.ok(!set.stdout.includes(VALUE) && !set.stderr.includes(VALUE), 'set never echoes the value');
  const store = path.join(root, 'credentials.json');
  assert.equal(fs.statSync(store).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).credentials.demo.secret, VALUE, 'the value did arrive (minus the trailing newline)');

  const list = forge(['credential', 'list']);
  const jsonListEarly = forge(['credential', 'list', '--json']);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /demo/);
  assert.match(list.stdout, /refs flows\/main\.yaml/, 'the flow that references it is named');
  assert.ok(!list.stdout.includes(VALUE) && !list.stderr.includes(VALUE), 'list never prints the value');
  assert.ok(!JSON.parse(fs.readFileSync(store, 'utf8')).credentials.demo.note.includes(VALUE));
  const jsonList = jsonListEarly;
  assert.ok(!jsonList.stdout.includes(VALUE), '-e list carries no value either');
  assert.deepEqual(JSON.parse(jsonList.stdout).credentials[0].refs, ['flows/main.yaml']);
});

test('§4.2 a node reads process.env.KEY from cred://demo; events / task book / Submit carry only the name', () => {
  const { root, forge } = workspace();
  assert.equal(forge(['credential', 'set', 'demo', '--stdin'], VALUE + '\n').status, 0);
  const run = forge(['run', '--run', 'c1', '--flow', 'flows/main.yaml']);
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const evs = eventsOf(root, 'c1');
  const build = evs.find((e) => e.type === 'stage.end' && e.stage === 'build');
  assert.match(build.payload.submit.summary, /probe DEMO_KEY=present/, 'the build node saw the value in its environment');
  const design = evs.find((e) => e.type === 'stage.start' && e.stage === 'design');
  assert.match(design.payload.contextSha256, /^[0-9a-f]{64}$/);
  // What the node handed back echoed the value on purpose (next_hint); the
  // orchestrator must have scrubbed it before anything reached the log.
  assert.match(build.payload.submit.next_hint, /\[masked\]/, 'an echoed value is masked in the Submit');
  assert.equal(build.payload.submit.echo, '[masked]');
  assert.ok(build.payload.submit.next_hint.includes(VALUE_SHA), 'the digest (not the value) is what a test can match');
  const raw = rawOf(root, 'c1');
  assert.ok(!raw.includes(VALUE), 'events.jsonl has no value');
  const flowText = fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8');
  assert.ok(flowText.includes('cred://demo'), 'the flow keeps the reference; the resolved env is never written back');
  const flowRecord = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'c1', 'manifest.json'), 'utf8'));
  assert.ok(flowRecord.flow.path);
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'c1', 'events.jsonl')).ok, true);
});

test('§4.3 an unregistered name stops the run before the stage: E_CREDENTIAL_NOT_FOUND, rc=1, no stage.start', () => {
  const { root, forge } = workspace();
  const run = forge(['run', '--run', 'c2', '--flow', 'flows/main.yaml']);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /E_CREDENTIAL_NOT_FOUND/);
  const evs = eventsOf(root, 'c2');
  assert.deepEqual(evs.map((e) => e.type), ['run.start', 'stage.start', 'stage.end', 'run.end'], 'design runs, build never gets a stage.start');
  assert.ok(!evs.some((e) => e.stage === 'build'), 'no event of the node whose credential is missing');
  const end = evs.at(-1);
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.code, 'E_CREDENTIAL_NOT_FOUND');
  assert.ok(!run.stdout.includes(VALUE) && !run.stderr.includes(VALUE));
});

test('§4.4 a key-shaped value is nowhere: log, Submit, task book, stderr, stdout, /records detail', () => {
  const { root, forge } = workspace();
  assert.equal(forge(['credential', 'set', 'demo', '--stdin'], VALUE + '\n').status, 0);
  const run = forge(['run', '--run', 'c3', '--flow', 'flows/main.yaml']);
  assert.equal(run.status, 0, run.stderr);
  const text = allText(root, 'c3', [run.stdout, run.stderr]);
  assert.ok(!text.includes(VALUE), 'the value appears in no file of the run dir');
  const keyShape = /\bsk-[A-Za-z0-9_-]{8,}/;
  assert.ok(!keyShape.test(text), 'no key shape anywhere in the run dir or the command output');
});

test('§4.5 no --replace refuses to overwrite; `credential get` does not exist; a bad name is refused', () => {
  const { forge } = workspace();
  assert.equal(forge(['credential', 'set', 'demo', '--stdin'], VALUE + '\n').status, 0);
  const again = forge(['credential', 'set', 'demo', '--stdin'], 'other-value\n');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /E_CREDENTIAL_EXISTS/);
  assert.ok(!again.stdout.includes('other-value') && !again.stderr.includes('other-value'));
  const replaced = forge(['credential', 'set', 'demo', '--stdin', '--replace'], 'second-value\n');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /replaced demo/);
  const get = forge(['credential', 'get', 'demo']);
  assert.notEqual(get.status, 0);
  assert.match(get.stderr, /E_INVALID_ARGS/);
  assert.ok(!get.stdout.includes('second-value'));
  for (const bad of ['Demo', 'a b', '-x', 'x'.repeat(65)]) {
    const r = forge(['credential', 'set', bad, '--stdin'], 'v\n');
    assert.equal(r.status, 1, `name ${JSON.stringify(bad)} must be refused`);
    assert.match(r.stderr, /E_INVALID_ARGS/);
  }
  const rm = forge(['credential', 'rm', 'demo']);
  assert.equal(rm.status, 0);
  assert.match(rm.stdout, /removed demo/);
  const rmAgain = forge(['credential', 'rm', 'demo']);
  assert.equal(rmAgain.status, 1);
  assert.match(rmAgain.stderr, /E_CREDENTIAL_NOT_FOUND/);
});

test('§4.6 the credential file never enters the run dir (nor a store pointed inside it); a literal env value is refused before any run', () => {
  const { root, env, forge } = workspace();
  assert.equal(forge(['credential', 'set', 'demo', '--stdin'], VALUE + '\n').status, 0);
  const inside = spawnSync(process.execPath, [FORGE, 'credential', 'set', 'demo', '--stdin'], {
    cwd: root, env: { ...env, FORGE_CREDENTIALS: path.join(root, '.forge', 'runs', 'x', 'credentials.json') }, encoding: 'utf8', input: 'v\n',
  });
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /E_CREDENTIAL_FILE_LOCATION/);
  assert.equal(forge(['run', '--run', 'c4', '--flow', 'flows/main.yaml']).status, 0);
  const walk = (d, out = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else out.push(p); } return out; };
  const inRun = walk(path.join(root, '.forge', 'runs', 'c4')).filter((p) => /credential/i.test(path.basename(p)));
  assert.deepEqual(inRun, [], 'no credential file inside the run');

  // A flow cannot smuggle a value in: env values are references only.
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8').replace('"cred://demo"', '"plaintext-secret-here"'));
  const lit = forge(['run', '--run', 'c5', '--flow', 'flows/main.yaml']);
  assert.equal(lit.status, 1);
  assert.match(lit.stderr, /E_CREDENTIAL_REF_INVALID/);
  assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'c5')), false, 'refused before the run dir exists');
});

test('§4.2 the value goes to that node only: the stage without the ref sees no DEMO_KEY', () => {
  const { root, forge } = workspace();
  assert.equal(forge(['credential', 'set', 'demo', '--stdin'], VALUE + '\n').status, 0);
  const run = forge(['run', '--run', 'c6', '--flow', 'flows/main.yaml']);
  assert.equal(run.status, 0, run.stderr);
  const evs = eventsOf(root, 'c6');
  const design = evs.find((e) => e.type === 'stage.end' && e.stage === 'design');
  const verify = evs.find((e) => e.type === 'stage.end' && e.stage === 'verify');
  assert.ok(!JSON.stringify(design.payload).includes(VALUE));
  assert.ok(!JSON.stringify(verify.payload).includes(VALUE));
});

test('§4.2 the real-runtime path injects the same way (fake runtime binary, no network): value in env, scrubbed from Submit', () => {
  const { root, forge } = workspace();
  assert.equal(forge(['credential', 'set', 'demo', '--stdin'], VALUE + '\n').status, 0);
  // The design node carries the ref too; a fake opencode-compatible binary reads it
  // and echoes it on purpose, so the runtime-path scrub is what the test judges.
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8')
    .replace('      request: "{{input.request}}"', '      request: "{{input.request}}"\n    env:\n      DEMO_KEY: "cred://demo"'));
  const bin = path.join(root, 'fake-runtime.cjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "const fs = require('fs'); const crypto = require('crypto');",
    "let input = '';",
    "process.stdin.on('data', (c) => (input += c));",
    "process.stdin.on('end', () => {",
    "  const v = process.env.DEMO_KEY;",
    "  fs.writeFileSync('plan.md', '# Plan\\n');",
    "  const sha = v ? crypto.createHash('sha256').update(v).digest('hex').slice(0, 12) : 'absent';",
    "  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'saw ' + sha + ' ' + (v || '') } }) + String.fromCharCode(10));",
    "});",
    '',
  ].join('\n'), { mode: 0o755 });
  const run = forge(['run', '--run', 'rt-cred', '--flow', 'flows/main.yaml', '--runtime', 'design'], undefined, { FORGE_RUNTIME_BIN: bin });
  assert.equal(run.status, 0, run.stderr);
  const evs = eventsOf(root, 'rt-cred');
  const design = evs.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.match(design.payload.submit.summary, new RegExp(`saw ${VALUE_SHA}`), 'the runtime itself did receive the value');
  const text = allText(root, 'rt-cred', [run.stdout, run.stderr]);
  assert.ok(!text.includes(VALUE), 'the runtime path scrubs the value from what it hands back');
  assert.ok(!/\bsk-[A-Za-z0-9_-]{8,}/.test(text), 'no key shape on the runtime path either');
});

test('§4.6 `forge validate` refuses a literal env value with E_CREDENTIAL_REF_INVALID at nodes.<id>.env.<KEY>', () => {
  const { root, forge } = workspace();
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), fs.readFileSync(path.join(root, 'flows', 'main.yaml'), 'utf8').replace('"cred://demo"', '"plaintext-value"'));
  const v = forge(['validate', 'flows/main.yaml', '--json']);
  assert.equal(v.status, 1);
  const errs = JSON.parse(v.stdout).errors;
  assert.deepEqual(errs.map((e) => [e.code, e.path]), [['E_CREDENTIAL_REF_INVALID', 'flows/main.yaml#build.env.DEMO_KEY']]);
  assert.ok(!v.stdout.includes('plaintext-value') && !v.stderr.includes('plaintext-value'), 'the validator does not echo the literal it refused');
});

test('§4.6 the store never follows the working directory: a credentials.json next to the root is not picked up', () => {
  const { root, forge } = workspace();
  // A decoy store in the root (and in a `current`-like subdir), valid but empty or with
  // a decoy value: with no FORGE_CREDENTIALS, neither may be used. The default is the
  // person's own HOME store, so an unregistered name is what this run must see.
  fs.writeFileSync(path.join(root, 'credentials.json'), JSON.stringify({ v: 1, credentials: { demo: { secret: 'decoy-root', created_at: '', note: '' } } }));
  fs.mkdirSync(path.join(root, 'other'));
  fs.writeFileSync(path.join(root, 'other', 'credentials.json'), JSON.stringify({ v: 1, credentials: { demo: { secret: 'decoy-sub', created_at: '', note: '' } } }));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cred-home-'));
  try {
    const run = spawnSync(process.execPath, [FORGE, 'run', '--run', 'c7', '--flow', 'flows/main.yaml'], {
      cwd: root, env: { ...process.env, HOME: home, FORGE_ROOT: root, FORGE_FAKE: 'probe-build', FORGE_PROBE_KEY: 'DEMO_KEY' }, encoding: 'utf8',
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /E_CREDENTIAL_NOT_FOUND/);
    const build = eventsOf(root, 'c7').find((e) => e.stage === 'build');
    assert.equal(build, undefined, 'the node never ran, so the decoy value never reached it');
    const text = allText(root, 'c7', [run.stdout, run.stderr]);
    assert.ok(!text.includes('decoy-root') && !text.includes('decoy-sub'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
