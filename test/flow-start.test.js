// #43 ②: the flow's start node — `type: start`, configuration only (params,
// triggers, concurrency), never a stage. A flow from before #43 keeps running and
// says so; the migrated samples run exactly as they did.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';
import { validateFlow } from '../src/validate.js';
import { flowConfigOf, startSummary } from '../src/flow-start.js';
import { scheduledFlows } from '../src/triggers.js';
import { parseYaml } from '../src/yamlish.js';

const ROOT = new URL('..', import.meta.url).pathname;
const FORGE = path.join(ROOT, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-start-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'connectors', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  // #123: the fake runner is chosen by `runtime.runner: fake` (provider: fake alone
  // no longer fakes). These tests run with FORGE_FAKE=1 against the fake runner.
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
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
const proj = project();
const v = (doc, file = 'flows/x.yaml', root = proj) => validateFlow(doc, { file, projectDir: root });

const LEGACY = `# a flow from before #43: params at the top level, no start node
id: legacy
version: 1
entry: design
params:
  topic: { type: string, default: ai }
  feed: { type: string, default: "" }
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

const STARTED = `id: started
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      topic: { type: string, default: ai }
      feed: { type: string, default: "" }
    triggers:
      - { type: schedule, cron: "0 8 * * *", params: { topic: news } }
    concurrency: 2
  - id: design
    uses: block:design@1
    with:
      request: "{{params.topic}}"
  - id: build
    uses: block:build@1
  - id: verify
    uses: block:verify@1
edges:
  - from: start
    to: design
  - from: design
    to: build
  - from: build
    to: verify
`;

test('#43 ② a start node carries params/triggers/concurrency and validates clean', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'started.yaml'), STARTED);
  assert.deepEqual(v(yamlOf(root, 'flows/started.yaml'), 'flows/started.yaml', root).map((e) => e.code), []);
  const cfg = flowConfigOf(yamlOf(root, 'flows/started.yaml'));
  assert.equal(cfg.concurrency, 2);
  assert.deepEqual(Object.keys(cfg.params).sort(), ['feed', 'topic']);
  assert.deepEqual(startSummary(yamlOf(root, 'flows/started.yaml')).triggers, { count: 1, cron: ['0 8 * * *'] });
});

test('#43 ② the start node rules: one start, id start, nothing executable, entry, degrees', () => {
  const base = yamlOf(proj, null, STARTED);
  const codes = (doc) => v(doc).map((e) => `${e.code}:${e.fix?.action?.split(':')[0] ?? ''}`);
  const withNodes = (nodes, edges = [{ from: 'start', to: 'design' }], entry = 'start') => ({ ...base, nodes, edges, entry });
  const [start, design, build, verify] = base.nodes;
  // two starts
  assert.ok(codes(withNodes([start, { id: 'start2', type: 'start' }, design, build, verify], [{ from: 'start', to: 'start2' }, { from: 'start2', to: 'design' }])).some((x) => x.includes('duplicate-start')));
  // a node called start that is not the start node
  assert.ok(codes(withNodes([{ ...start, type: undefined }, design, build, verify])).some((x) => x.startsWith('E_SCHEMA_INVALID')));
  // executable fields on it
  for (const field of [{ uses: 'block:design@1' }, { run: 'node x.mjs' }, { test: { from: 'x', includes: 'y' } }, { runtime: { runner: 'opencode' } }, { with: {} }]) {
    assert.ok(codes(withNodes([{ ...start, ...field }, design, build, verify])).some((x) => x.includes('start-not-executable')), JSON.stringify(field));
  }
  // a goal on the start node: the goal is the person's
  assert.ok(codes(withNodes([{ ...start, goal: 'look at the news' }, design, build, verify])).some((x) => x.includes('a goal belongs to the person')));
  // entry must be the start node
  assert.ok(codes(withNodes([start, design, build, verify], [{ from: 'start', to: 'design' }], 'design')).some((x) => x.includes('entry names the start node')));
  // an incoming edge
  assert.ok(codes(withNodes([start, design, build, verify], [{ from: 'start', to: 'design' }, { from: 'verify', to: 'start' }])).some((x) => x.includes('start-in-degree')));
  // zero or two outgoing edges
  assert.ok(codes(withNodes([start, design, build, verify], [])).some((x) => x.includes('start-out-degree')));
  assert.ok(codes(withNodes([start, design, build, verify], [{ from: 'start', to: 'design' }, { from: 'start', to: 'build' }])).some((x) => x.includes('start-out-degree')));
  // concurrency bounds
  for (const c of [0, 33, 1.5, 'two']) assert.ok(codes(withNodes([{ ...start, concurrency: c }, design, build, verify])).some((x) => x.includes('concurrency')), String(c));
  // params/triggers left at the top level next to a start node
  assert.deepEqual(v({ ...base, params: { a: { type: 'string' } } }).map((e) => e.fix?.field), ['params']);
  assert.deepEqual(v({ ...base, triggers: [] }).map((e) => e.fix?.field), ['triggers']);
  // no entry at all: the start node is the only source
  assert.deepEqual(v({ ...base, entry: undefined }).map((e) => e.code), []);
});

test('#43 ② a flow from before the start node still runs: a warning on validate and on run, never silent', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'legacy.yaml'), LEGACY);
  const val = forge(root, ['validate', 'flows/legacy.yaml', '--json']);
  assert.equal(val.status, 0, val.stdout + val.stderr);
  const body = JSON.parse(val.stdout);
  assert.deepEqual(body.errors.filter((e) => e.code === 'E_START_REQUIRED').map((e) => [e.code, e.severity]), [['E_START_REQUIRED', 'warn']]);
  // and the validator does not stop there: the flow as written is otherwise sound
  assert.ok(!body.errors.some((e) => e.severity === 'block'), JSON.stringify(body.errors));
  const r = forge(root, ['run', '--run', 'legacy1', '--flow', 'flows/legacy.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /warn: E_START_REQUIRED/, 'the person who runs it sees the warning');
  const evs = events(root, 'legacy1');
  assert.deepEqual(evs.filter((e) => e.type === 'stage.start').map((e) => e.stage), ['design', 'build', 'verify']);
  assert.deepEqual(evs.find((e) => e.type === 'run.start').payload.start, { node: null, legacy: true, params: ['feed', 'topic'], triggers: { count: 0, cron: [] }, concurrency: 10 });
});

test('#43 ② a run starts at the start node\'s edge: no stage of its own, its configuration on run.start', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'started.yaml'), STARTED);
  const r = forge(root, ['run', '--run', 's1', '--flow', 'flows/started.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /E_START_REQUIRED/, 'a migrated flow carries no warning');
  const evs = events(root, 's1');
  assert.deepEqual(evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`), ['design@1', 'build@1', 'verify@1']);
  assert.ok(!evs.some((e) => e.stage === 'start'), 'the start node is never a stage');
  assert.deepEqual(evs.find((e) => e.type === 'run.start').payload.start, { node: 'start', params: ['feed', 'topic'], triggers: { count: 1, cron: ['0 8 * * *'] }, concurrency: 2 });
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 's1', 'events.jsonl')).ok, true);
  // rerun continues from a chosen step of a started flow too
  const rr = forge(root, ['rerun', '--run', 's1', '--new-run', 's2', '--from', 'build']);
  assert.equal(rr.status, 0, rr.stdout + rr.stderr);
  // a rerun keeps the original's own iteration numbers (the resumed cell keeps its
  // number; the one after it is one more)
  assert.deepEqual(events(root, 's2').filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`), ['build@1', 'verify@2']);
});

test('#43 ② the four samples are on the start node and read their params there', () => {
  const root = project();
  fs.cpSync(path.join(ROOT, 'examples', 'web-digest'), path.join(root, 'examples', 'web-digest'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'examples', 'daily-news'), path.join(root, 'examples', 'daily-news'), { recursive: true });
  for (const f of ['flows/main.yaml', 'flows/bugfix.yaml', 'examples/daily-news/flows/daily.yaml', 'examples/web-digest/flows/web-digest.yaml']) {
    const r = forge(root, ['validate', f]);
    assert.equal(r.stdout.trim(), '{"errors":[]}', `${f}: ${r.stdout}${r.stderr}`);
  }
  // web-digest's params came from its start node: the run records them (the analyze
  // node has no executor in this copy, so the run stops there — the point is the params)
  forge(root, ['run', '--run', 'wd', '--flow', 'examples/web-digest/flows/web-digest.yaml', '--param', 'out_dir=site-wd']);
  const start = events(root, 'wd').find((e) => e.type === 'run.start');
  assert.deepEqual(start.payload.params, { goal: '采这个站每天的新闻标题与链接', feed_url: '', list_url: '', out_dir: 'site-wd' });
  assert.deepEqual(start.payload.start, { node: 'start', params: ['feed_url', 'goal', 'list_url', 'out_dir'], triggers: { count: 0, cron: [] }, concurrency: 10 });
  // a required param is still judged (daily-news: source is required)
  const missing = forge(root, ['run', '--run', 'dn', '--flow', 'examples/daily-news/flows/daily.yaml']);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout + missing.stderr, /E_INVALID_ARGS|source/);
});

test('#43 ② triggers declared on the start node are the ones the server schedules', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'sched.yaml'), 'id: sched\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    triggers:\n      - { type: schedule, cron: "0 8 * * *", params: {} }\n  - id: design\n    uses: block:design@1\nedges:\n  - from: start\n    to: design\n');
  const flows = scheduledFlows(root);
  assert.deepEqual(flows.map((f) => [f.flow, f.cron]), [['flows/sched.yaml', '0 8 * * *']]);
});

// Parse a literal document (or a file under `root`): the validator works on the
// parsed document, the tests write YAML and judge the parse.
function yamlOf(root, rel, literal) {
  const text = literal !== undefined ? literal : fs.readFileSync(path.join(root, rel), 'utf8');
  return parseYaml(text);
}
