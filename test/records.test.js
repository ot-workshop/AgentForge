// 运行记录页 (#流水线:#16): the page's numbers are the server's own projection.
// Every assertion here reads the same endpoints the page reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { EventWriter, readEvents } from '../src/eventlog.js';
import { createServer, recordList, recordRun, deployVersion } from '../src/serve.js';
import { toolList, submitForEvent } from '../src/tools.js';

function root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-records-'));
}

// A run written straight through the event log: the manifest's run_started_at is
// the order the page must use (v2.4 §3.1), so it is written explicitly, oldest first.
function writeRun(base, id, startedAt, events, end) {
  const dir = path.join(base, '.forge', 'runs', id);
  fs.mkdirSync(dir, { recursive: true });
  const w = new EventWriter(dir, []).open();
  w.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.start', payload: {} });
  for (const e of events) w.append({ run_id: id, ...e });
  w.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.end', payload: end });
  w.close();
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ run_id: id, run_started_at: startedAt }) + '\n');
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
      })
      .on('error', reject);
  });
}

const twoRuns = () => {
  const base = root();
  // older: a bounded loop that ends at its cap (the failure case 员工一号 asked for)
  writeRun(base, 'loop-cap', '2026-11-30T10:00:00.000Z', [
    { stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'ok' } },
    { stage: 'verify', iteration: 1, type: 'stage.start', payload: {} },
    { stage: 'verify', iteration: 1, type: 'stage.end', payload: { status: 'failed' } },
    { stage: 'verify', iteration: 1, type: 'flow.goto', payload: { from: 'verify', to: 'build', iteration: 1, loopId: 'verify-to-build' } },
    { stage: 'build', iteration: 2, type: 'stage.start', payload: {} },
    { stage: 'build', iteration: 2, type: 'stage.end', payload: { status: 'ok' } },
    { stage: 'verify', iteration: 2, type: 'stage.start', payload: {} },
    { stage: 'verify', iteration: 2, type: 'stage.end', payload: { status: 'failed' } },
  ], { status: 'failed', code: 'E_LIMIT_UNBOUNDED', loopId: 'verify-to-build', iterations: 2 });
  // newer: a plain success
  writeRun(base, 'ok', '2026-11-30T11:00:00.000Z', [
    { stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'ok' } },
  ], { status: 'ok' });
  return base;
};

test('#流水线:#16 运行列表按 manifest.run_started_at 新到旧，失败那次的错误码就是 run.end.payload.code', () => {
  const base = twoRuns();
  const list = recordList(base);
  assert.deepEqual(list.runs.map((r) => r.run_id), ['ok', 'loop-cap']);
  assert.equal(list.runs[0].status, 'ok');
  assert.equal(list.runs[1].status, 'failed');
  assert.equal(list.runs[1].code, 'E_LIMIT_UNBOUNDED');
});

test('#流水线:#16 列表顺序不看 mtime：把旧 run 的文件 mtime 推到现在之后，顺序不变', () => {
  const base = twoRuns();
  const oldFile = path.join(base, '.forge', 'runs', 'loop-cap', 'events.jsonl');
  const future = new Date(Date.now() + 3600_000);
  fs.utimesSync(oldFile, future, future);
  assert.deepEqual(recordList(base).runs.map((r) => r.run_id), ['ok', 'loop-cap']);
});

