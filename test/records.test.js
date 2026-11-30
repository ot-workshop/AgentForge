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
    for (const p of ['/records', '/records.js', '/records.css']) {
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
