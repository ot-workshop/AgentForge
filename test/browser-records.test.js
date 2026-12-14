// #57/#58: the records page in a REAL browser — the graph and the picked step's
// detail side by side, the rerun command on a failed step, and the detail surviving
// the live redraw. Skips with its reason when no browser is configured (see
// test/support/browser.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { browserOrNull, launch, runInPage } from './support/browser.mjs';

const REPO = new URL('..', import.meta.url).pathname;
const browser = browserOrNull();

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-records-browser-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'docs', 'examples', 'ui']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  return root;
}

// one failed run: analyze ok, check failed
function writeRun(root) {
  const dir = path.join(root, '.forge', 'runs', 'probe-run');
  fs.mkdirSync(dir, { recursive: true });
  const ev = (seq, stage, type, payload) => ({ v: 1, seq, ts: new Date(Date.UTC(2026, 11, 3, 12, 0, seq)).toISOString(), run_id: 'probe-run', stage, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' }, type, payload });
  const list = [
    ev(1, null, 'run.start', { flow: 'x' }),
    ev(2, 'analyze', 'stage.start', { timeout_s: 300 }),
    ev(3, 'analyze', 'stage.end', { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [], outputs: { plan: { kind: 'feed' } }, runtime: { name: 'claude', duration_ms: 1000, usage: { input_tokens: 100, output_tokens: 20, total_cost_usd: 0.01 } } } }),
    ev(4, 'check', 'stage.start', { timeout_s: null }),
    ev(5, 'check', 'stage.end', { status: 'failed', submit: { v: 1, status: 'failed', artifacts: [], summary: 's', evidence: [], runtime: { name: 'script', duration_ms: 81 } }, error: { code: 'E_JUDGE_FALSE', fix: { action: 'fix the rule' } } }),
    ev(6, null, 'run.end', { status: 'failed', code: 'E_JUDGE_FALSE', stage: 'check' }),
  ];
  let prev = null;
  const out = [];
  for (const e of list) {
    e.prev = prev;
    const h = 'sha256:' + createHash('sha256').update(JSON.stringify(e)).digest('hex');
    e.hash = h;
    prev = h;
    out.push(JSON.stringify(e));
  }
  fs.writeFileSync(path.join(dir, 'events.jsonl'), out.join('\n') + '\n');
}

function serve(root) {
  return new Promise((resolve, reject) => {
    const port = 30000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [path.join(root, 'bin', 'forge.js'), 'serve', '--port', String(port)], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('error', reject);
    let tries = 0;
    const wait = async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return resolve({ port, close: () => child.kill('SIGTERM') }); } catch { /* not up */ }
      if (++tries > 80) return reject(new Error(`serve did not start: ${out}`));
      setTimeout(wait, 150);
    };
    wait();
  });
}

test(`#57 the records page: the picked step opens beside the graph, a failed step shows its rerun command, a redraw keeps it${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  writeRun(root);
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/records#probe-run`, `(async () => {
      const square = (k) => [...document.querySelectorAll('#graph g.node')].find((g) => g.dataset.step === k);
      square('check@1').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const first = {
        head: document.querySelector('#node-detail .nd-head')?.textContent?.slice(0, 40),
        sections: [...document.querySelectorAll('#node-detail h4')].map((h) => h.textContent),
        rerun: document.querySelector('#node-detail .nd-rerun code')?.textContent ?? null,
        graphVisible: document.querySelectorAll('#graph g.node').length,
      };
      // #57: a live redraw of the step table must not take the detail away
      await new Promise((r) => setTimeout(r, 2600));
      const afterRedraw = document.querySelector('#node-detail .nd-head')?.textContent?.slice(0, 40) ?? null;
      square('analyze@1').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const okStep = {
        head: document.querySelector('#node-detail .nd-head')?.textContent?.slice(0, 40),
        rerun: document.querySelector('#node-detail .nd-rerun code')?.textContent ?? null,
        usageShown: /输入 100/.test(document.getElementById('node-detail').textContent),
      };
      return JSON.stringify({ first, afterRedraw, okStep });
    })()`, { settleMs: 1500 });
    assert.equal(r.exception, null, r.exception);
    assert.deepEqual(r.errors, []);
    const v = JSON.parse(r.value);
    assert.match(v.first.head ?? '', /check@1/, 'the failed step is open');
    assert.match(v.first.rerun ?? '', /forge rerun --run probe-run --from check/, 'the rerun command is shown');
    assert.equal(v.first.graphVisible, 2, 'the graph stays beside the detail');
    assert.match(v.afterRedraw ?? '', /check@1/, 'still open after a live redraw');
    assert.match(v.okStep.head ?? '', /analyze@1/, 'picking another square switches the detail');
    assert.equal(v.okStep.rerun, null, 'a successful step has no rerun command');
    assert.equal(v.okStep.usageShown, true, 'the usage the step recorded is shown');
  } finally {
    b.close();
    close();
  }
});

// #96 B: a fan-out node is a job — the records page folds its instances under the
// main step's row (3/4 完成, unfold to see each), and the canvas node shows the same
// fold. One real CLI run in a temp project makes the events; the browser only reads.
test(`#96 B the records page and the canvas fold a fan-out job: 4/4 (失败 1), unfold shows each instance${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const { spawnSync } = await import('node:child_process');
  const root = project();
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'one.mjs'), `import fs from 'node:fs';
const item = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}').item;
fs.writeFileSync('out.json', JSON.stringify({ echo: item.id }));
if (item.fail) { console.error('fail'); process.exit(1); }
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
        default: '[{"id":"a"},{"id":"b","fail":true},{"id":"c"},{"id":"d"}]'
  - id: prompt
    type: script
    run: node $PROJECT/scripts/one.mjs
    fanout: { over: "{{params.topics}}", as: item, max: 2 }
    outputs: { out: { type: json } }