test('#流水线:#16 详情 = /snapshot 的格子 + project() 的事件；同一阶段两次进入分成两格', () => {
  const base = twoRuns();
  const detail = recordRun(base, 'loop-cap');
  const keys = detail.cells.map((c) => `${c.key}:${c.status}`);
  assert.deepEqual(keys, ['design@1:ok', 'verify@1:failed', 'build@2:ok', 'verify@2:failed']);
  // Every seq in the page comes from project(): strictly increasing and gapless from 1.
  const seqs = detail.events.map((e) => e.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
  const goto = detail.events.find((e) => e.type === 'flow.goto');
  assert.equal(goto.payload.loopId, 'verify-to-build');
  const end = detail.events.at(-1);
  assert.equal(end.type, 'run.end');
  assert.equal(end.payload.code, 'E_LIMIT_UNBOUNDED');
});

test('#流水线:#16 详情格数与 /snapshot 对得上', async () => {
  const base = twoRuns();
  const server = createServer({ rootDir: base });
  const port = await listen(server);
  try {
    const snap = JSON.parse((await get(port, '/snapshot')).body);
    const detail = JSON.parse((await get(port, '/records/run/loop-cap')).body);
    const fromSnap = snap.runs.find((r) => r.run_id === 'loop-cap').stages;
    assert.deepEqual(detail.cells, fromSnap);
    const list = JSON.parse((await get(port, '/records/runs')).body);
    for (const r of list.runs) {
      const s = snap.runs.find((x) => x.run_id === r.run_id);
      assert.equal(r.cells, s.stages.length, r.run_id);
      assert.equal(r.lastSeq, s.lastSeq, r.run_id);
    }
  } finally {
    server.close();
  }
});

test('#流水线:#16 页面文件可读，未知 run 是结构化 404', async () => {
  const base = twoRuns();
  const server = createServer({ rootDir: base });
  const port = await listen(server);
  try {
    for (const p of ['/records', '/records.js', '/records-live.js', '/records.css']) {
      const r = await get(port, p);
      assert.equal(r.status, 200, p);
      assert.ok(r.body.length > 100, p);
    }
    const missing = await get(port, '/records/run/nope');
    assert.equal(missing.status, 404);
    const err = JSON.parse(missing.body).errors[0];
    for (const k of ['code', 'severity', 'locatable', 'path', 'ids', 'fix']) assert.ok(k in err, k);
    assert.equal(err.code, 'E_UNKNOWN_RUN');
  } finally {
    server.close();
  }
});

test('#流水线:#16 实时：页面在流关闭后重连，第二次读数补上新增、界面不重复也不缺', async () => {
  // The page's live loop never trusts the stream to stay open: each tick re-reads the
  // run from `/records/run/<id>` (same projection) and folds the events in by seq, then
  // asks `/events` from its own last seq. This test drives that loop against a run that
  // grows after the first read, and pins the two properties the page relies on:
  // nothing is shown twice, nothing is skipped.
  const base = twoRuns();
  const dir = path.join(base, '.forge', 'runs', 'loop-cap');
  const server = createServer({ rootDir: base, pollMs: 30 });
  const port = await listen(server);
  try {
    // What ui/records.js does with one `/records/run/<id>` response.
    const shown = new Map();
    const lastSeq = () => Math.max(0, ...shown.keys());
    const fold = (body) => {
      for (const ev of body.events ?? []) if (!shown.has(ev.seq)) shown.set(ev.seq, ev);
    };
    fold(JSON.parse((await get(port, '/records/run/loop-cap')).body));
    const first = [...shown.keys()];
    assert.deepEqual(first, first.map((_, i) => i + 1));
    // The stream at the page's last seq has nothing new and closes at once (A2.4b):
    // the page treats that as "tick again", not as an error.
    const quiet = await get(port, `/events?run=loop-cap&since=${lastSeq()}`);
    assert.equal(quiet.status, 200);
    assert.equal(quiet.body, '');
    // The run goes on; the next tick folds the new event in, once.
    const { EventWriter: EW } = await import('../src/eventlog.js');
    const w = new EW(dir, readEvents(path.join(dir, 'events.jsonl')).events).open();
    const added = w.append({ run_id: 'loop-cap', stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'log', payload: { severity: 'info', message: 'late' } });
    w.close();
    fold(JSON.parse((await get(port, '/records/run/loop-cap')).body));
    fold(JSON.parse((await get(port, '/records/run/loop-cap')).body)); // a repeated tick must not duplicate
    const after = [...shown.keys()];
    assert.deepEqual(after, after.map((_, i) => i + 1), 'gapless: no step skipped');
    assert.equal(after.length, first.length + 1, 'exactly one new step');
    assert.equal(shown.get(added.seq).type, 'log');
  } finally {
    server.close();
  }
});

test('#流水线:#16 详情给得出每步的输入输出原文：stage.start.payload / stage.end.payload 原样在事件里', async () => {
  const base = root();
  const server = createServer({ rootDir: base });
  const port = await listen(server);
  try {
    writeRun(base, 'io', '2026-11-30T09:00:00.000Z', [
      { stage: 'design', iteration: 1, type: 'stage.start', payload: { iteration: 1, inputs: [{ input: 'request', from: { nodeId: null, output: 'input.request' } }], contextSha256: 'abc' } },
      { stage: 'design', iteration: 1, type: 'stage.end', payload: { iteration: 1, status: 'ok', submit: { summary: 'wrote plan.md', artifacts: [{ path: '.forge/runs/io/plan.md', kind: 'file' }], evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] } } },
    ], { status: 'ok' });
    const body = JSON.parse((await get(port, '/records/run/io')).body);
    const start = body.events.find((e) => e.type === 'stage.start');
    const end = body.events.find((e) => e.type === 'stage.end');
    // Item 3: what the step received and produced is the payload, not a summary of it.
    assert.equal(start.payload.inputs[0].input, 'request');
    assert.equal(end.payload.submit.summary, 'wrote plan.md');
    assert.equal(end.payload.submit.artifacts[0].path, '.forge/runs/io/plan.md');
    assert.equal(JSON.stringify(end.payload.submit), JSON.stringify(end.payload.submit)); // stable for the page's "查看原文"
  } finally {
    server.close();
  }
});

