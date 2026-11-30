// #流水线:#17 画布实时进度的纯规则（ui/canvas-live.js）。页面只是把它们画出来。
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickRun, cellForNode, statusClass, endLine, failureNote, mergeEvents, roundLines } from '../ui/canvas-live.js';

const RUNS = [
  { run_id: 'new', run_started_at: '2026-11-30T11:00:00.000Z', stages: [] },
  { run_id: 'old', run_started_at: '2026-11-30T09:00:00.000Z', stages: [] },
];
const CELLS = [
  { key: 'design@1', stage: 'design', iteration: 1, status: 'ok', lastSeq: 3 },
  { key: 'design@2', stage: 'design', iteration: 2, status: 'failed', lastSeq: 11 },
  { key: 'build@1', stage: 'build', iteration: 1, status: 'running', lastSeq: 5 },
];

test('#流水线:#17 默认选 /snapshot 的第一个（最新）；?run= 只有命名了存在的 run 才生效', () => {
  assert.equal(pickRun(RUNS, null), 'new');
  assert.equal(pickRun(RUNS, 'old'), 'old');
  assert.equal(pickRun(RUNS, 'nope'), 'new', 'an unknown ?run= falls back to the newest');
  assert.equal(pickRun([], 'old'), null);
});

test('#流水线:#17 节点显示最高一轮，所有轮都还在（侧栏逐轮列出）', () => {
  const cell = cellForNode(CELLS, 'design');
  assert.equal(cell.key, 'design@2');
  assert.equal(cell.status, 'failed');
  assert.equal(cellForNode(CELLS, 'verify'), null, 'a node this run never reached has no cell');
  assert.deepEqual(roundLines(CELLS).filter((r) => r.status !== undefined).map((r) => r.key), ['design@1', 'design@2', 'build@1']);
});

test('#流水线:#17 状态到颜色类原样映射；未知状态不给类，不编造', () => {
  assert.equal(statusClass('pending'), 'pending');
  assert.equal(statusClass('running'), 'running');
  assert.equal(statusClass('ok'), 'ok');
  assert.equal(statusClass('failed'), 'failed');
  assert.equal(statusClass('weird'), '');
  assert.equal(statusClass(undefined), '');
});

test('#流水线:#17 run.end 文案只用 payload；失败节点提示带的码就是 payload.code', () => {
  assert.equal(endLine(undefined), '运行中（还没有 run.end）');
  assert.equal(endLine({ status: 'ok' }), '已结束：ok');
  assert.equal(endLine({ status: 'failed', code: 'E_LIMIT_UNBOUNDED' }), '已结束：failed · E_LIMIT_UNBOUNDED');
  assert.equal(endLine({ status: 'failed' }), '已结束：failed · 无 code');
  assert.equal(failureNote('ok', null), null);
  assert.equal(failureNote('failed', { status: 'failed', code: 'E_LIMIT_UNBOUNDED' }), '错误码 E_LIMIT_UNBOUNDED（run.end.payload.code）');
  assert.equal(failureNote('failed', null), '未结束/无 code（run.end 里没有 code）');
});

test('#流水线:#17 事件按 seq 合并：不重复、不乱序、run.end 被记住', () => {
  const first = mergeEvents({ lastSeq: 0, runEnd: null }, [
    { seq: 2, type: 'stage.start' },
    { seq: 1, type: 'run.start' },
  ]);
  assert.equal(first.lastSeq, 2);
  assert.equal(first.runEnd, null);
  const again = mergeEvents(first, [{ seq: 2, type: 'stage.start' }, { seq: 3, type: 'run.end', payload: { status: 'ok' } }]);
  assert.equal(again.lastSeq, 3);
  assert.equal(again.runEnd.payload.status, 'ok');
  const stale = mergeEvents(again, [{ seq: 1, type: 'run.start' }]);
  assert.equal(stale.lastSeq, 3, 'an older event never moves the cursor back');
});
