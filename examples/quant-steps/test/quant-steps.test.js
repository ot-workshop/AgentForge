// 量化起步样例（#流水线 b989d05b）：读入 → 清洗 → 算信号 → 数窗口 → 判断，全部普通节点，不调模型。
// 在仓库根、对仓库里的假数据原样跑；每次一个临时 run id，测试结束删掉那个 run 目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readEvents, verifyChain } from '../../../src/eventlog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FORGE = path.join(ROOT, 'bin', 'forge.js');
const FLOW = 'examples/quant-steps/flows/quant-steps.yaml';
const DATA = 'examples/quant-steps/data/prices.csv';

function run(runId, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FORGE, 'run', '--run', runId, '--flow', FLOW, ...extra], { cwd: ROOT, env: { ...process.env, FORGE_ROOT: ROOT }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}
const runDir = (id) => path.join(ROOT, '.forge', 'runs', id);
const ends = (id) => readEvents(path.join(runDir(id), 'events.jsonl')).events.filter((e) => e.type === 'stage.end');
const endOf = (id, stage) => ends(id).find((e) => e.stage === stage)?.payload;
const output = (id, stage, name) => endOf(id, stage)?.submit?.outputs?.[name];
const cleanup = (...ids) => { for (const id of ids) fs.rmSync(runDir(id), { recursive: true, force: true }); };

test('#quant-steps the fake data is the one the sample ships: 50 usable rows plus blank/duplicate/bad rows', () => {
  const text = fs.readFileSync(path.join(ROOT, DATA), 'utf8');
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  assert.equal(lines[0], 'date,close,volume', 'header');
  const body = lines.slice(1).filter((l, i, a) => !(l === '' && i === a.length - 1));
  assert.ok(body.length >= 50, `at least 50 raw rows (has ${body.length})`);
  assert.ok(body.some((l) => l.trim() === ''), 'a blank line');
  const dates = body.map((l) => l.split(',')[0]).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  assert.ok(new Set(dates).size < dates.length, 'a duplicated date');
  assert.ok(body.some((l) => l.split(',').length !== 3), 'a row with the wrong number of fields');
  assert.ok(body.some((l) => l.split(',').length === 3 && l.split(',')[2] === ''), 'a row with a missing volume');
});

test('#quant-steps load → clean → signal → window → check: all four steps ok, every output written', async () => {
  const id = `quant-test-ok-${process.pid}`;
  try {
    const r = await run(id);
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.deepEqual(ends(id).map((e) => e.stage), ['load', 'clean', 'signal', 'window', 'check']);
    for (const e of ends(id)) assert.equal(e.payload.status, 'ok', `${e.stage} is ok`);
    const raw = output(id, 'load', 'raw');
    const clean = output(id, 'clean', 'clean');
    const sig = output(id, 'signal', 'signal');
    const win = output(id, 'window', 'check');
    assert.equal(raw.raw_rows, 53, 'the raw count includes the blank line');
    assert.equal(clean.dropped, raw.raw_rows - clean.kept, 'kept + dropped = raw rows');
    assert.ok(clean.reasons.blank >= 1 && clean.reasons.duplicate_date >= 1 && clean.reasons.bad_row >= 1, JSON.stringify(clean.reasons));
    assert.deepEqual(clean.rows.map((x) => x.date), [...clean.rows.map((x) => x.date)].sort(), 'sorted by date');
    assert.equal(sig.rows.length, clean.kept, 'one signal row per clean row');
    for (let i = 0; i < 19; i++) assert.equal(sig.rows[i].ma20, null, `row ${i} has no 20-day window yet`);
    assert.deepEqual(sig.signals.filter((x) => ![1, -1, 0].includes(x)), [], 'only +1/-1/0');
    assert.equal(win.up + win.down + win.flat, win.rows, 'the window counts add up');
    assert.equal(win.up, win.window_up.length, 'up is the list its count rule reads');
    assert.equal(verifyChain(path.join(runDir(id), 'events.jsonl')).ok, true, 'the event chain verifies');
  } finally {
    cleanup(id);
  }
});

test('#quant-steps a rule that cannot hold stops at the judge with E_JUDGE_FALSE (the earlier steps still ran)', async () => {
  const id = `quant-test-fail-${process.pid}`;
  // a copy of the flow whose judge demands 20 crossings in a 20-row window; a copy of
  // the sample sits in a temporary project (never in examples/, where the canvas sample
  // list would pick it up while the suite runs)
  const flowText = fs.readFileSync(path.join(ROOT, FLOW), 'utf8').replace('count: { gte: 1 }', 'count: { gte: 20 }');
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-fail-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'roles', 'prompts', 'package.json', 'examples', 'ui']) fs.cpSync(path.join(ROOT, d), path.join(project, d), { recursive: true });
  fs.mkdirSync(path.join(project, 'flows'), { recursive: true });
  fs.writeFileSync(path.join(project, 'flows', 'quant-fail.yaml'), flowText);
  try {
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(project, 'bin', 'forge.js'), 'run', '--run', id, '--flow', 'flows/quant-fail.yaml'], { cwd: project, env: { ...process.env, FORGE_ROOT: project }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('close', (code) => resolve({ code, out, err }));
    });
    assert.notEqual(r.code, 0, 'the run fails');
    const flowRun = path.join(project, '.forge', 'runs', id);
    const endsOf = (x) => readEvents(path.join(flowRun, 'events.jsonl')).events.filter((e) => e.type === 'stage.end');
    const check = endsOf(id).find((e) => e.stage === 'check')?.payload;
    assert.equal(check.status, 'failed');
    assert.equal(check.error.code, 'E_JUDGE_FALSE');
    for (const st of ['load', 'clean', 'signal', 'window']) assert.equal(endsOf(id).find((e) => e.stage === st)?.payload.status, 'ok', `${st} ran before the judge`);
    assert.match(`${r.out}${r.err}`, /E_JUDGE_FALSE/);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