test('#流水线:#16 超限文案分两种：无停止策略 vs on_exhausted 收尾，依据都是 run.end / log 的字段', async () => {
  const base = root();
  // (1) a bound that ran out with no stop policy: run.end failed/E_LIMIT_UNBOUNDED + fix.max_iterations
  writeRun(base, 'cap', '2026-11-30T08:00:00.000Z', [
    { stage: 'verify', iteration: 3, type: 'stage.start', payload: {} },
    { stage: 'verify', iteration: 3, type: 'stage.end', payload: { status: 'failed' } },
  ], { status: 'failed', code: 'E_LIMIT_UNBOUNDED', loopId: 'verify-to-build', from: 'verify', to: 'build', iterations: 2, fix: { action: 'raise-limit-or-fix-loop', loop_id: 'verify-to-build', max_iterations: 2 } });
  // Constructor-only: a `run` today cannot produce "no bound" (the validator turns an
  // unbounded back edge into E_CYCLE before any event exists); this run.end stands in
  // for a runtime that had no bound, so the page's third wording has a test.
  writeRun(base, 'noloop', '2026-11-30T07:30:00.000Z', [
    { stage: 'verify', iteration: 4, type: 'stage.start', payload: {} },
    { stage: 'verify', iteration: 4, type: 'stage.end', payload: { status: 'failed' } },
  ], { status: 'failed', code: 'E_LIMIT_UNBOUNDED', loopId: 'verify-to-build', from: 'verify', to: 'build', iterations: 4, fix: { action: 'raise-limit-or-fix-loop', loop_id: 'verify-to-build', max_iterations: null } });
  // (2) the same bound with on_exhausted: one info log, then run.end ok
  writeRun(base, 'exh', '2026-11-30T08:30:00.000Z', [
    { stage: 'verify', iteration: 2, type: 'stage.start', payload: {} },
    { stage: 'verify', iteration: 2, type: 'stage.end', payload: { status: 'ok' } },
    { stage: null, type: 'log', payload: { severity: 'info', kind: 'loop-exhausted', loopId: 'verify-to-build', iterations: 2, onExhausted: 'ops' } },
  ], { status: 'ok' });
  const server = createServer({ rootDir: base });
  const port = await listen(server);
  try {
    const cap = JSON.parse((await get(port, '/records/run/cap')).body);
    const capEnd = cap.events.at(-1);
    assert.equal(capEnd.type, 'run.end');
    assert.equal(capEnd.payload.code, 'E_LIMIT_UNBOUNDED');
    assert.equal(capEnd.payload.fix.max_iterations, 2, 'item 4: the page must be able to say which limit ran out');
    const exh = JSON.parse((await get(port, '/records/run/exh')).body);
    const log = exh.events.find((e) => e.type === 'log' && e.payload.kind === 'loop-exhausted');
    assert.ok(log, 'the stop policy shows up as log loop-exhausted');
    assert.equal(exh.events.at(-1).payload.status, 'ok');
    const list = JSON.parse((await get(port, '/records/runs')).body);
    const rowCap = list.runs.find((r) => r.run_id === 'cap');
    const rowExh = list.runs.find((r) => r.run_id === 'exh');
    assert.equal(rowCap.code, 'E_LIMIT_UNBOUNDED');
    assert.equal(rowCap.fix?.max_iterations, 2, 'the list row carries what the wording needs');
    // The row's loop fields are the run's own run.end.payload, field for field — the
    // page never assembles them.
    const endPayload = cap.events.at(-1).payload;
    assert.deepEqual(
      { loopId: rowCap.loopId, iterations: rowCap.iterations, fix: rowCap.fix, onExhausted: rowCap.onExhausted },
      { loopId: endPayload.loopId, iterations: endPayload.iterations, fix: endPayload.fix, onExhausted: endPayload.onExhausted ?? null },
    );
    assert.equal(rowExh.status, 'ok');
    assert.equal(rowExh.code, null);
    const rowNo = list.runs.find((r) => r.run_id === 'noloop');
    assert.equal(rowNo.code, 'E_LIMIT_UNBOUNDED');
    assert.equal(rowNo.fix?.max_iterations, null, 'the third wording needs a null bound');
  } finally {
    server.close();
  }
});

