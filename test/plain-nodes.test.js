// Plain (non-agent) nodes (#流水线:#29): `type: script` and `type: judge`.
//   script: one command, no shell, its own directory, the stage deadline, JSON
//           outputs as <name>.json; a loop back to it is bounded like any node
//   judge:  a literal rule over an earlier output or stage.iteration; no process,
//           no model; its verdict is the stage status, so `on:` edges branch on it
// Nothing here calls a model; the scripts are local test fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';
import { parseScriptCommand, evalJudge, checkJudgeTest, checkPlainNode } from '../src/plain.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

const FLOW_SHOP = `id: shop
version: 1
entry: count
nodes:
  - id: count
    type: script
    run: node $PROJECT/pscripts/count.mjs
    outputs:
      items: { type: json }
      tries: { type: number }
  - id: enough
    type: judge
    test:
      from: count.items
      count: { gte: 3 }
  - id: done
    type: script
    run: node $PROJECT/pscripts/note.mjs
    with:
      items: "{{count.items}}"
    outputs:
      note: { type: json }
edges:
  - from: count
    to: enough
  - from: enough
    to: done
    on: { from: check.result, status: pass }
  - from: enough
    to: count
    on: { from: check.result, status: fail }
    max_iterations: MAXITER
    on_exhausted: fail
`;

function project({ flow = FLOW_SHOP.replace('MAXITER', '2'), params = 'params:\n  topic: { type: string, default: ai }\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plain-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'package.json', 'fixtures', 'prompts']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'));
  fs.mkdirSync(path.join(root, 'pscripts'));
  fs.writeFileSync(path.join(root, 'flows', 'shop.yaml'), flow.replace('entry: count', `${params}entry: count`));
  for (const f of ['count.mjs', 'note.mjs', 'fail.mjs', 'echo-inputs.mjs']) {
    fs.copyFileSync(path.join(REPO, 'tools', 'test-scripts', f), path.join(root, 'pscripts', f));
  }
  const forge = (args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  return { root, forge };
}
const eventsOf = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;

test('#29 schema: a script command never goes through a shell; a judge rule is literal', () => {
  assert.deepEqual(parseScriptCommand('node x.mjs --a 1').argv, ['node', 'x.mjs', '--a', '1']);
  for (const bad of ['bash -c "x"', 'x | y', 'x > f', 'x && y', 'x $(id)', 'x `id`', 'x *']) {
    assert.ok(parseScriptCommand(bad).problems.length, bad);
  }
  // #58 (员工一号 74e4fea2): inline code is not a script — -e / --eval / -c are refused
  // when they are an argument, so a model's `node -e "…"` cannot slip in as a script
  for (const bad of ['node -e "console.log(1)"', 'node --eval 1', 'node -c x', 'python3 -c print(1)']) {
    assert.ok(parseScriptCommand(bad).problems.length, bad);
    assert.match(parseScriptCommand(bad).problems[0].action, /inline code/);
  }
  for (const ok of ['node -v', 'node --check a.mjs', 'node $PROJECT/scripts/x.mjs', 'cat -n $NODE_DIR/a.txt']) {
    assert.deepEqual(parseScriptCommand(ok).problems, [], ok);
  }
  // only node/python treat -e / -c as code; elsewhere they are ordinary flags
  for (const ok of ['docker run -e FOO=1 alpine:3', 'find $PROJECT -name index.html -exec grep -c a {}', 'node --expose-gc $PROJECT/scripts/x.mjs']) {
    assert.deepEqual(parseScriptCommand(ok).problems, [], ok);
  }
  for (const bad of ['node --eval=1', 'python3 -c pass']) {
    assert.match(parseScriptCommand(bad).problems[0]?.action ?? '', /inline code/, bad);
  }
  assert.deepEqual(checkJudgeTest({ from: 'a.items', count: { gte: 3 } }), []);
  assert.ok(checkJudgeTest({ from: 'a.items' }).length, 'a judge needs a check');
  assert.ok(checkJudgeTest({ from: 'a.items', count: {} }).length, 'an empty range is not a rule');
  assert.ok(checkJudgeTest({ from: 'a.items', frobnicate: 1 }).length, 'an unknown check is refused');
  assert.ok(checkJudgeTest({ from: 'a.items', equals: 1, len: 2 }).length, 'equals is used alone');
  assert.deepEqual(checkPlainNode({ id: 'x', type: 'judge', test: { from: 'stage.iteration', gte: 2 } }), []);
  assert.ok(checkPlainNode({ id: 'x', type: 'script', run: 'node a.mjs', uses: 'block:build@1' }).length, 'no uses on a plain node');
  assert.ok(checkPlainNode({ id: 'x', type: 'nope' }).length, 'unknown type');
});

