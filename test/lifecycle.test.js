// #流水线:#39 节点生命周期三件：script 节点轮询 ABORT、节点级 retry、收尾（`on: always` / `finally: true`）。
// 全部假执行器（script / judge 与 harness 的 fake 执行器），不接模型、不连网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';
import { pickEdge, retryCountOf, retryBackoffOf, finallyNodesOut } from '../src/run.js';
import { parseCron, cronMatches, scheduledFlows, readLastFired, dueStarts } from '../src/triggers.js';

const ROOT = new URL('..', import.meta.url).pathname;
const FORGE = path.join(ROOT, 'bin', 'forge.js');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-life-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'tools']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'lifecycle'), path.join(root, 'flows'), { recursive: true });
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
const env = (root, extra = {}) => ({ ...process.env, FORGE_ROOT: root, ...extra });
const forge = (root, args, extra = {}) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: env(root, extra), encoding: 'utf8', timeout: 60000 });
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
const starts = (evs) => evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`);
const ends = (evs) => evs.filter((e) => e.type === 'stage.end').map((e) => `${e.stage}@${e.iteration}:${e.payload.status}`);

test('#39 script 节点轮询 ABORT：中止后进程组被杀、stage.end(failed, E_STAGE_ABORTED)、run.end(aborted)', async () => {
  const root = project();
  const p = spawn(process.execPath, [FORGE, 'run', '--run', 'long', '--flow', 'flows/abort-script.yaml'], { cwd: root, env: env(root, { FORGE_TEST_SLEEP_MS: '8000' }), stdio: 'ignore' });
  const done = new Promise((resolve) => p.on('close', (code) => resolve(code)));
  const runDir = path.join(root, '.forge', 'runs', 'long');
  // The script node does not exist before the run reaches it: wait for the run to
  // start (run.start on disk, the lock held by the orchestrator) before aborting.
  const t0 = Date.now();
  while (!fs.existsSync(path.join(runDir, '.events.lock', 'owner.json')) && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  async function aborted() {
    const before = Date.now();
    for (;;) {
      const r = forge(root, ['abort', '--run', 'long', '--by', 'tester', '--reason', 'stop-now']);
      if (r.status === 0) return r;
      if (!/E_RUN_NOT_ACTIVE/.test(r.stdout + r.stderr)) return r;
      if (Date.now() - before > 5000) return r;
      await new Promise((res) => setTimeout(res, 50));
    }
  }
  const ab = await aborted();
  assert.equal(ab.status, 0, ab.stdout + ab.stderr);
  const rc = await done;
  assert.ok(rc === 1 || rc === 0, `rc=${rc}`);
  const evs = events(root, 'long');
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'long');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_STAGE_ABORTED');
  assert.equal(end.payload.stoppedBy.name, 'tester');
  const runEnd = evs.at(-1);
  assert.equal(runEnd.type, 'run.end');
  assert.equal(runEnd.payload.status, 'aborted');
  // No script process of this run is left behind (the group kill).
  await new Promise((r) => setTimeout(r, 300));
  const left = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes('loop-until-abort') && l.includes('node'));
  assert.equal(left.length, 0, `left behind: ${left.join(' | ')}`);
});

test('#39 retry：失败 2 次第 3 次成功 → 3 对 stage.start/stage.end（同一轮），run ok', () => {
  const root = project();
  const track = path.join(root, 'track.log');
  const r = forge(root, ['run', '--run', 'r1', '--flow', 'flows/retry.yaml'], { TRACK_FILE: track, TRACK_OK_AT: '3' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'r1');
  assert.deepEqual(starts(evs), ['flaky@1', 'flaky@1', 'flaky@1'], '三次尝试，轮次都是 1');
  assert.deepEqual(ends(evs), ['flaky@1:failed', 'flaky@1:failed', 'flaky@1:ok']);
  // 前两次的 stage.end 标了 retry，第三次没有
  const se = evs.filter((e) => e.type === 'stage.end');
  assert.deepEqual(se.map((e) => e.payload.retry ?? null), [{ attempt: 1, of: 2, next: 2 }, { attempt: 2, of: 2, next: 3 }, null]);
  // 真的跑了三次（脚本自己数的）
  assert.equal(fs.readFileSync(track, 'utf8').trim().split('\n').length, 3);
  assert.equal(evs.at(-1).payload.status, 'ok');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'r1', 'events.jsonl')).ok, true);
});

test('#39 retry：一直失败 → 用完 1+2 次后 failed，错误码来自最后一次', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'r2', '--flow', 'flows/retry-exhaust.yaml'], { TRACK_FILE: path.join(root, 'track2.log'), TRACK_OK_AT: '99' });
  assert.equal(r.status, 1);
  const evs = events(root, 'r2');
  assert.equal(starts(evs).length, 3);
  assert.deepEqual(ends(evs), ['flaky@1:failed', 'flaky@1:failed', 'flaky@1:failed']);
  assert.equal(evs.at(-1).type, 'run.end');
  assert.equal(evs.at(-1).payload.status, 'failed');
});

test('#39 retry：超时不重试（一次失败就收）', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'slow-retry.yaml'), 'id: slow-retry\nversion: 1\nentry: slow\nnodes:\n  - id: slow\n    type: script\n    retry: { count: 3 }\n    run: node $PROJECT/tools/test-scripts/loop-until-abort.mjs\n    outputs:\n      done: { type: json }\nedges: []\n');
  const r = forge(root, ['run', '--run', 'r3', '--flow', 'flows/slow-retry.yaml', '--stage-timeout', '1'], { FORGE_TEST_SLEEP_MS: '20000' });
  assert.equal(r.status, 1);
  const evs = events(root, 'r3');
  assert.equal(starts(evs).length, 1, '超时不算可重试的失败');
  const end = evs.find((e) => e.type === 'stage.end');
  assert.equal(end.payload.error.code, 'E_RUNTIME_TIMEOUT');
});

test('#39 中止不重试：script 节点被中止时只跑一次', async () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'slow-retry2.yaml'), 'id: slow-retry2\nversion: 1\nentry: slow\nnodes:\n  - id: slow\n    type: script\n    retry: { count: 3 }\n    run: node $PROJECT/tools/test-scripts/loop-until-abort.mjs\n    outputs:\n      done: { type: json }\nedges: []\n');
  const p = spawn(process.execPath, [FORGE, 'run', '--run', 'r4', '--flow', 'flows/slow-retry2.yaml'], { cwd: root, env: env(root, { FORGE_TEST_SLEEP_MS: '20000' }), stdio: 'ignore' });
  const done = new Promise((resolve) => p.on('close', (code) => resolve(code)));
  const runDir = path.join(root, '.forge', 'runs', 'r4');
  const t0 = Date.now();
  while (!fs.existsSync(path.join(runDir, '.events.lock', 'owner.json')) && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  const ab = forge(root, ['abort', '--run', 'r4', '--by', 'tester']);
  assert.equal(ab.status, 0, ab.stdout + ab.stderr);
  await done;
  const evs = events(root, 'r4');
  assert.equal(starts(evs).length, 1, '中止是人的决定，不重试');
  assert.equal(evs.at(-1).payload.status, 'aborted');
});

test('#39 finally：上游失败仍执行收尾，收尾成功不改 run.end；收尾自己的 stage.start 带 finally 标记', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'f1', '--flow', 'flows/finally-ok.yaml'], { TRACK_FILE: path.join(root, 'track-f1.log'), TRACK_OK_AT: '999' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const evs = events(root, 'f1');
  assert.deepEqual(starts(evs), ['design@1', 'verify@1', 'cleanup@1']);
  const cleanupStart = evs.find((e) => e.type === 'stage.start' && e.stage === 'cleanup');
  assert.equal(cleanupStart.payload.finally, true);
  const cleanupEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'cleanup');
  assert.equal(cleanupEnd.payload.status, 'ok');
  assert.equal(cleanupEnd.payload.finally, true);
  const runEnd = evs.at(-1);
  assert.equal(runEnd.payload.status, 'failed', 'run 的状态来自真正失败的节点，不是收尾');
  assert.equal(runEnd.payload.finallyErrors, undefined);
});

test('#39 finally：收尾自己失败 → run.end 状态不变，但带 finallyErrors', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'f2', '--flow', 'flows/finally-fails.yaml'], { TRACK_OK_AT: '1' });
  assert.equal(r.status, 1);
  const evs = events(root, 'f2');
  // cleanup 既是正常边目标（被 walk 跑了一次、失败），又是 finally：收尾只记它自己的那次 stage.end
  const cleanupEnds = evs.filter((e) => e.type === 'stage.end' && e.stage === 'cleanup');
  assert.ok(cleanupEnds.length >= 1);
  const fin = cleanupEnds.filter((e) => e.payload.finally === true);
  assert.equal(fin.length, 1, '收尾轮只记一次 failed 的 stage.end');
  assert.equal(fin[0].payload.status, 'failed');
  const runEnd = evs.at(-1);
  assert.equal(runEnd.payload.status, 'failed');
  assert.deepEqual(runEnd.payload.finallyErrors, [{ stage: 'cleanup', code: 'E_SCRIPT_FAILED' }]);
});

test('#39 finally：成功的 run 也会执行收尾（`finally: true` 节点在最后），run.end 仍 ok', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'f3', '--flow', 'flows/finally-ok.yaml'], { TRACK_FILE: path.join(root, 'track-f3.log'), TRACK_OK_AT: '1' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'f3');
  assert.deepEqual(starts(evs), ['design@1', 'verify@1', 'cleanup@1']);
  assert.equal(evs.at(-1).payload.status, 'ok');
});

test('#39 `on: always` 边：pass/fail 边都不匹配时兜底走它；匹配时不抢', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'a1', '--flow', 'flows/always-edge.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'a1');
  assert.deepEqual(starts(evs), ['check@1', 'report@1', 'done@1']);
  // 纯函数：pass 边优先于 always
  const out = [{ from: 'x', to: 'y', on: { status: 'pass' } }, { from: 'x', to: 'z', on: { always: true } }];
  assert.equal(pickEdge(out, 'ok', 'ok').edge.to, 'y');
  assert.equal(pickEdge(out, 'failed', 'failed').edge.to, 'z');
});

test('#39 validate：retry 字段、`on: always` 的形状、finally 节点不算出口、finally 可达', () => {
  const root = project();
  const bad = (name, flow) => {
    fs.writeFileSync(path.join(root, 'flows', `${name}.yaml`), flow);
    const r = forge(root, ['validate', `flows/${name}.yaml`, '--json']);
    return { status: r.status, errors: r.status === 0 ? [] : JSON.parse(r.stdout).errors };
  };
  const base = (extraNode, edges = 'edges: []') => `id: t\nversion: 1\nentry: a\nnodes:\n  - id: a\n    type: script\n    run: node $PROJECT/tools/test-scripts/note.mjs\n${extraNode}    outputs:\n      note: { type: json }\n${edges}\n`;
  assert.equal(bad('r-count', base('    retry: { count: 99 }\n')).status, 1);
  assert.equal(bad('r-neg', base('    retry: { count: -1 }\n')).status, 1);
  assert.equal(bad('r-backoff', base('    retry: { count: 1, backoff_s: 301 }\n')).status, 1);
  assert.equal(bad('r-extra', base('    retry: { count: 1, forever: true }\n')).status, 1);
  assert.equal(bad('r-ok', base('    retry: { count: 1, backoff_s: 0 }\n')).status, 0);
  // `on: always` 不能带别的键
  const alwaysBad = bad('a-bad', base('', 'edges:\n  - from: a\n    to: b\n    on: { always: true, status: pass }\n').replace('    outputs:', '  - id: b\n    type: script\n    run: node $PROJECT/tools/test-scripts/note.mjs\n    outputs:'));
  assert.equal(alwaysBad.status, 1);
  // 只有 finally 节点收尾的 flow 现在被接受（finally 也是没有出边的终止节点）
  const onlyFinally = `id: t\nversion: 1\nentry: a\nnodes:\n  - id: a\n    type: script\n    run: node $PROJECT/tools/test-scripts/note.mjs\n    outputs:\n      note: { type: json }\n  - id: f\n    type: script\n    finally: true\n    run: node $PROJECT/tools/test-scripts/note.mjs\n    outputs:\n      note: { type: json }\n`;
  assert.equal(bad('only-finally', onlyFinally).status, 0);
  // 纯函数
  assert.equal(retryCountOf({ retry: { count: 3 } }), 3);
  assert.equal(retryCountOf({ retry: { count: 99 } }), 0, 'validate 拒 99；运行时也不认');
  assert.equal(retryBackoffOf({ retry: { backoff_s: 5 } }), 5);
  assert.deepEqual(finallyNodesOut({ nodes: [{ id: 'a' }, { id: 'f', finally: true }], edges: [] }), ['f']);
  assert.deepEqual(finallyNodesOut({ nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ from: 'a', to: 'b', on: { always: true } }] }), ['b']);
});

test('#39 触发：`forge run` 记 trigger=manual；schema 拒非法 cron、未声明参数、模板参数', () => {
  const root = project();
  // 人手启动：run.start.payload.trigger 是 manual
  const r = forge(root, ['run', '--run', 'm1', '--flow', 'flows/schedule.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const start = events(root, 'm1').find((e) => e.type === 'run.start');
  assert.equal(start.payload.trigger.type, 'manual');
  assert.ok(Date.parse(start.payload.trigger.at) > 0);
  const bad = (name, body) => {
    fs.writeFileSync(path.join(root, 'flows', `${name}.yaml`), body);
    const v = forge(root, ['validate', `flows/${name}.yaml`, '--json']);
    return { status: v.status, json: v.stdout + v.stderr };
  };
  const base = (triggers, params = 'params:\n  topic: { type: string, default: news }\n') => `id: t\nversion: 1\nentry: n\n${params}triggers:\n${triggers}nodes:\n  - id: n\n    type: script\n    run: node $PROJECT/tools/test-scripts/note.mjs\n    outputs:\n      done: { type: json }\nedges: []\n`;
  assert.equal(bad('t-cron', base('  - type: schedule\n    cron: "0 8 * *"\n')).status, 1, '4 段');
  assert.equal(bad('t-cron2', base('  - type: schedule\n    cron: "61 8 * * *"\n')).status, 1, '分钟越界');
  assert.equal(bad('t-cron3', base('  - type: schedule\n    cron: "@daily"\n')).status, 1, '宏不认');
  assert.equal(bad('t-type', base('  - type: hourly\n')).status, 1, '未知类型');
  assert.equal(bad('t-param', base('  - type: schedule\n    cron: "0 8 * * *"\n    params: { nope: 1 }\n')).status, 1, '未声明的参数');
  assert.equal(bad('t-tpl', base('  - type: schedule\n    cron: "0 8 * * *"\n    params: { topic: "{{params.x}}" }\n')).status, 1, '模板参数');
  assert.equal(bad('t-manual-cron', base('  - type: manual\n    cron: "0 8 * * *"\n')).status, 1, 'manual 没有 cron');
  assert.equal(bad('t-ok', base('  - type: schedule\n    cron: "*/15 8-9 * * 1-5"\n    params: { topic: work }\n')).status, 0);
  // 纯函数：5 段、集合、匹配
  assert.equal(parseCron('0 8 * * *').ok, true);
  assert.equal(parseCron('0 8 * *').ok, false);
  assert.equal(parseCron('0 25 * * *').ok, false);
  assert.equal(parseCron('0 8 * * MON').ok, false);
  const at = new Date(2026, 11, 2, 8, 0, 30); // 周三 08:00 本地
  assert.equal(cronMatches('0 8 * * *', at), true);
  assert.equal(cronMatches('5 8 * * *', at), false);
  assert.equal(cronMatches('0 8 * * 1-5', at), true, '工作日');
  // 日字段是「或」：`0 8 * * 0` 在任意一天 8:00 都匹配（dom=* 命中），这是 cron 的常规读法
  const sunday = new Date(2026, 11, 6, 8, 0, 5); // 周日 08:00
  assert.equal(cronMatches('0 8 * * 0', sunday), true);
  assert.equal(cronMatches('0 8 * * 0', at), true);
  assert.equal(cronMatches('0 8 15 * 0', at), false, '日=15 或 周=日，周三 2 号都不命中');
  assert.equal(cronMatches('0 8 2 * 1', at), true, '日=2 命中');
});

test('#39 调度器：到点只起一次、跨分钟不重复、重启不补跑、`firedThisMinute`/`busy` 挡住', async () => {
  const root = project();
  const { startScheduler } = await import('../src/serve.js');
  let clock = new Date(2026, 11, 2, 7, 59, 30).getTime();
  const started = [];
  const tick = startScheduler({ rootDir: root, now: () => clock, startRun: (a) => { started.push(a); return Promise.resolve({ exitCode: 0 }); } });
  await tick(); // 07:59 —— 不匹配
  clock += 30000;
  const t1 = await tick(); // 08:00 —— 匹配，起一次
  assert.equal(t1.starts.length, 1);
  await new Promise((r) => setTimeout(r, 50));
  clock += 10000;
  const t2 = await tick(); // 同一分钟 —— 不再起
  assert.equal(t2.starts.length, 0);
  clock += 60000;
  const t3 = await tick(); // 08:01 —— 不匹配
  assert.equal(t3.starts.length, 0);
  assert.equal(started.length, 1);
  assert.equal(started[0].trigger.type, 'schedule');
  assert.equal(started[0].trigger.cron, '0 8 * * *');
  assert.deepEqual(started[0].params, { topic: 'morning' });
  // 重启：同一个 minute 不再起（记下的 lastFired 挡住）
  const tick2 = startScheduler({ rootDir: root, now: () => clock, startRun: (a) => { started.push(a); return Promise.resolve({ exitCode: 0 }); } });
  assert.equal((await tick2()).starts.length, 0);
  // 纯函数：busy 挡住、已起过挡住
  const flows = scheduledFlows(root).map((f) => ({ ...f, lastFired: 0 }));
  assert.equal(flows.length, 1);
  assert.deepEqual(flows[0].params, { topic: 'morning' });
  const at8 = new Date(2026, 11, 3, 8, 0, 5).getTime();
  assert.equal(dueStarts({ flows, now: at8, lastTick: at8 - 60000, open: new Set([flows[0].id]) }).starts.length, 0);
  assert.equal(dueStarts({ flows, now: at8, lastTick: at8 - 60000, firedThisMinute: new Set([flows[0].id]) }).starts.length, 0);
  assert.equal(dueStarts({ flows, now: at8, lastTick: at8 - 60000 }).starts.length, 1);
  assert.ok(readLastFired(root, flows[0].id) > 0, '起过一次后记下触发分钟');
});