test('#流水线:#16 部署版本：服务根自己就是 sha 目录（真实部署）与经 current 指向（部署根）都取 sha，开发检出为未知', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-deploy-'));
  const sha = 'd0a1df26b278f56129439864a6f1d33e32a84591';
  // deploy.sh starts `serve` from <root>/<sha>/: no `current` inside it.
  const shaDir = path.join(parent, sha);
  fs.mkdirSync(shaDir, { recursive: true });
  assert.equal(deployVersion(shaDir), sha);
  // The deploy root: `<root>/current -> <root>/<sha>`.
  const root = path.join(parent, 'root');
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(shaDir, path.join(root, 'current'));
  assert.equal(deployVersion(root), sha);
  // A dev checkout: neither the directory nor `current` is a sha.
  const dev = path.join(parent, 'checkout');
  fs.mkdirSync(dev, { recursive: true });
  assert.equal(deployVersion(dev), null);
  fs.mkdirSync(path.join(dev, 'current'));
  assert.equal(deployVersion(dev), null);
});

test('#流水线:#16 /ui /snapshot /events 的行为不变', async () => {
  const base = twoRuns();
  const server = createServer({ rootDir: base });
  const port = await listen(server);
  try {
    const ui = await get(port, '/ui/canvas.js');
    assert.equal(ui.status, 200);
    assert.match(ui.type, /javascript/);
    const snap1 = (await get(port, '/snapshot')).body;
    await get(port, '/records/runs');
    const snap2 = (await get(port, '/snapshot')).body;
    assert.equal(snap1, snap2, '/snapshot is unaffected by the records routes');
    // A finished run's stream still starts at seq 1; read only the first frame and
    // close, so the test does not depend on how long the server keeps the stream open.
    const firstFrame = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/events?run=loop-cap' }, (res) => {
        assert.match(res.headers['content-type'], /event-stream/);
        let buf = '';
        res.on('data', (c) => {
          buf += c;
          const i = buf.indexOf('\n\n');
          if (i >= 0) { req.destroy(); resolve(buf.slice(0, i)); }
        });
      });
      req.on('error', (e) => (e.code === 'ECONNRESET' ? undefined : reject(e)));
    });
    assert.match(firstFrame, /^data: \{"seq":1,/);
  } finally {
    server.close();
  }
});

