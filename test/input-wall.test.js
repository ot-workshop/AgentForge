// Node lifecycle §5 (#流水线:#22): the node runs in its own directory and
// `FORGE_EVENTS` is a read-only snapshot — the live events.jsonl is not what
// the node is handed. The three criteria of the spec, and its counterexample
// ("deleting a variable is not isolation").
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

function workspace(runnerBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wall-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'fixtures', 'fake-runner.js'), runnerBody);
  return root;
}
const forge = (root, args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_FAKE: '1', FORGE_ROOT: root }, encoding: 'utf8' });
const run = (root) => forge(root, ['run', '--run', 'r1', '--flow', 'flows/main.yaml']);
const eventsOf = (root) => readEvents(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).events;
const OK = "process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\\n');";

// The node reports what it could see: cwd, whether cwd/events.jsonl exists,
// whether FORGE_EVENTS is the live file, whether it could append to it.
// It writes ONLY its Submit to stdout (anything else is E_SCHEMA_INVALID).
const PROBE_RUNNER = `
import fs from 'node:fs';
import path from 'node:path';
const f = process.env.FORGE_EVENTS;
const probe = { cwd: path.basename(process.cwd()), cwdHasEvents: fs.existsSync('events.jsonl'), cwdHasChecks: fs.existsSync('checks.lock'), eventsName: path.basename(f ?? ''), eventsIsLive: f ? fs.statSync(f).mode.toString(8).slice(-3) : null };
let appendResult = 'n/a';
if (f) { try { fs.appendFileSync(f, '{"seq":99999,"type":"stage.end","rogue":true}' + String.fromCharCode(10)); appendResult = 'appended'; } catch (e) { appendResult = e.code; } }
probe.appendResult = appendResult;
const __out = JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: JSON.stringify(probe), evidence: [{ check: 'probe', cmd: 'pwd; ls; echo >> $FORGE_EVENTS', exit: 0 }] });
process.stdout.write(__out + String.fromCharCode(10));
`;


test('§5 the node runs in its own directory and FORGE_EVENTS is a snapshot, not the live log', () => {
  const root = workspace(PROBE_RUNNER);
  const res = run(root);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const evs = eventsOf(root);
  const probes = evs.filter((e) => e.type === 'stage.end').map((e) => JSON.parse(e.payload.submit.summary));
  assert.deepEqual(probes.map((p) => p.cwd), ['design@1', 'build@1', 'verify@1'], 'cwd is the node directory, named stage@iteration');
  for (const p of probes) {
    assert.equal(p.cwdHasEvents, false, 'no events.jsonl in the node cwd');
    assert.equal(p.cwdHasChecks, false, 'no checks.lock in the node cwd');
    assert.equal(p.eventsName, 'events.snapshot.jsonl');
    assert.equal(p.eventsIsLive, '444', 'the snapshot is read-only');
    assert.equal(p.appendResult, 'EACCES', 'the node\'s write to the snapshot is refused');
  }
  // 能读：the stage went through normally; the snapshot holds what was sealed so far
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
  const snap = readEvents(path.join(root, '.forge', 'runs', 'r1', 'node', 'build@1', 'events.snapshot.jsonl')).events;
  assert.ok(snap.some((e) => e.type === 'stage.end' && e.stage === 'design'), 'the build node saw the sealed design step');
  // The snapshot is taken when the node is spawned, i.e. after the orchestrator
  // wrote this stage's own stage.start; what the node must NOT see is any later
  // event of this run (its own stage.end, run.end, ...): those do not exist yet.
  assert.ok(snap.some((e) => e.type === 'stage.start' && e.stage === 'build'), 'the snapshot already carries this stage\'s own stage.start (written before the spawn)');
  assert.ok(!snap.some((e) => e.type === 'stage.end' && e.stage === 'build'), 'and nothing of this stage after the spawn');
  // and it is exactly the live log's sealed prefix (same lines, same hashes)
  const liveLines = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl'), 'utf8').split('\n').filter(Boolean);
  const snapLines = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'node', 'build@1', 'events.snapshot.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(snapLines, liveLines.slice(0, snapLines.length), 'the snapshot is the live log\'s own prefix, byte for byte');
  // 改不了: nothing of the node is in the live log
  const raw = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl'), 'utf8');
  assert.ok(!raw.includes('"rogue":true'), 'no rogue line from any node in the live log');
  assert.ok(!evs.some((e) => e.payload?.error?.code === 'E_PERMISSION_GAP'), 'E_PERMISSION_GAP never appears');
});