test('#29 judge: each check reads one value and says whether the rule holds', () => {
  const v = (value) => (ref) => (ref === 'n.items' ? { value } : { missing: true });
  assert.equal(evalJudge({ from: 'n.items', count: { gte: 3 } }, v(['a', 'b', 'c'])).status, 'ok');
  assert.equal(evalJudge({ from: 'n.items', count: { gte: 3 } }, v(['a'])).status, 'failed');
  assert.equal(evalJudge({ from: 'n.items', len: 2 }, v(['a', 'b'])).status, 'ok');
  assert.equal(evalJudge({ from: 'n.items', includes: 'b' }, v('abc')).status, 'ok');
  assert.equal(evalJudge({ from: 'n.items', equals: 5 }, v(5)).status, 'ok');
  assert.equal(evalJudge({ from: 'n.items', number: { gt: 0.5 } }, v(0.7)).status, 'ok');
  assert.equal(evalJudge({ from: 'n.items', count: { gte: 1 } }, v(undefined)).status, 'failed', 'no value is not a pass');
  assert.equal(evalJudge({ from: 'n.items', count: { gte: 1 } }, v('x')).status, 'failed', 'count needs a list');
});

test('#29 end to end: script → judge (false) → loop back (bounded) → judge (true) → script; chain verifies', () => {
  const { root, forge } = project();
  const r = forge(['run', '--run', 's1', '--flow', 'flows/shop.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = eventsOf(root, 's1');
  const kinds = evs.map((e) => `${e.type}:${e.stage ?? '-'}@${e.iteration ?? '-'}`);
  assert.deepEqual(kinds, [
    'run.start:-@-',
    'stage.start:count@1', 'stage.end:count@1',
    'stage.start:enough@1', 'stage.end:enough@1',
    'flow.goto:enough@1',
    'stage.start:count@2', 'stage.end:count@2',
    'stage.start:enough@2', 'stage.end:enough@2',
    'stage.start:done@1', 'stage.end:done@1',
    'run.end:-@-',
  ]);
  assert.equal(evs[4].payload.status, 'failed', 'the judge was false on the first pass');
  assert.equal(evs[4].payload.submit.status, 'failed');
  assert.match(evs[4].payload.submit.summary, /count of count\.items is 1/);
  assert.equal(evs[4].payload.error.code, 'E_JUDGE_FALSE');
  assert.equal(evs[5].payload.to, 'count');
  assert.equal(evs[9].payload.status, 'ok', 'true on the second pass');
  assert.equal(evs[12].payload.status, 'ok');
  // the script really ran in its own node dir and left JSON outputs there
  const note = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 's1', 'node', 'done@1', 'note.json'), 'utf8'));
  assert.ok(note.keys.includes('items'), 'the earlier output came through {{count.items}}');
  assert.ok(Array.isArray(note.got), 'and it was the second pass of the loop (3 items, not 1)');
  assert.equal(note.got.length, 3);
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 's1', 'events.jsonl')).ok, true);
});

test('#29 the loop bound applies to a plain node: past max_iterations the run stops after the judge', () => {
  // A script that never has enough, so the bound is what stops the run.
  const flow = FLOW_SHOP.replace('MAXITER', '1').replace('pscripts/count.mjs', 'pscripts/fail-count.mjs');
  const { root, forge } = project({ flow });
  fs.copyFileSync(path.join(REPO, 'tools', 'test-scripts', 'count.mjs'), path.join(root, 'pscripts', 'fail-count.mjs'));
  const f = path.join(root, 'pscripts', 'fail-count.mjs');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace("tries >= 2 ? ['a', 'b', 'c'] : ['a']", "['a']"));
  const r = forge(['run', '--run', 's2', '--flow', 'flows/shop.yaml']);
  assert.equal(r.status, 1);
  const evs = eventsOf(root, 's2');
  const stages = [...new Set(evs.map((e) => e.stage).filter(Boolean))];
  assert.deepEqual(stages, ['count', 'enough'], 'the loop stays between count and enough');
  assert.equal(evs.filter((e) => e.stage === 'enough' && e.type === 'stage.end').length, 2, 'two passes of the judge; no third count');
  const end = evs.at(-1);
  assert.equal(end.type, 'run.end');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.status, 'failed');
  assert.ok(!evs.some((e) => e.stage === 'done'));
  // the items never reached 3 in one try, so the judge is false both times.
  assert.deepEqual(evs.filter((e) => e.stage === 'enough' && e.type === 'stage.end').map((e) => e.payload.status), ['failed', 'failed']);
});

