// #82 (shangxinha: "records 页面我看不到对应的流水线是哪一个"): every run says which
// flow it started from — the list has a 流水线 column, the detail title names it, and
// both read the run's own `run.start.payload.flow` (nothing is inferred).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer, recordList } from '../src/serve.js';

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-flow82-'));
  const mk = (id, flow) => {
    const run = path.join(root, '.forge', 'runs', id);
    fs.mkdirSync(run, { recursive: true });
    const ev = (seq, e) => JSON.stringify({ v: 1, seq, ts: new Date().toISOString(), run_id: id, actor: { kind: 'orchestrator', name: 't' }, ...e });
    const lines = [
      ev(1, { stage: null, type: 'run.start', payload: flow ? { flow } : {} }),
      ev(2, { stage: 'start', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [], summary: 's', evidence: [] } } }),
      ev(3, { stage: null, type: 'run.end', payload: { status: 'ok' } }),
    ];
    fs.writeFileSync(path.join(run, 'events.jsonl'), lines.join('\n') + '\n');
  };
  mk('r-draw', 'flows/zz-78-draw.yaml');
  mk('r-main', 'C:\\work\\flows\\main.yaml');
  mk('r-old', null);
  return { root };
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    let s = '';
    res.on('data', (c) => (s += c));
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
  }).on('error', reject);
});

test('#82 the run list names each run\'s flow (its file\'s own name); a run without one says null', () => {
  const { root } = workspace();
  const rows = new Map(recordList(root).runs.map((r) => [r.run_id, r]));
  assert.equal(rows.get('r-draw').flow, 'zz-78-draw');
  assert.equal(rows.get('r-draw').flow_path, 'flows/zz-78-draw.yaml');
  // a Windows path is split the same way
  assert.equal(rows.get('r-main').flow, 'main');
  assert.equal(rows.get('r-old').flow, null);
  assert.equal(rows.get('r-old').flow_path, null);
});

test('#82 the routes carry the same flow: /records/runs rows and /records/run/<id>', async () => {
  const { root } = workspace();
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const list = await getJson(port, '/records/runs');
    assert.equal(list.status, 200);
    assert.equal(list.body.runs.find((r) => r.run_id === 'r-draw').flow, 'zz-78-draw');
    const one = await getJson(port, '/records/run/r-draw');
    assert.equal(one.status, 200);
    assert.equal(one.body.flow, 'zz-78-draw');
    assert.equal(one.body.flow_path, 'flows/zz-78-draw.yaml');
    const old = await getJson(port, '/records/run/r-old');
    assert.equal(old.body.flow, null);
  } finally {
    server.close();
  }
});

test('#82 the page lists a 流水线 column and names the flow in the detail title', () => {
  const html = fs.readFileSync(new URL('../ui/records.html', import.meta.url), 'utf8');
  // #82's project switcher adds a 项目 column BETWEEN them (hidden with one project)
  assert.match(html, /<th>开始时间<\/th><th id="col-project" hidden>项目<\/th><th>流水线<\/th>/, 'the list header has the column');
  const js = fs.readFileSync(new URL('../ui/records.js', import.meta.url), 'utf8');
  assert.match(js, /run\.flow/, 'a row prints the flow');
  assert.match(js, /流水线 \$\{body\.flow\}/, 'the detail title names the flow');
});