// The spec's counterexample, kept on purpose: this is NOT the wall working.
// On the same machine and user the live log is reachable through `..`; the
// spec names that gap and it is recorded as 未验. This test pins the real,
// unflattering facts: a node CAN append a whole line to the live log, the run
// does not notice at the time, and only `verify-chain` catches it afterwards
// (E_EVENT_SEQ_GAP). The day a real mount lands, this test must turn red and
// be rewritten to say the write was refused.
const DOTDOT_RUNNER = `
import fs from 'node:fs';
import path from 'node:path';
let liveResult = 'n/a';
try { fs.appendFileSync(path.resolve(process.cwd(), '..', '..', 'events.jsonl'), '{"seq":99998,"type":"stage.end","rogue":true}' + String.fromCharCode(10)); liveResult = 'appended-through-dotdot'; } catch (e) { liveResult = e.code; }
process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: JSON.stringify({ liveResult }), evidence: [{ check: 'probe', cmd: 'echo >> ../../events.jsonl', exit: 0 }] }) + String.fromCharCode(10));
`;

test('§5 counterexample, recorded honestly: a whole line appended through .. lands in the live log (未验); only verify-chain catches it', () => {
  const root = workspace(DOTDOT_RUNNER);
  const res = run(root);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const evs = eventsOf(root);
  // the real stage.end carries a stage; the rogue line has none
  const probe = JSON.parse(evs.find((e) => e.type === 'stage.end' && e.stage === 'design').payload.submit.summary);
  assert.equal(probe.liveResult, 'appended-through-dotdot', 'the gap the spec names: same machine, same user, `..` reaches the live file');
  assert.ok(evs.some((e) => e.seq === 99998 && e.stage === undefined), 'the rogue line is IN the live log: nothing refused it, and the run still ended rc=0');
  const raw = fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl'), 'utf8');
  assert.equal(raw.split('\n').filter((l) => l.includes('"rogue":true')).length, 3, 'one rogue line per stage got in (nothing refused it)');
  const chain = verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl'));
  assert.equal(chain.ok, false, 'the chain is broken');
  assert.equal(chain.error?.code ?? chain.errors?.[0]?.code, 'E_EVENT_SEQ_GAP', 'and verify-chain names it');
  const vc = spawnSync(process.execPath, [FORGE, 'verify-chain', '--run', 'r1'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.equal(vc.status, 1);
  assert.match(vc.stdout + vc.stderr, /E_EVENT_SEQ_GAP/);
});

test('§5 the checker file stays out of the node directory and keeps its before/after hash (A4.4 unchanged)', () => {
  const root = workspace("import fs from 'node:fs';\nconst t = process.env.FORGE_CHECKS_FILE;\nif (t) fs.writeFileSync(t, 'tampered');\nprocess.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\\n');");
  const res = run(root);
  assert.equal(res.status, 1, res.stderr);
  const end = eventsOf(root).find((e) => e.type === 'stage.end');
  assert.equal(end.payload.error.code, 'E_PERMISSION_GAP', 'a node that reaches the checker through the env var is still caught by the hash');
  assert.equal(fs.readFileSync(path.join(root, '.forge', 'runs', 'r1', 'checks.lock'), 'utf8').includes('tampered'), false, 'and the file is put back');
});

// ---- §5 on the real-runtime path (#流水线:#22, 员工一号 3d9f848d item 1) --------------
// The design stage runs through fixtures/design-runtime.js (a fake binary answers,
// never the network). What it must see is the same as the fake runner's: its own
// directory as cwd, no events.jsonl / checks.lock beside it, and none of the
// FORGE_* variables that name the live files. The `..` gap stays 未验 (above).
function runtimeWorkspace(runtimeBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wall-rt-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'agents', 'architect.yaml'), 'name: architect\nlimits:\n  timeout_s: 30\n');
  const bin = path.join(root, 'fake-runtime.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${runtimeBody}\n`, { mode: 0o755 });
  return { root, bin };
}

// The fake runtime reports what it saw; the probe rides on stdout as its reply.
const RUNTIME_PROBE = [
  "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
  "const fs = require('fs'); const path = require('path');",
  "let input = '';",
  "process.stdin.on('data', (c) => (input += c));",
  "process.stdin.on('end', () => {",
  "  const task = JSON.parse(process.env.FORGE_TASK_BOOK || '{\"stage\":\"design\"}');",
  "  const promptNamesCwd = input.includes('create the file') && input.includes(process.cwd());",
  "  const probe = { cwd: path.basename(process.cwd()), promptNamesCwd, taskBookHasRunDir: Boolean(task.stage),",
  "    cwdHasEvents: fs.existsSync('events.jsonl'), cwdHasChecks: fs.existsSync('checks.lock'),",
  "    forgeEnv: Object.keys(process.env).filter((k) => k.startsWith('FORGE_')).sort(), book: Boolean(task.stage) };",
  "  fs.writeFileSync('plan.md', '# Plan\\n');",
  "  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify(probe) } }) + String.fromCharCode(10));",
  "});",
].join('\n');

test('§5 real runtime: the node runs in its own directory, no live files beside it, no FORGE_EVENTS in its env', () => {
  const { root, bin } = runtimeWorkspace(RUNTIME_PROBE);
  const res = spawnSync(process.execPath, [FORGE, 'run', '--run', 'rt-wall', '--flow', 'flows/main.yaml', '--runtime', 'design'], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin, FORGE_EVENTS: '/should/not/reach/the/node' }, encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'rt-wall', 'events.jsonl')).events;
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'design');
  const probe = JSON.parse(end.payload.submit.summary);
  assert.equal(probe.cwd, 'design@1', 'cwd is the node directory, named stage@iteration');
  assert.equal(probe.promptNamesCwd, true, 'the prompt names the node directory as cwd');
  assert.equal(probe.book, true, 'the adapter got its task book (FORGE_TASK_BOOK), not stdin');
  assert.equal(probe.cwdHasEvents, false, 'no events.jsonl in the node cwd');
  assert.equal(probe.cwdHasChecks, false, 'no checks.lock in the node cwd');
  assert.deepEqual(probe.forgeEnv, ['FORGE_RUNTIME_BIN', 'FORGE_RUNTIME_STAGE', 'FORGE_RUN_ID'], 'only the adapter\'s own three names reach the runtime; neither the live-file names nor the adapter\'s group-leader marker');
  assert.equal(end.payload.submit.artifacts[0].path, '.forge/runs/rt-wall/node/design@1/plan.md');
  assert.ok(fs.existsSync(path.join(root, '.forge', 'runs', 'rt-wall', 'node', 'design@1', 'plan.md')));
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'rt-wall', 'plan.md')));
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'rt-wall', 'events.jsonl')).ok, true);
});

