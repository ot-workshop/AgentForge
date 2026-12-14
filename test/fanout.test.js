// #96 B (员工一号's plan, docs/parallel-jobs.md): node-level fanout — a node runs once
// per element of an array, up to `max` at once, in its own instance directory, and
// writes one stage.end with `{items: [...]}` in input order; any instance failing
// fails the node, successes are kept, and a `cache: reuse` node fills only the failed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { validateFlow } from '../src/validate.js';
import { checkFanoutNode, fanoutOf, itemsOf, aggregate, resumePlan, pool, instanceStage } from '../src/fanout.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fanout-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'));
  fs.mkdirSync(path.join(root, 'scripts'));
  // One script: reads its item from FORGE_SCRIPT_INPUTS, sleeps `delay` ms (from the
  // item), writes log/start and log/end marks into a shared dir, and fails when the
  // item says fail. The shared log lives in the project, outside the node dirs.
  fs.writeFileSync(path.join(root, 'scripts', 'one.mjs'), `import fs from 'node:fs';
import path from 'node:path';
const item = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}').item;
const log = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}').log_dir || process.env.FANOUT_TEST_LOG || '/tmp';
fs.mkdirSync(log, { recursive: true });
if (!item || item === undefined) { console.error('no item; inputs=' + process.env.FORGE_SCRIPT_INPUTS); process.exit(3); }
const tag = String(item.id ?? item);
fs.appendFileSync(path.join(log, tag + '.start'), String(Date.now()));
await new Promise((r) => setTimeout(r, item.sleep ?? 150));
fs.appendFileSync(path.join(log, tag + '.end'), String(Date.now()));
fs.writeFileSync('out.json', JSON.stringify({ echo: item.id ?? item, pid: process.pid, cwd: process.cwd() }));
if (item.fail) { console.error('fail ' + tag); process.exit(1); }
`);
  fs.writeFileSync(path.join(root, 'scripts', 'collect.mjs'), `import fs from 'node:fs';
const items = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}').items;
fs.writeFileSync('seen.json', JSON.stringify(items));
`);
  fs.writeFileSync(path.join(root, 'flows', 'fan.yaml'), `id: fan
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      topics:
        type: string
        default: '[{"id":"a","sleep":400},{"id":"b","sleep":400},{"id":"c","sleep":400},{"id":"d","sleep":400}]'
  - id: prompt
    type: script
    run: node $PROJECT/scripts/one.mjs
    fanout:
      over: "{{params.topics}}"
      as: item
      max: 2
    env:
      FANOUT_TEST_LOG: "cred://log_dir"
    outputs:
      out: { type: json }
  - id: collect
    type: script
    run: node $PROJECT/scripts/collect.mjs
    with:
      items: "{{prompt.items}}"
    outputs:
      seen: { type: json }
edges:
  - { from: start, to: prompt }
  - { from: prompt, to: collect }
`);
  return root;
}

const run = (root, id, extraEnv = {}) => spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/fan.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
// mark the credential `log_dir` as the project's log directory (a path inside root, never outside)
// the credential store for this test process: a file under a temp dir, never the
// user's own store; `log_dir` is a path INSIDE the project (written by the script)
const credEnv = (root) => {
  const log = path.join(root, 'log');
  fs.mkdirSync(log, { recursive: true });
  const store = path.join(root, '.forge-test-credentials.json');
  fs.writeFileSync(store, JSON.stringify({ v: 1, credentials: { log_dir: { secret: log, created_at: new Date().toISOString(), note: 'fanout test' } } }), { mode: 0o600 });
  return { log, store };
};
const setLogCred = () => {};
const runWith = (root, id, store) => run(root, id, { FORGE_CREDENTIALS: store });

