// #79 (员工一号's live run): without `--runtime`, an agent node whose AGENT names a
// program runs that program — image-prompt's block has no `runtime`, its agent spec says
// `runtime.runner: opencode`, and the node used to fall to the fake runner: its
// `prompt: text` never existed, and the next node stopped at E_UNBOUND_INPUT: draw#with.
//
// Two rules: a template/fixture agent (`model.provider: fake`) stays on the fake runner
// whatever FORGE_FAKE says; otherwise the agent's `runtime` (not `fake`) makes the node
// a real-executor node. `--agent-bin <stage>=<path>` pins that node's program.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

// A project with one agent block whose agent spec this test writes: `block-runtime`
// (the block names it), `spec-runtime` (only the agent does), or neither.
function workspace({ provider = 'real', model = 'some-model', specRuntime = true, blockRuntime = false, specFakeRunner = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-79-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  const LF = String.fromCharCode(10);
  // #83: the sample spec now names claude-code; this workspace rewrites it to opencode
  // for the timeout-less fake below (and `specRuntime: false` removes it entirely)
  const RT = 'runtime:' + LF + '  runner: ' + (specFakeRunner ? 'fake' : 'opencode') + LF;
  const sampleRT = /runtime:\s*\n\s+runner:\s*\S+\n/;
  const block = fs.readFileSync(path.join(root, 'blocks', 'image-prompt', 'v1.yaml'), 'utf8');
  fs.writeFileSync(path.join(root, 'blocks', 'image-prompt', 'v1.yaml'), blockRuntime ? block + LF + RT : block);
  const spec = fs.readFileSync(path.join(root, 'agents', 'illustrator.yaml'), 'utf8')
    .replace(/model: \{[^}]*\}/, `model: { provider: ${provider}, model: ${model} }`)
    .replace(sampleRT, specRuntime ? RT : LF);
  fs.writeFileSync(path.join(root, 'agents', 'illustrator.yaml'), spec);
  fs.writeFileSync(path.join(root, 'roles', 'illustrator.yaml'), fs.readFileSync(path.join(REPO, 'roles', 'illustrator.yaml'), 'utf8'));
  fs.writeFileSync(path.join(root, 'flows', 'one.yaml'), `id: one-79
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      request: { type: string, default: "a cat" }
  - id: prompt
    uses: block:image-prompt@1
    with:
      request: "{{params.request}}"
edges:
  - { from: start, to: prompt }
`);

  // a program on PATH under every executor's name: opencode's dialect, files recorded
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-79-bin-'));
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}');
  const bin = path.join(binDir, 'fake.js');
  const NL = String.fromCharCode(92) + 'n';
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('fake 1.0'); process.exit(0); }",
    "const fs = require('fs');",
    "fs.appendFileSync('ran.jsonl', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '" + NL + "');",
    "let book = ''; try { book = fs.readFileSync(0, 'utf8'); } catch {}",
    "fs.writeFileSync('book.txt', book);",
    "fs.writeFileSync('plan.md', '# plan" + NL + "');",
    "console.log(JSON.stringify({ type: 'text', part: { text: 'ok' + String.fromCharCode(10) + JSON.stringify({ outputs: { prompt: 'a red circle, thick outline' } }) } }));",
    '',
  ].join(String.fromCharCode(10)), { mode: 0o755 });
  for (const n of ['opencode', 'claude', 'codex', 'fake']) fs.symlinkSync(bin, path.join(binDir, n));

  const env = (extra = {}) => ({ PATH: `${binDir}${path.delimiter}/usr/local/bin:/usr/bin:/bin`, HOME: root, FORGE_ROOT: root, FORGE_ALLOW_RUN: '1', FORGE_CACHE_DIR: path.join(root, '.forge-cache'), ...extra });
  const run = (args, extra) => spawnSync(process.execPath, [FORGE, 'run', ...args], { cwd: root, env: env(extra), encoding: 'utf8', timeout: 60000 });
  const end = (id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  return { root, run, end, binDir, bin };
}

test('#79 a node whose agent names a program runs it without --runtime: its text output is delivered', () => {
  const { root, run, end } = workspace();
  // FORGE_FAKE is set here on purpose: it tells the fake runner how to answer, it must
  // NOT decide whether the real one runs (rule 2 looks at the agent's model/runtime)
  const r = run(['--run', 'r1', '--flow', 'flows/one.yaml'], { FORGE_FAKE: '1' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const e = end('r1');
  assert.equal(e.payload.status, 'ok', JSON.stringify(e.payload.error ?? null));
  assert.equal(e.payload.submit.outputs.prompt, 'a red circle, thick outline', 'the declared text output is on the answer');
  // the program that ran speaks opencode's dialect (the agent's runner), in the node dir
  const ran = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'prompt@1', 'ran.jsonl'), 'utf8').trim().split('\n')[0]);
  assert.deepEqual(ran.argv, ['run', '--archived', '--format', 'json']);
  assert.match(ran.cwd, /node[/\\\\]prompt@1$/);
});