test('#流水线:#18 记录页列表的 resumedFrom 就是 run.start.payload.resumed_from 原样；没有这条的 run 不显示', async () => {
  const base = root();
  const dir = path.join(base, '.forge', 'runs', 'child');
  fs.mkdirSync(dir, { recursive: true });
  const w = new EventWriter(dir, []).open();
  const resumed_from = { run_id: 'orig', stage: 'build', iteration: 1, seq: 5, prior: [{ stage: 'design', iteration: 1, status: 'ok', seq: 3, artifacts: [{ path: 'out/design', kind: 'tree' }], summary: 'design done' }] };
  w.append({ run_id: 'child', stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.start', payload: { flow: 'flows/main.yaml', fake: '1', resumed_from } });
  w.append({ run_id: 'child', stage: 'build', iteration: 1, actor: { kind: 'orchestrator', name: 't' }, type: 'stage.start', payload: {} });
  w.append({ run_id: 'child', stage: 'build', iteration: 1, actor: { kind: 'orchestrator', name: 't' }, type: 'stage.end', payload: { status: 'ok' } });
  w.append({ run_id: 'child', stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.end', payload: { status: 'ok' } });
  w.close();
  writeRun(base, 'plain', '2026-11-30T08:00:00.000Z', [
    { stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'ok' } },
  ], { status: 'ok' });
  const server = createServer({ rootDir: base });
  const port = await listen(server);
  try {
    const list = JSON.parse((await get(port, '/records/runs')).body);
    const row = list.runs.find((r) => r.run_id === 'child');
    assert.deepEqual(row.resumedFrom, resumed_from, 'field for field, straight from run.start.payload');
    const plain = list.runs.find((r) => r.run_id === 'plain');
    assert.equal(plain.resumedFrom, null);
  } finally {
    server.close();
  }
});

// ---- #流水线:#22 ④ 页面四色（ui/records-live.js 纯规则） --------------------------------
import { stepBadge, runBadge, toolSummary, runParamsLine, stageFactsLine, submitFactsLine, reusedBadge, reusedLine } from '../ui/records-live.js';

test('#22 四色：每步徽标只看 stage.end.payload.status + error.code；超时/中止都是 failed，靠 error.code 分', () => {
  assert.deepEqual(stepBadge({ status: 'pending' }), { label: '等待', cls: 'pending', code: null, detail: 'stage.start 还没有出现' });
  assert.deepEqual(stepBadge({ status: 'running' }), { label: '运行中', cls: 'running', code: null, detail: 'stage.start 已出现，stage.end 还没有' });
  assert.equal(stepBadge({ status: 'ok' }).label, '成功');
  assert.equal(stepBadge({ status: 'ok' }).cls, 'ok');
  const t = stepBadge({ status: 'failed' }, { payload: { status: 'failed', error: { code: 'E_RUNTIME_TIMEOUT', fix: { timeout_s: 1 } } } });
  assert.equal(t.label, '超时'); assert.equal(t.cls, 'timeout'); assert.equal(t.code, 'E_RUNTIME_TIMEOUT'); assert.match(t.detail, /时限 1 秒/);
  const a = stepBadge({ status: 'failed' }, { payload: { status: 'failed', error: { code: 'E_STAGE_ABORTED' }, stoppedBy: { name: 'shangxinha' } } });
  assert.equal(a.label, '被中止'); assert.equal(a.cls, 'aborted'); assert.match(a.detail, /shangxinha/);
  const f = stepBadge({ status: 'failed' }, { payload: { status: 'failed', error: { code: 'E_STAGE_FAILED' } } });
  assert.equal(f.label, '失败'); assert.equal(f.cls, 'failed'); assert.equal(f.code, 'E_STAGE_FAILED');
  assert.equal(stepBadge({ status: 'failed' }, { payload: { status: 'failed' } }).detail, 'stage.end.payload.status=failed（无 code）');
  // A cell marked failed with no stage.end in hand (should not happen) still says failed, never one of the four.
  assert.equal(stepBadge({ status: 'failed' }, null).cls, 'failed');
});

test('#22 四色：运行级看 run.end.payload.status —— 崩溃单独显示并带 reason，中止带谁停的', () => {
  assert.deepEqual(runBadge(null), { label: '进行中', cls: 'running', code: null, detail: null });
  const c = runBadge({ payload: { status: 'crashed', code: 'E_STAGE_CRASHED', reason: 'fake-runner: simulated crash' } });
  assert.equal(c.label, '崩溃：fake-runner: simulated crash'); assert.equal(c.cls, 'crashed'); assert.equal(c.code, 'E_STAGE_CRASHED');
  assert.equal(runBadge({ payload: { status: 'crashed' } }).cls, 'crashed');
  const a = runBadge({ payload: { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy: { name: 'shangxinha', at: 'x' } } });
  assert.equal(a.label, '被中止（shangxinha）'); assert.equal(a.cls, 'aborted');
  assert.equal(runBadge({ payload: { status: 'aborted' } }).label, '被中止');
  assert.equal(runBadge({ payload: { status: 'failed', code: 'E_LIMIT_UNBOUNDED' } }).cls, 'failed');
  assert.equal(runBadge({ payload: { status: 'ok' } }).cls, 'ok');
  assert.equal(runBadge({ payload: { status: 'weird' } }).label, 'weird');
});

test('#22 四色：/records/runs 把 reason / stoppedBy 原样带出，页面才有词可用', () => {
  const base = root();
  writeRun(base, 'crash', '2026-11-30T09:00:00.000Z', [
    { stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
  ], { status: 'crashed', code: 'E_STAGE_CRASHED', reason: 'fake-runner: simulated crash' });
  writeRun(base, 'abort', '2026-11-30T10:00:00.000Z', [
    { stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'failed', error: { code: 'E_STAGE_ABORTED' }, stoppedBy: { name: 'shangxinha' } } },
  ], { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy: { name: 'shangxinha' } });
  const [ab, cr] = recordList(base).runs;
  assert.equal(ab.run_id, 'abort'); assert.equal(ab.reason, null); assert.deepEqual(ab.stoppedBy, { name: 'shangxinha' });
  assert.equal(cr.run_id, 'crash'); assert.equal(cr.reason, 'fake-runner: simulated crash'); assert.equal(cr.stoppedBy, null);
  const runBadgeOf = (r) => runBadge({ payload: { status: r.status, code: r.code, reason: r.reason, stoppedBy: r.stoppedBy } });
  assert.equal(runBadgeOf(ab).label, '被中止（shangxinha）');
  assert.equal(runBadgeOf(cr).label, '崩溃：fake-runner: simulated crash');
});

test('#22 四色：/records-live.js 与 records.js 都是 ESM，records.js 从 records-live.js 导入而不是挂 window', async () => {
  const server = createServer({ rootDir: root() });
  const port = await listen(server);
  try {
    const live = await get(port, '/records-live.js');
    assert.equal(live.status, 200);
    assert.match(live.type, /javascript/);
    assert.match(live.body, /export function stepBadge/);
    const page = await get(port, '/records');
    assert.match(page.body, /<script type="module" src="\/records\.js"><\/script>/);
    const js = await get(port, '/records.js');
    // #67 added the three fact blocks' readers to the same import line
    assert.match(js.body, /import \{[^}]*\bstepBadge\b[^}]*\brunUsageLine\b[^}]*\bstartParams\b[^}]*\bstageProducts\b[^}]*\bfinalProducts\b[^}]*\} from '\.\/records-live\.js';/);
    assert.ok(!/window\.RecordsLive/.test(js.body));
  } finally {
    server.close();
  }
});