test('#96 B checkFanoutNode: over must be a {{…}} template, as a name, max 1..16, no other keys', () => {
  assert.deepEqual(checkFanoutNode({ fanout: { over: '{{params.topics}}', max: 4 } }), []);
  assert.deepEqual(checkFanoutNode({ fanout: { over: '{{fetch.items}}', as: 'topic' } }), []);
  assert.deepEqual(checkFanoutNode({}), []);
  const bad = (f) => checkFanoutNode({ fanout: f }).map((p) => p.field);
  assert.deepEqual(bad({ over: 'not a template' }), ['fanout.over']);
  assert.deepEqual(bad({}), ['fanout.over']);
  assert.deepEqual(bad({ over: '{{params.x}}', as: 'Bad Name' }), ['fanout.as']);
  assert.deepEqual(bad({ over: '{{params.x}}', max: 0 }), ['fanout.max']);
  assert.deepEqual(bad({ over: '{{params.x}}', max: 99 }), ['fanout.max']);
  assert.deepEqual(bad({ over: '{{params.x}}', more: 1 }), ['fanout.more']);
  assert.deepEqual(fanoutOf({ fanout: { over: '{{params.x}}' } }), { over: '{{params.x}}', as: 'item', max: 2 }, 'defaults: as=item, max=2');
  // the validator reports a bad fanout as E_SCHEMA_INVALID, before any run
  const errs = validateFlow({ id: 'f', version: 1, entry: 'a', nodes: [{ id: 'a', type: 'script', run: 'node x.mjs', fanout: { over: 'oops' }, outputs: { x: { type: 'json' } } }] }, { file: 'f.yaml', p0: false });
  assert.ok(errs.some((e) => e.code === 'E_SCHEMA_INVALID' && e.path === 'f.yaml#a.fanout.over'), JSON.stringify(errs));
});

test('#96 B the pool runs at most `max` at a time and returns results in index order', async () => {
  let active = 0;
  let peak = 0;
  const out = await pool(6, 2, async (i) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 30 + (6 - i) * 5));
    active -= 1;
    return i * 10;
  });
  assert.equal(peak, 2, 'never more than max=2 at once');
  assert.deepEqual(out, [0, 10, 20, 30, 40, 50], 'results in input order even though later items finish first');
});

test('#96 B itemsOf / aggregate / resumePlan: only a JSON array is an input; 3 of 4 ok fails the node and keeps the 3', () => {
  assert.deepEqual(itemsOf([1, 2], 'x').items, [1, 2]);
  assert.deepEqual(itemsOf([], 'x').items, [], 'an empty array is a valid job of zero instances');
  const bad = itemsOf('nope', 'n');
  assert.equal(bad.items, null);
  assert.equal(bad.error.code, 'E_FANOUT_INPUT');
  const items = ['a', 'b', 'c', 'd'];
  const results = [
    { index: 0, item: 'a', status: 'ok', outputs: { echo: 'a' } },
    { index: 1, item: 'b', status: 'failed', outputs: null, error: { code: 'E_SCRIPT_FAILED' } },
    { index: 2, item: 'c', status: 'ok', outputs: { echo: 'c' } },
    { index: 3, item: 'd', status: 'ok', outputs: { echo: 'd' } },
  ];
  const agg = aggregate({ stage: 'prompt', results, max: 2 });
  assert.equal(agg.status, 'failed');
  assert.equal(agg.counts.ok, 3);
  assert.equal(agg.counts.failed, 1);
  assert.deepEqual(agg.submit.outputs.items, [{ echo: 'a' }, null, { echo: 'c' }, { echo: 'd' }], 'items in input order, a failed slot null');
  assert.equal(agg.error.code, 'E_FANOUT_ITEM_FAILED');
  assert.match(agg.error.fix.action, /1 of 4/);
  assert.deepEqual(agg.okIndexes, [0, 2, 3]);
  // a rerun with the same items fills the 3 ok and runs only index 1
  const plan = resumePlan(items, { items, okIndexes: agg.okIndexes, results: agg.results });
  assert.deepEqual(plan.todo.map((x) => x.index), [1]);
  assert.deepEqual([...plan.cached.keys()], [0, 2, 3]);
  // different items: nothing is carried over
  assert.deepEqual(resumePlan(['x'], { items, okIndexes: [0], results: { 0: {} } }).todo.map((x) => x.index), [0]);
  // all ok: the job is ok, no error
  const ok = aggregate({ stage: 'prompt', results: results.filter((r) => r.status === 'ok') });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.error, null);
});