test('#29 a failing script is E_SCRIPT_FAILED with its exit and stderr, and no next stage starts', () => {
  const flow = FLOW_SHOP.replace('pscripts/count.mjs', 'pscripts/fail.mjs').replace(/  - id: enough[\s\S]*?\n  - id: done/, '  - id: done').replace(/edges:[\s\S]*$/, 'edges:\n  - from: count\n    to: done\n');
  const { root, forge } = project({ flow });
  const r = forge(['run', '--run', 's3', '--flow', 'flows/shop.yaml']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const evs = eventsOf(root, 's3');
  const end = evs.find((e) => e.type === 'stage.end');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_SCRIPT_FAILED');
  assert.equal(end.payload.error.fix.exit, 3);
  assert.match(end.payload.error.fix.detail, /this script always fails/);
  assert.deepEqual(end.payload.error.fix.missing, ['items', 'tries']);
  assert.ok(!evs.some((e) => e.stage === 'done'), 'the failed node stops the run');
});

test('#29 validate refuses a plain node with a shell command or an unknown check', () => {
  const badShell = FLOW_SHOP.replace('node $PROJECT/pscripts/count.mjs', 'bash -c "echo hi > items.json"');
  const { forge } = project({ flow: badShell });
  const r = forge(['validate', 'flows/shop.yaml', '--json']);
  assert.equal(r.status, 1);
  const errs = JSON.parse(r.stdout).errors;
  assert.ok(errs.some((e) => e.code === 'E_SCHEMA_INVALID' && /shell/.test(e.fix.action)), r.stdout);

  const badJudge = FLOW_SHOP.replace('count: { gte: 3 }', 'frobnicate: 3');
  const { forge: forge2 } = project({ flow: badJudge });
  const r2 = forge2(['validate', 'flows/shop.yaml', '--json']);
  assert.equal(r2.status, 1);
  assert.ok(JSON.parse(r2.stdout).errors.some((e) => e.code === 'E_SCHEMA_INVALID'), r2.stdout);
});

test('#34 a plain node gets flow params: {{params.x}} in with: is the value, and in run: it is expanded too', () => {
  const flow = `id: p
version: 1
entry: one
params:
  where: { type: string, default: from-param }
nodes:
  - id: one
    type: script
    run: node $PROJECT/pscripts/echo-inputs.mjs {{params.where}}
    with:
      from_param: "{{params.where}}"
    outputs:
      got: { type: json }
edges: []
`;
  const { root, forge } = project({ flow });
  const r = forge(['run', '--run', 'p1', '--flow', 'flows/shop.yaml', '--param', 'where=chosen']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const got = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'p1', 'node', 'one@1', 'got.json'), 'utf8'));
  assert.deepEqual(got.inputs, { from_param: 'chosen' }, 'with: carries the param value, not a reference');
  assert.deepEqual(got.argv, ['chosen'], 'run: expands {{params.x}} too');
});

test('#34 a plain node run, into a fresh .forge, writes no "undefined" block into the manifest', () => {
  const flow = `id: p
version: 1
entry: one
nodes:
  - id: one
    type: script
    run: node $PROJECT/pscripts/note.mjs
    outputs:
      note: { type: json }
edges: []
`;
  const { root, forge } = project({ flow });
  const r = forge(['run', '--run', 'm1', '--flow', 'flows/shop.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const runsDir = path.join(root, '.forge', 'runs');
  const first = fs.readdirSync(runsDir);
  assert.deepEqual(first, ['m1'], 'the project started with no runs at all');
  const manifest = JSON.parse(fs.readFileSync(path.join(runsDir, 'm1', 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.blocks), [], 'a script node has no block content to record');
});