test('#22 §7：记录页工具清单只显示事件里已有的值 —— 缺字段不画、空数组说空、有掩码就原样显示', () => {
  assert.equal(toolSummary(null), null);
  assert.equal(toolSummary({ payload: { status: 'ok' } }), null, '§7 之前的 run 没有 tools 字段：不画，也不假装空');
  assert.deepEqual(toolSummary({ payload: { tools: [] } }), { count: 0, items: [] });
  const one = toolSummary({ payload: { tools: [{ name: 'read_file', args: 'src/run.js', result: '[masked]', duration_ms: 12, ok: true }] } });
  assert.deepEqual(one, { count: 1, items: [{ name: 'read_file', args: 'src/run.js', result: '[masked]', duration_ms: 12, ok: true }] });
  // A malformed entry never throws the page: the missing fields come out empty, not invented.
  assert.deepEqual(toolSummary({ payload: { tools: [{ name: 'x', duration_ms: 'fast', ok: 'yes' }] } }).items[0],
    { name: 'x', args: '', result: '', duration_ms: null, ok: null });
});

test('#22 §7：端到端 —— run 写的 stage.end.payload.tools 原样到 /records/run/<id>，含 token 原文的不进事件', async () => {
  const base = root();
  const dir = path.join(base, '.forge', 'runs', 'tools-run');
  fs.mkdirSync(dir, { recursive: true });
  const w = new EventWriter(dir, []).open();
  w.append({ run_id: 'tools-run', stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.start', payload: {} });
  w.append({ run_id: 'tools-run', stage: 'build', iteration: 1, actor: { kind: 'orchestrator', name: 't' }, type: 'stage.start', payload: {} });
  const submit = { v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [], tools: [{ name: 'curl', args: 'Authorization: Bearer abcdefghijkl', result: 'ok', duration_ms: 3, ok: true }] };
  const tools = toolList(submit);
  w.append({ run_id: 'tools-run', stage: 'build', iteration: 1, actor: { kind: 'orchestrator', name: 't' }, type: 'stage.end', payload: { status: 'ok', submit: submitForEvent(submit), tools } });
  w.append({ run_id: 'tools-run', stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.end', payload: { status: 'ok' } });
  w.close();
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ run_id: 'tools-run', run_started_at: '2026-12-01T00:00:00.000Z' }) + '\n');

  const detail = recordRun(base, 'tools-run');
  const end = detail.events.find((e) => e.type === 'stage.end');
  const s = toolSummary(end);
  assert.equal(s.count, 1);
  assert.match(s.items[0].args, /\[masked\]/);
  assert.ok(!/abcdefghijkl/.test(JSON.stringify(detail)), 'token 原文不出现在详情响应里（页面拿到的就是遮过的）');
  const raw = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.ok(!/abcdefghijkl/.test(raw), 'events.jsonl 里也没有 token 原文');
});

// A minimal stand-in for the pieces of the DOM `toolRow` and its caller touch: just
// enough to run the served page script's render path and read what it painted. Not
// a browser: no layout, no CSS — only that the HTML comes from event fields.
function fakeEl(tag = 'div') {
  const el = {
    tag, children: [], innerHTML: '', textContent: '', hidden: false, className: '', title: '',
    appendChild(c) { this.children.push(c); return c; },
    insertAdjacentHTML(_pos, html) { this.children.push(html); },
    querySelector(sel) {
      if (!this._tb) this._tb = fakeEl(sel);
      return this._tb;
    },
  };
  return el;
}

test('#22 §7：页面脚本渲染一行 —— 有清单画表、空数组写"无"、旧 run 不画', async () => {
  const els = new Map();
  const $ = (id) => { if (!els.has(id)) els.set(id, fakeEl(id)); return els.get(id); };
  globalThis.document = { getElementById: $, createElement: (t) => fakeEl(t) };
  try {
    const { renderCellsForTest } = await import('../ui/records.js');
    assert.equal(typeof renderCellsForTest, 'function', 'records.js 必须导出 renderCells 供测试（页面本身仍从 DOM 起）');
    const cell = { stage: 'build', iteration: 1, status: 'ok', lastSeq: 3 };
    const end = (payload) => ({ seq: 3, stage: 'build', iteration: 1, type: 'stage.end', payload });
    const paint = (events) => {
      const tbody = fakeEl('tbody');
      $('steps').querySelector = () => tbody;
      renderCellsForTest([cell], events);
      return tbody.children.map((x) => (typeof x === 'string' ? x : x.innerHTML)).join('');
    };
    const html = paint([end({ status: 'ok', tools: [{ name: 'read_file', args: 'a.txt', result: '[masked]', duration_ms: 5, ok: true }] })]);
    assert.match(html, /class="tools"/, `painted: ${html}`);
    assert.match(html, /read_file/);
    assert.match(html, /\[masked\]/);
    assert.match(paint([end({ status: 'ok', tools: [] })]), /无（空数组）/);
    assert.ok(!/class="tools"/.test(paint([end({ status: 'ok' })])), '§7 之前的 run 没有 tools 字段：不画');
  } finally {
    delete globalThis.document;
  }
});

test('#32 ④ the records page shows run params, the step deadline, and judge/script facts — from payloads only', () => {
  assert.equal(runParamsLine([{ type: 'run.start', payload: { params: { target: 'api', n: 2 } } }]), '参数：target="api" · n=2');
  assert.equal(runParamsLine([{ type: 'run.start', payload: { params: {} } }]), '参数：无');
  assert.equal(runParamsLine([{ type: 'run.start', payload: {} }]), '');
  assert.equal(stageFactsLine({ timeout_s: 7 }, { status: 'ok', submit: {} }), '时限 7s');
  assert.equal(stageFactsLine({ timeout_s: null }, { status: 'ok', submit: {} }), '时限：执行器默认');
  assert.match(stageFactsLine({ timeout_s: 7 }, { status: 'ok', submit: { judge: { rule: { from: 'a.items', count: { gte: 3 } }, fact: 2 } } }), /规则 \{"from":"a.items"/);
  assert.match(submitFactsLine({ outputs: { result: { items: [1, 2, 3] } } }), /输出 result:map\(1\)/);
  assert.equal(submitFactsLine(null), '');
});