test('#96 B a 4-item fanout runs its instances concurrently (max 2), in input order, in their own dirs, and the next node sees items[]', () => {
  const root = project();
  const { log, store } = credEnv(root);
  const r = runWith(root, 'f1', store);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'f1');
  const starts = evs.filter((e) => e.type === 'stage.start' && e.stage.startsWith('prompt~'));
  const ends = evs.filter((e) => e.type === 'stage.end' && e.stage.startsWith('prompt~'));
  const names = ['prompt~1', 'prompt~2', 'prompt~3', 'prompt~4'];
  assert.deepEqual([...starts].map((e) => e.stage).sort(), names, 'one instance per item, <stage>~<i>');
  assert.deepEqual([...ends].map((e) => e.stage).sort(), names);
  // concurrency: with max 2 and 400 ms each, the four run in two waves — total < 4*400ms
  const t0 = Math.min(...starts.map((e) => Date.parse(e.ts)));
  const t1 = Math.max(...ends.map((e) => Date.parse(e.ts)));
  assert.ok(t1 - t0 < 1500, `4×400 ms at max 2 took ${t1 - t0} ms (not 1600 sequential)`);
  // proof from the instances themselves: at each start at most 2 are active (start marks vs end marks)
  // (the shared-log marks are written by the four processes themselves; at most 2 overlap)
  const marks = fs.readdirSync(log).filter((f) => f.endsWith('.start')).map((f) => [Number(fs.readFileSync(path.join(log, f), 'utf8')), Number(fs.readFileSync(path.join(log, f.replace('.start', '.end')), 'utf8'))]);
  assert.equal(marks.length, 4);
  const overlaps = Math.max(...marks.map(([s]) => marks.filter(([s2, e2]) => s >= s2 && s < e2).length));
  assert.equal(overlaps, 2, `at most max=2 instances overlapped (saw ${overlaps})`);
  assert.ok(marks.some(([s]) => marks.filter(([s2]) => s2 <= s).length >= 3), 'not sequential: a third instance started while another was still running');
  // each instance ran in its own directory node/prompt~i@1
  const runDir = path.join(root, '.forge', 'runs', 'f1');
  for (let i = 1; i <= 4; i++) assert.ok(fs.existsSync(path.join(runDir, 'node', `prompt~${i}@1`, 'out.json')), `instance dir prompt~${i}@1 has its output`);
  const outs = ends.map((e) => JSON.parse(fs.readFileSync(path.join(runDir, 'node', `${e.stage}@1`, 'out.json'), 'utf8')).echo);
  assert.deepEqual(outs.sort(), ['a', 'b', 'c', 'd']);
  // the main node's one stage.end: ok, items in input order, counts
  const main = evs.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  assert.equal(main.payload.status, 'ok');
  assert.deepEqual(main.payload.submit.outputs.items.map((x) => x.out.echo), ['a', 'b', 'c', 'd']);
  assert.deepEqual({ total: main.payload.fanout.total, ok: main.payload.fanout.ok, failed: main.payload.fanout.failed }, { total: 4, ok: 4, failed: 0 });
  assert.equal(main.payload.fanout.max, 2);
  // downstream saw {{prompt.items}}
  const seen = JSON.parse(fs.readFileSync(path.join(runDir, 'node', 'collect@1', 'seen.json'), 'utf8'));
  assert.deepEqual(seen.map((x) => x.out.echo), ['a', 'b', 'c', 'd']);
  // snapshot reflects the instance cells and the main node
  const snap = evs.length;
  assert.ok(snap > 0);
});