edges:
  - { from: start, to: prompt }
`);
  const cli = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', 'fan-run', '--flow', 'flows/fan.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    // records page: the main row has the job fold; instance rows hidden until unfolded
    const rec = await runInPage(b.port, `http://127.0.0.1:${port}/records#fan-run`, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 80 && !document.querySelector('#steps tbody tr'); i++) await wait(100);
      await wait(300);
      const rows = () => [...document.querySelectorAll('#steps tbody tr')];
      const mainRow = rows().find((tr) => tr.dataset.step === 'prompt@1');
      const jobRow = rows().find((tr) => tr.className.includes('job-row'));
      const before = {
        mainExists: !!mainRow,
        mainHasFailed: /失败/.test(mainRow?.querySelector('td.status-failed')?.textContent ?? ''),
        jobText: jobRow?.textContent ?? '',
        instancesBefore: rows().filter((tr) => tr.className.includes('job-instance')).length,
        topLevelInstancesBefore: rows().filter((tr) => tr.dataset.step && tr.dataset.step.startsWith('prompt~')).length,
      };
      jobRow?.querySelector('button.job-toggle')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await wait(200);
      const after = {
        instances: rows().filter((tr) => tr.className.includes('job-instance')).map((tr) => [tr.dataset.step, tr.querySelector('td.status-failed, td.status-ok')?.textContent ?? '']),
        topLevelInstances: rows().filter((tr) => tr.dataset.step && tr.dataset.step.startsWith('prompt~') && !tr.className.includes('job-instance')).length,
      };
      return JSON.stringify({ before, after });
    })()`, { settleMs: 1200 });
    assert.equal(rec.exception, null, rec.exception);
    assert.deepEqual(rec.errors, []);
    const rr = JSON.parse(rec.value);
    assert.equal(rr.before.mainExists, true, 'the main node keeps its own row');
    assert.equal(rr.before.mainHasFailed, true, 'the main row is the failed job');
    assert.match(rr.before.jobText, /job prompt：4\/4 完成/, `job progress on the records page: ${rr.before.jobText}`);
    assert.match(rr.before.jobText, /失败 1/);
    assert.equal(rr.before.instancesBefore, 0, 'instances are folded at first');
    assert.equal(rr.before.topLevelInstancesBefore, 0, 'instances are not separate top-level rows');
    assert.deepEqual(rr.after.instances.map(([k]) => k), ['prompt~1@1', 'prompt~2@1', 'prompt~3@1', 'prompt~4@1'], 'unfolded: each instance listed in input order');
    assert.match(rr.after.instances.find(([k]) => k === 'prompt~2@1')[1], /失败/);
    assert.equal(rr.after.topLevelInstances, 0);

    // canvas: the fan-out node shows 「3/4 完成」 and folds/unfolds its instances
    const cv = await runInPage(b.port, `http://127.0.0.1:${port}/ui?run=fan-run`, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 200 && !window.__canvas?.ready; i++) await wait(50);
      window.__canvas.openText(${JSON.stringify(fs.readFileSync(path.join(root, 'flows', 'fan.yaml'), 'utf8'))}, 'flows/fan.yaml');
      await wait(300);
      for (let i = 0; i < 200 && ![...document.querySelectorAll('#nodes .node')].some((n) => n.classList.contains('node-job')); i++) await wait(50);
      await wait(300);
      const node = [...document.querySelectorAll('#nodes .node')].find((n) => n.classList.contains('node-job'));
      const before = { found: !!node, id: node?.dataset.id, summary: node?.querySelector('.job-summary')?.textContent ?? '', instances: node?.querySelectorAll('.job-instances li').length ?? -1, badge: node?.querySelector('.badge.run')?.textContent ?? '' };
      node?.querySelector('button.job-fold')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await wait(200);
      const node2 = [...document.querySelectorAll('#nodes .node')].find((n) => n.classList.contains('node-job'));
      const after = { instances: [...(node2?.querySelectorAll('.job-instances li') ?? [])].map((li) => li.textContent), summary: node2?.querySelector('.job-summary')?.textContent ?? '' };
      return JSON.stringify({ before, after });
    })()`, { settleMs: 1200 });
    assert.equal(cv.exception, null, cv.exception);
    assert.deepEqual(cv.errors, []);
    const cc = JSON.parse(cv.value);
    assert.equal(cc.before.found, true, 'the fan-out node is drawn as a job');
    assert.equal(cc.before.id, 'prompt');
    assert.match(cc.before.summary, /4\/4 完成/, `job count on the canvas node: ${cc.before.summary}`);
    assert.match(cc.before.summary, /失败 1/);
    assert.match(cc.before.badge, /failed/, 'the node badge says the job failed');
    assert.deepEqual(cc.after.instances.map((t) => t.trim()), ['prompt~1 · ok', 'prompt~2 · failed', 'prompt~3 · ok', 'prompt~4 · ok']);
  } finally {
    b.close();
    close();
  }
});