test('§5 real runtime: the runtime the adapter starts is in the node\'s own group; a timeout reaps it before stage.end', () => {
  // The fake runtime answers `--version`, records its own pgid, then hangs without
  // answering. The timeout must kill the adapter's group (the runtime included)
  // before stage.end is written, and the runtime must have been in the node's
  // group rather than the orchestrator's.
  const tree = [
    "process.argv[2] === '--version' && (console.log('fake-runtime 1.0'), process.exit(0));",
    "const fs = require('fs');",
    "const s = fs.readFileSync('/proc/self/stat', 'utf8');",
    "const f = s.slice(s.lastIndexOf(')') + 2).split(' ');",
    "fs.writeFileSync('runtime-group.json', JSON.stringify({ runtime: process.pid, pgid: Number(f[2]), sid: Number(f[3]), adapter: Number(process.ppid) }));",
    "setInterval(() => {}, 1000);",
  ].join('\n');
  const { root, bin } = runtimeWorkspace(tree);
  fs.writeFileSync(path.join(root, 'agents', 'architect.yaml'), 'name: architect\nlimits:\n  timeout_s: 1\n');
  const res = spawnSync(process.execPath, [FORGE, 'run', '--run', 'rt-hang', '--flow', 'flows/main.yaml', '--runtime', 'design'], {
    cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_RUNTIME_BIN: bin }, encoding: 'utf8', timeout: 30000,
  });
  const infoFile = path.join(root, '.forge', 'runs', 'rt-hang', 'node', 'design@1', 'runtime-group.json');
  try {
    assert.equal(res.status, 1, res.stderr);
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    assert.equal(info.pgid, info.adapter, 'the runtime shares the adapter\'s process group');
    assert.notEqual(info.sid, process.pid, 'that group is the node\'s own session, not the orchestrator\'s');
    const evs = readEvents(path.join(root, '.forge', 'runs', 'rt-hang', 'events.jsonl')).events;
    const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'design');
    assert.equal(end.payload.status, 'failed');
    assert.equal(end.payload.error.code, 'E_RUNTIME_TIMEOUT');
    // stage.end lands only after the group was reaped: the runtime is gone by then.
    // (/proc/<pid> gone, not kill(pid, 0): a zombie whose pid the orchestrator
    // process owns still answers signals until it is reaped, which proves
    // nothing either way.)
    assert.equal(fs.existsSync(`/proc/${info.runtime}`), false, 'the runtime is gone before stage.end');
  } finally {
    try {
      const g = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
      process.kill(-g.pgid, 'SIGKILL');
    } catch { /* already gone */ }
  }
});
