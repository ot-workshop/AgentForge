// Node lifecycle §6 (#流水线:#22): a person opens a run with its acceptance
// criteria (--by/--goal/--acceptance), and only that person accepts it
// (`forge accept`). An agent's `gate.decision` through `forge append` is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;
const OK = "process.stdout.write(JSON.stringify({ v: 1, status: 'ok', artifacts: [], summary: 'ok', evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }) + '\\n');";

function workspace(runnerBody = OK) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-human-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'fixtures', 'fake-runner.js'), runnerBody);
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
const forge = (root, args, fake = '1') => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_FAKE: fake, FORGE_ROOT: root }, encoding: 'utf8' });
const run = (root, extra = [], runId = 'r1', fake = '1') => forge(root, ['run', '--run', runId, '--flow', 'flows/main.yaml', ...extra], fake);
const eventsOf = (root, runId = 'r1') => readEvents(path.join(root, '.forge', 'runs', runId, 'events.jsonl')).events;
const appendLines = (root, runId, lines) => {
  const f = path.join(root, 'ev.jsonl');
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return forge(root, ['append', '--run', runId, '--event-file', f]);
};

test('§6 opening: --by/--goal/--acceptance put a human actor and the criteria on run.start', () => {
  const root = workspace();
  const res = run(root, ['--by', 'shangxinha', '--goal', 'ship the records page', '--acceptance', 'docs/accept.md#A1']);
  assert.equal(res.status, 0, res.stderr);
  const start = eventsOf(root)[0];
  assert.equal(start.type, 'run.start');
  assert.deepEqual(start.actor, { kind: 'human', name: 'shangxinha' });
  assert.equal(start.payload.goal, 'ship the records page');
  assert.equal(start.payload.acceptance, 'docs/accept.md#A1');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
});

test('§6 any one of the three alone is a usage error: no half-opened run, no run directory', () => {
  const root = workspace();
  for (const extra of [['--by', 'x'], ['--goal', 'g'], ['--acceptance', 'a'], ['--by', 'x', '--goal', 'g']]) {
    const res = run(root, extra);
    assert.equal(res.status, 2, extra.join(' '));
    assert.match(res.stdout + res.stderr, /--by, --goal and --acceptance go together/);
  }
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'r1')), 'a refused start leaves no run dir');
});

test('§6 accept: a human verdict lands as gate.decision right after the last stage.end', () => {
  const root = workspace();
  assert.equal(run(root, ['--by', 'shangxinha', '--goal', 'g', '--acceptance', 'docs/accept.md#A1']).status, 0);
  const ac = forge(root, ['accept', 'r1', '--by', 'shangxinha', '--decision', 'pass', '--criteria', 'docs/accept.md#A1', '--note', 'looked right']);
  assert.equal(ac.status, 0, ac.stdout + ac.stderr);
  const evs = eventsOf(root);
  const gate = evs.at(-1);
  assert.equal(gate.type, 'gate.decision');
  assert.deepEqual(gate.actor, { kind: 'human', name: 'shangxinha' });
  assert.equal(gate.stage, 'verify', 'attributed to the step it judged');
  assert.deepEqual(gate.payload, { decision: 'pass', by: 'shangxinha', criteriaRef: 'docs/accept.md#A1', run_id: 'r1', note: 'looked right' });
  // the run is over when a person accepts, so run.end already sits between the
  // judged step's stage.end and the verdict; the verdict names that step.
  const judgedIdx = evs.findLastIndex((e) => e.type === 'stage.end');
  assert.ok(judgedIdx > 0 && judgedIdx < evs.length - 1);
  assert.equal(evs[judgedIdx].stage, 'verify');
  assert.equal(evs.slice(judgedIdx + 1, -1).every((e) => e.type === 'run.end'), true, 'only the run\'s own end lies between');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
});

test('§6 a run without registered criteria cannot be accepted (E_GATE_NO_CRITERIA)', () => {
  const root = workspace();
  assert.equal(run(root).status, 0);
  const ac = forge(root, ['accept', 'r1', '--by', 'shangxinha', '--decision', 'pass', '--criteria', 'docs/accept.md#A1']);
  assert.equal(ac.status, 1);
  assert.match(ac.stdout + ac.stderr, /E_GATE_NO_CRITERIA/);
  assert.ok(!eventsOf(root).some((e) => e.type === 'gate.decision'), 'nothing was written');
});