test('#123 an agent with runner: fake stays on the fake runner (explicit), with or without FORGE_FAKE', () => {
  for (const fakeEnv of ['1', undefined]) {
    // #123: it is the explicit runtime.runner: fake that keeps the fake runner now —
    // model.provider: fake alone no longer silently fakes an agent node.
    const { root, run, end } = workspace({ provider: 'fake', model: 'fake', specFakeRunner: true });
    const r = run(['--run', 'r1', '--flow', 'flows/one.yaml'], fakeEnv ? { FORGE_FAKE: fakeEnv } : {});
    assert.equal(r.status, 0, `${fakeEnv}: ${r.stdout}${r.stderr}`);
    const e = end('r1');
    assert.equal(e.payload.status, 'ok', `${fakeEnv}`);
    // the fake runner's stub, not the program's answer
    assert.deepEqual(e.payload.submit.artifacts, [{ path: 'out/prompt', kind: 'tree' }], `${fakeEnv}: ${JSON.stringify(e.payload.submit.artifacts)}`);
    assert.equal(e.payload.submit.outputs, undefined, `${fakeEnv}`);
    assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'prompt@1', 'ran.jsonl')), false, `${fakeEnv}: the program never ran`);
  }
});

test('#79 --agent-bin pins the node\'s own program, on the same rule', () => {
  const { root, run, end, binDir } = workspace({ specRuntime: false });
  const pinnedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-79-pin-'));
  const pinned = path.join(pinnedDir, 'pinned.js');
  const NL2 = String.fromCharCode(92) + 'n';
  const pinnedSource = [
    '#!/usr/bin/env node',
    'if (process.argv[2] === "--version") { console.log("pinned 2.0"); process.exit(0); }',
    "const fs = require('fs');",
    "fs.writeFileSync('pinned.txt', 'yes');",
    "fs.writeFileSync('plan.md', '# p" + NL2 + "');",
    'console.log(JSON.stringify({ type: "text", part: { text: "ok" + String.fromCharCode(10) + JSON.stringify({ outputs: { prompt: "pinned text" } }) } }));',
  ].join(String.fromCharCode(10));
  fs.writeFileSync(pinned, pinnedSource, { mode: 0o755 });
  const r = run(['--run', 'r1', '--flow', 'flows/one.yaml', '--agent-bin', `prompt=${pinned}`], { FORGE_FAKE: '1' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const e = end('r1');
  assert.equal(e.payload.status, 'ok', JSON.stringify(e.payload.error ?? null));
  assert.equal(e.payload.submit.outputs.prompt, 'pinned text');
  assert.equal(e.payload.submit.runtime.version, 'pinned 2.0');
  void binDir;
});

test('#123 a model.provider: fake agent with no real runner named is NOT the fake runner (a real run never silently fakes an agent)', () => {
  // the deploy's own flow and agents — nobody names a program for these nodes
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-79-tpl-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  // #123: make the template's architect a fake-PROVIDER agent with no runtime named
  // whatever (the old template value). A real run must NOT fall back to the fake runner.
  const af = path.join(root, 'agents', 'architect.yaml');
  fs.writeFileSync(af, fs.readFileSync(af, 'utf8').replace(/runtime:\n(?:  .*\n)+/, ''));
  const run = (id, extra) => spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/main.yaml'], {
    cwd: root,
    env: { PATH: `${path.join(root, 'nonexistent-bin')}:/usr/bin:/bin`, HOME: root, FORGE_ROOT: root, FORGE_ALLOW_RUN: '1', FORGE_CACHE_DIR: path.join(root, '.forge-cache'), ...extra },
    encoding: 'utf8',
    timeout: 30000,
  });
  const ends = (id) => { try { return readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events.filter((e) => e.type === 'stage.end'); } catch { return []; } };
  // with FORGE_FAKE the whole flow is fake with or without the change
  const withFake = run('f1', { FORGE_FAKE: '1' });
  // #123: in this project `FORGE_FAKE=1` only makes the FAKE executor's answers —
  // an agent with no fake runner named is a real path, and with no executor on PATH
  // it must fail rather than appear to succeed via the fake.
  assert.notEqual(withFake.status, 0, 'no silent fake success when FORGE_FAKE=1 and no real executor is reachable');
  // without FORGE_FAKE: design must NOT be the fake runner's stub. With no real
  // executor on PATH the run fails / delivers no stub artifact.
  run('f2', {});
  const design = ends('f2').find((e) => e.stage === 'design');
  if (design) {
    assert.notDeepEqual(design.payload.submit?.artifacts, [{ path: 'out/design', kind: 'tree' }], 'a fake-model agent is not silently the fake runner');
    assert.notEqual(design.payload.submit?.summary, 'design done', 'no fake stub answer');
  }
});