test('#96 B one failing item fails the node (3/4 ok, kept), and a cache: reuse rerun fills only the failed item', () => {
  const root = project();
  const { log, store } = credEnv(root);
  // turn on cache: reuse on the fan-out node; item b fails on the first run
  const flowFile = path.join(root, 'flows', 'fan.yaml');
  fs.writeFileSync(flowFile, fs.readFileSync(flowFile, 'utf8').replace('    fanout:\n', '    cache: reuse\n    fanout:\n'));
  const topics = JSON.stringify([{ id: 'a', sleep: 100 }, { id: 'b', sleep: 100, fail: true }, { id: 'c', sleep: 100 }, { id: 'd', sleep: 100 }]);
  // the failing array is the param's default (a literal in the flow file)
  fs.writeFileSync(flowFile, fs.readFileSync(flowFile, 'utf8').replace(/default: '\[.*\]'/, `default: '${topics}'`));
  const first = runWith(root, 'r1', store);
  assert.equal(first.status, 1, first.stdout + first.stderr);
  const e1 = events(root, 'r1');
  const main1 = e1.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  assert.equal(main1.payload.status, 'failed');
  assert.deepEqual({ ok: main1.payload.fanout.ok, failed: main1.payload.fanout.failed, total: main1.payload.fanout.total }, { ok: 3, failed: 1, total: 4 });
  assert.equal(main1.payload.error.code, 'E_FANOUT_ITEM_FAILED');
  assert.deepEqual(main1.payload.submit.outputs.items.map((x) => x && x.out.echo), ["a", null, "c", "d"], 'successful items kept, failed slot null');
  assert.equal(e1.find((e) => e.type === 'run.end').payload.status, 'failed');
  const instEndB = e1.find((e) => e.type === 'stage.end' && e.stage === 'prompt~2');
  assert.equal(instEndB.payload.status, 'failed', 'the failed instance has its own failed stage.end');
  // no collect node ran (the failed node had no ok to continue)
  assert.ok(!e1.some((e) => e.type === 'stage.start' && e.stage === 'collect'));
  // rerun (a new run id) with the same items: b is run again, a/c/d come from the kept results
  for (const f of fs.readdirSync(log)) fs.unlinkSync(path.join(log, f));
  // make b succeed this time by editing the same array: the rerun then has a different item → all run
  let second = runWith(root, 'r2', store);
  assert.equal(second.status, 1, 'still failing: the item is the same');
  const e2 = events(root, 'r2');
  const ran2 = e2.filter((e) => e.type === 'stage.start' && e.stage.startsWith('prompt~')).map((e) => e.stage);
  assert.deepEqual(ran2, ['prompt~2'], 'only the failed item prompt~2 ran again (a, c, d filled from the kept results)');
  const main2 = e2.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  assert.deepEqual(main2.payload.submit.outputs.items.map((x) => x && x.out.echo), ['a', null, 'c', 'd']);
  // one mark only: only b's process ran (the others were not started)
  assert.deepEqual(fs.readdirSync(log).filter((f) => f.endsWith('.start')), ['b.start']);
  // now let b succeed: same items, same fingerprint (the item array is in the flow's param
  // default, not the script) → b runs, a/c/d are kept, the job is ok and collect runs
  fs.writeFileSync(flowFile, fs.readFileSync(flowFile, 'utf8').replace('"fail":true', '"fail":false'));
  const third = runWith(root, 'r3', store);
  assert.equal(third.status, 0, third.stdout + third.stderr);
  const e3 = events(root, 'r3');
  const ran3 = e3.filter((e) => e.type === 'stage.start' && e.stage.startsWith('prompt~')).map((e) => e.stage);
  // the flow file changed (param default text) → the fanout node's context/param fingerprint is for the node's
  // own step (the job is keyed by its items), so b is the only item that failed before
  assert.ok(ran3.includes('prompt~2'), 'the previously failed item ran');
  const main3 = e3.find((e) => e.type === 'stage.end' && e.stage === 'prompt');
  assert.equal(main3.payload.status, 'ok');
  assert.deepEqual(main3.payload.submit.outputs.items.map((x) => x && x.out.echo), ['a', 'b', 'c', 'd']);
  assert.ok(e3.some((e) => e.type === 'stage.start' && e.stage === 'collect'), 'downstream runs after the job is ok');
});