test('§6 accept refuses a criteria ref other than the registered one (no self-certifying)', () => {
  const root = workspace();
  assert.equal(run(root, ['--by', 'shangxinha', '--goal', 'g', '--acceptance', 'docs/accept.md#A1']).status, 0);
  const ac = forge(root, ['accept', 'r1', '--by', 'shangxinha', '--decision', 'pass', '--criteria', 'docs/accept.md#A2']);
  assert.equal(ac.status, 1);
  assert.match(ac.stdout + ac.stderr, /E_INVALID_ARGS/);
  assert.match(ac.stdout + ac.stderr, /registered/);
  assert.ok(!eventsOf(root).some((e) => e.type === 'gate.decision'));
});

test('§6 an agent cannot write the verdict: gate.decision with a non-human actor is E_GATE_NOT_HUMAN', () => {
  const root = workspace();
  assert.equal(run(root, ['--by', 'shangxinha', '--goal', 'g', '--acceptance', 'docs/accept.md#A1']).status, 0);
  const res = appendLines(root, 'r1', [{ run_id: 'r1', stage: 'verify', actor: { kind: 'agent', name: '员工三号' }, type: 'gate.decision', payload: { decision: 'pass', by: '员工三号', criteriaRef: 'docs/accept.md#A1' } }]);
  assert.equal(res.status, 1);
  assert.match(res.stdout + res.stderr, /E_GATE_NOT_HUMAN/);
  assert.ok(!eventsOf(root).some((e) => e.type === 'gate.decision'), 'the forged verdict is not in the chain');
});

test('§6 accept without --by is a usage error, never a default name', () => {
  const root = workspace();
  assert.equal(run(root, ['--by', 'shangxinha', '--goal', 'g', '--acceptance', 'docs/accept.md#A1']).status, 0);
  const ac = forge(root, ['accept', 'r1', '--decision', 'pass', '--criteria', 'docs/accept.md#A1']);
  assert.equal(ac.status, 2);
  assert.match(ac.stdout + ac.stderr, /--by <name> required/);
});

test('§6 a rerun of a person-opened run stays person-opened and can be accepted', () => {
  // A runner that fails design once. stdout.write + no exit: console.log before
  // process.exit can lose piped output, which is exactly what happened here.
  const root = workspace("const s = process.argv[2]; const m = process.env.FORGE_FAKE; const base = { v: 1, status: 'ok', artifacts: [], summary: s, evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] }; const failed = m === 'fail-design' && s === 'design'; process.stdout.write(JSON.stringify(failed ? { ...base, status: 'failed', evidence: [{ check: 'stub', cmd: 'noop', exit: 1 }] } : base) + String.fromCharCode(10));");
  assert.equal(run(root, ['--by', 'shangxinha', '--goal', 'g', '--acceptance', 'docs/accept.md#A1'], 'r1', 'fail-design').status, 1, 'fail-design fails the run');
  assert.ok(eventsOf(root).some((e) => e.payload?.error?.code === 'E_STAGE_FAILED'), 'and it failed for the stage, not for a malformed Submit');
  const rr = forge(root, ['rerun', '--run', 'r1', '--new-run', 'r2']);
  assert.equal(rr.status, 0, 'rerun: ' + rr.stdout + rr.stderr + ' | r2: ' + eventsOf(root, 'r2').map((e) => e.type + (e.payload?.error ? '#' + e.payload.error.code : '')).join(' '));
  const start = eventsOf(root, 'r2')[0];
  assert.deepEqual(start.actor, { kind: 'human', name: 'shangxinha' }, 'the rerun inherits the human opening');
  assert.equal(start.payload.acceptance, 'docs/accept.md#A1');
  const ac = forge(root, ['accept', 'r2', '--by', 'shangxinha', '--decision', 'pass', '--criteria', 'docs/accept.md#A1']);
  assert.equal(ac.status, 0, ac.stdout + ac.stderr);
  assert.equal(eventsOf(root, 'r2').at(-1).type, 'gate.decision');
});