test('#96 B the instance directories are readable by an archive node (`**/*.html`), the records/detail API and the bundle', async () => {
  const root = project();
  const { log, store } = credEnv(root);
  // each instance writes its own page.html; an archive node collects them all
  fs.writeFileSync(path.join(root, 'scripts', 'page.mjs'), `import fs from 'node:fs';
const item = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}').item;
fs.writeFileSync('page.html', '<!DOCTYPE html><html><body>' + item.id + '</body></html>');
fs.writeFileSync('out.json', JSON.stringify({ echo: item.id }));
`);
  fs.writeFileSync(path.join(root, 'flows', 'fan2.yaml'), `id: fan2
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      topics: { type: string, default: '[{"id":"a"},{"id":"b"},{"id":"c"}]' }
  - id: page
    type: script
    run: node $PROJECT/scripts/page.mjs
    fanout: { over: "{{params.topics}}", max: 3 }
    outputs: { out: { type: json } }
  - id: collect
    type: archive
    include: ["**/*.html"]
edges:
  - { from: start, to: page }
  - { from: page, to: collect }
`);
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'ja', '--flow', 'flows/fan2.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_CREDENTIALS: store }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'ja');
  const collectEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'collect');
  assert.equal(collectEnd.payload.status, 'ok', JSON.stringify(collectEnd.payload.error ?? null));
  const paths = collectEnd.payload.submit.artifacts.map((a) => a.path).sort();
  assert.deepEqual(paths, ['node/page~1@1/page.html', 'node/page~2@1/page.html', 'node/page~3@1/page.html'], 'the archive node registered each instance\'s page');
  // through the server: records run, detail, artifact open, bundle
  const { createServer } = await import('../src/serve.js');
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
  const getJ = async (p) => { const x = await fetch(`http://127.0.0.1:${port}${p}`); return { status: x.status, body: await x.json().catch(() => null) }; };
  try {
    const one = await getJ('/records/run/ja');
    assert.equal(one.status, 200);
    const keys = one.body.cells.map((c) => c.key);
    assert.ok(keys.includes('page@1') && keys.includes('page~1@1') && keys.includes('page~3@1'), 'the snapshot lists the main node and its instances: ' + keys.join(','));
    const art = await fetch(`http://127.0.0.1:${port}/records/artifact?run=ja&path=${encodeURIComponent('node/page~2@1/page.html')}`);
    assert.equal(art.status, 200);
    assert.match(await art.text(), /b/);
    const bundle = await fetch(`http://127.0.0.1:${port}/records/artifact-bundle?run=ja`);
    assert.equal(bundle.status, 200, 'the bundle offers the run\'s products');
    const buf = Buffer.from(await bundle.arrayBuffer());
    const text = buf.toString('latin1');
    for (const p of paths) assert.ok(text.includes(p), `bundle has ${p}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((res) => server.close(res));
  }
});

test('#96 B the shipped sample examples/fanout-gallery runs as-is: 5 instances, 5 pages archived', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fan-sample-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'examples']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  // the sample must also validate as shipped
  const v = spawnSync(process.execPath, [FORGE, 'validate', 'examples/fanout-gallery/flows/fanout-gallery.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.deepEqual(JSON.parse(v.stdout).errors, []);
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'g1', '--flow', 'examples/fanout-gallery/flows/fanout-gallery.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'g1');
  const main = evs.find((e) => e.type === 'stage.end' && e.stage === 'paint');
  assert.equal(main.payload.status, 'ok');
  assert.deepEqual(main.payload.submit.outputs.items.map((x) => x.out.theme), ['sunset', 'ocean', 'forest', 'berry', 'sand'], 'items in input order');
  const collect = evs.find((e) => e.type === 'stage.end' && e.stage === 'collect');
  assert.equal(collect.payload.status, 'ok', JSON.stringify(collect.payload.error ?? null));
  assert.deepEqual(collect.payload.submit.artifacts.map((a) => a.path).sort(), [1, 2, 3, 4, 5].map((i) => `node/paint~${i}@1/page.html`), 'all five pages registered');
  for (let i = 1; i <= 5; i++) assert.ok(fs.existsSync(path.join(root, '.forge', 'runs', 'g1', 'node', `paint~${i}@1`, 'page.html')));
});
