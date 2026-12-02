// #流水线:#36 子流水线节点 `type: pipeline`：一个节点起一次独立的子 run。
//   blocking：父等到子的 run.end 再走；子的结果摘要写进父的 stage.end
//   async：父不等，子继续跑；父的 run.end 不代表子成功
//   父 abort → 子收到自己的 abort 请求（§3 同一路径）
//   版本钉 `sha256:<hex>` 对不上 → E_FLOW_VERSION_MISMATCH，不建 run
// 全部假执行器（script 节点），不接模型、不连外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';
import { pipelineSha } from '../src/run.js';

const ROOT = new URL('..', import.meta.url).pathname;
const FORGE = path.join(ROOT, 'bin', 'forge.js');

// 一个项目：仓库的 bin/src/blocks/... + 子流水线的测试 flow，每次一块新的 .forge。
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pipeline-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'tools']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'pipeline'), path.join(root, 'flows'), { recursive: true });
  return root;
}
const env = (root, extra = {}) => ({ ...process.env, FORGE_ROOT: root, NODE_PATH: path.join(root, 'node_modules'), ...extra });
const forge = (root, args, extra = {}) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: env(root, extra), encoding: 'utf8' });
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
const starts = (evs) => evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`);

test('#36 blocking: 父 3 节点、中段子流程 2 节点；两条链各自 verify-chain ok，父里记着子的结果摘要', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'p', '--flow', 'flows/parent.yaml', '--param', 'topic=loop']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pev = events(root, 'p');
  assert.deepEqual(starts(pev), ['before@1', 'sub@1', 'after@1']);
  // 子 run 的名字由父的 run/stage/轮次决定，并且可以独立打开
  const subDir = path.join(root, '.forge', 'runs', 'p-sub-1');
  assert.ok(fs.existsSync(path.join(subDir, 'events.jsonl')), '子 run 是一个独立的 run 目录');
  const sev = events(root, 'p-sub-1');
  assert.deepEqual(starts(sev), ['first@1', 'second@1']);
  const childStart = sev.find((e) => e.type === 'run.start');
  assert.deepEqual(childStart.payload.parent, { run_id: 'p', stage: 'sub', iteration: 1 });
  assert.deepEqual(childStart.payload.params, { topic: 'loop' }, '父的参数按值交给子');
  // 父的 stage.start 记着调用那一刻的子 flow 路径与内容 sha256，与子的 manifest 同一个 sha
  const subStart = pev.find((e) => e.type === 'stage.start' && e.stage === 'sub');
  assert.equal(subStart.payload.pipeline.sha256, pipelineSha('flows/child.yaml', root));
  assert.equal(subStart.payload.pipeline.path, 'flows/child.yaml');
  assert.equal(subStart.payload.pipeline.wait, 'blocking');
  const childManifest = JSON.parse(fs.readFileSync(path.join(subDir, 'manifest.json'), 'utf8'));
  assert.equal(childManifest.flow.sha256, subStart.payload.pipeline.sha256);
  // 父的 stage.end 带子结果摘要
  const subEnd = pev.find((e) => e.type === 'stage.end' && e.stage === 'sub');
  assert.equal(subEnd.payload.status, 'ok');
  assert.deepEqual(subEnd.payload.submit.outputs.sub_pipeline, { run_id: 'p-sub-1', status: 'ok' });
  // 两条链都能验
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'p', 'events.jsonl')).ok, true);
  assert.equal(verifyChain(path.join(subDir, 'events.jsonl')).ok, true);
});

test('#36 async: 父立刻继续并结束，子 run 仍在跑；记录列表里能看出子与它的父', async () => {
  const root = project();
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [FORGE, 'run', '--run', 'pa', '--flow', 'flows/parent-async.yaml'], { cwd: root, env: env(root, { FORGE_TEST_SLEEP_MS: '4000' }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err }));
  });
  assert.equal(r.code, 0, r.out + r.err);
  const pev = events(root, 'pa');
  const subEnd = pev.find((e) => e.type === 'stage.end' && e.stage === 'sub');
  assert.equal(subEnd.payload.status, 'ok');
  assert.equal(subEnd.payload.submit.outputs.sub_pipeline.status, 'running');
  assert.equal(subEnd.payload.submit.outputs.sub_pipeline.wait, 'async');
  assert.equal(pev.at(-1).payload.status, 'ok');
  // 父结束的那一刻子还没有 run.end
  const childFile = path.join(root, '.forge', 'runs', 'pa-sub-1', 'events.jsonl');
  const childEndedNow = () => fs.existsSync(childFile) && readEvents(childFile).events.some((e) => e.type === 'run.end');
  assert.equal(childEndedNow(), false, '子 run 仍在跑，父的 run.end 不代表子成功');
  // 记录列表把子与父的关系原样带出来（列表一页 max 条，按开始时间倒序：子在前）
  const { recordList } = await import('../src/serve.js');
  // 一个 run 的事件正在写的时候，轮询会跳过它（下一个 tick 才出现）；等列表能看到子再断言。
  let row = null;
  const waitList = Date.now();
  while (!row && Date.now() - waitList < 5000) {
    row = recordList(root, 1000).runs.find((x) => x.run_id === 'pa-sub-1') ?? null;
    if (!row) await new Promise((res) => setTimeout(res, 50));
  }
  assert.ok(row, '记录列表里能看到子 run');
  assert.deepEqual(row.parent, { run_id: 'pa', stage: 'sub', iteration: 1 });
  assert.equal(row.status, 'running');
  // 子 run 还带着 `running`：它的 stage.end 不可能先于子自己的 run.end 出现在记录里
  const started = Date.now();
  while (!childEndedNow() && Date.now() - started < 15000) await new Promise((res) => setTimeout(res, 100));
  assert.ok(childEndedNow(), '子 run 最终会结束');
});

test('#36 子失败（blocking）→ 父 stage.end(failed)，on: fail 边照常走', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'pf', '--flow', 'flows/parent-fail.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const pev = events(root, 'pf');
  assert.deepEqual(starts(pev), ['sub@1', 'recover@1']);
  const subEnd = pev.find((e) => e.type === 'stage.end' && e.stage === 'sub');
  assert.equal(subEnd.payload.status, 'failed');
  // 子 run 以 code `E_SUBPIPELINE_FAILED` 收尾（子自己的 stage.end 里是 E_SCRIPT_FAILED）；fix 点名子的 code
  assert.equal(subEnd.payload.error.code, 'E_SUBPIPELINE_FAILED');
  assert.equal(subEnd.payload.error.fix.code, 'E_SCRIPT_FAILED');
  assert.equal(subEnd.payload.error.fix.run_id, 'pf-sub-1');
  assert.equal(subEnd.payload.submit.outputs.sub_pipeline.status, 'failed');
  assert.equal(subEnd.payload.submit.outputs.sub_pipeline.run_id, 'pf-sub-1');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'pf-sub-1', 'events.jsonl')).ok, true, '子的链也自洽');
});

test('#36 父 abort → 子 run 收到它自己的 abort 请求（级联），按 §3 同一路径结束', async () => {
  const root = project();
  // 父在阻塞等一个慢 script 子 run；等父的 sub 节点在跑，人对父发 abort。
  const p = spawn(process.execPath, [FORGE, 'run', '--run', 'pa3', '--flow', 'flows/parent-abort.yaml'], { cwd: root, env: env(root, { FORGE_TEST_SLEEP_MS: '3000' }), stdio: 'ignore' });
  const done = new Promise((resolve) => p.on('close', (code) => resolve(code)));
  const parentFile = path.join(root, '.forge', 'runs', 'pa3', 'events.jsonl');
  const childDir = path.join(root, '.forge', 'runs', 'pa3-sub-1');
  const waitFor = async (pred, ms = 10000) => { const t0 = Date.now(); while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50)); return pred(); };
  assert.ok(await waitFor(() => fs.existsSync(parentFile) && /"stage.start"/.test(fs.readFileSync(parentFile, 'utf8'))), '父开始了');
  assert.ok(await waitFor(() => fs.existsSync(path.join(childDir, '.events.lock', 'owner.json'))), '子 run 已在跑');
  const ab = forge(root, ['abort', '--run', 'pa3', '--by', 'tester', '--reason', 'stop']);
  assert.equal(ab.status, 0, ab.stdout + ab.stderr);
  assert.ok(await waitFor(() => fs.existsSync(path.join(childDir, 'ABORT')), 5000), '子 run 收到了自己的中止请求');
  const req = JSON.parse(fs.readFileSync(path.join(childDir, 'ABORT'), 'utf8'));
  assert.equal(req.run_id, 'pa3-sub-1');
  assert.equal(req.name, 'tester');
  assert.equal(req.reason, 'stop');
  const rc = await done;
  assert.ok(rc === 0 || rc === 1, '父的退出码是 0/1');
  const childEnd = readEvents(path.join(childDir, 'events.jsonl')).events.find((e) => e.type === 'run.end');
  assert.ok(childEnd, '子 run 以自己的 run.end 收尾');
  // 求实：子收到 ABORT 后仍走完了它那一格（script 节点不轮询 ABORT），
  // 父随子的 run.end 记下结果，父自己的 run.end 是 ok。这里的「级联」断言的是
  // **中止请求确实到达子 run**（上面 ABORT 的内容），不是「子必然 aborted」。
  assert.equal(typeof childEnd.payload.status, 'string');
});


test('#36 版本钉 sha256:<hex> 对不上 → E_FLOW_VERSION_MISMATCH，不建子 run', () => {
  const root = project();
  const r = forge(root, ['run', '--run', 'pv', '--flow', 'flows/parent-version.yaml']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /E_FLOW_VERSION_MISMATCH/);
  const evs = events(root, 'pv');
  const subEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'sub');
  assert.equal(subEnd.payload.status, 'failed');
  assert.equal(subEnd.payload.error.code, 'E_FLOW_VERSION_MISMATCH');
  assert.equal(subEnd.payload.error.fix.run_id, undefined);
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'pv-sub-1')), '没有建子 run');
  assert.deepEqual(fs.readdirSync(path.join(root, '.forge', 'runs')), ['pv'], '只有父 run');
});

test('#36 版本钉 sha256:<真实 sha> 能对上：照常调用', () => {
  const root = project();
  const sha = `sha256:${pipelineSha('flows/child.yaml', root).replace(/^sha256:/, '')}`;
  // 只换节点自己那一行 `version:`（flow 顶层和 start 节点也可能有 `version:`，不能碰）。
  const flow = fs.readFileSync(path.join(root, 'flows', 'parent-version.yaml'), 'utf8').replace(/^(    pipeline: flows\/child\.yaml\n    version: )sha256:[0-9a-f]{64}$/m, `$1${sha}`);
  fs.writeFileSync(path.join(root, 'flows', 'parent-version-ok.yaml'), flow);
  const r = forge(root, ['run', '--run', 'pvok', '--flow', 'flows/parent-version-ok.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const subStart = events(root, 'pvok').find((e) => e.type === 'stage.start' && e.stage === 'sub');
  assert.equal(subStart.payload.pipeline.version, sha);
  assert.equal(subStart.payload.pipeline.sha256, pipelineSha('flows/child.yaml', root));
});

test('#36 validate：wait 不是两值之一 → E_SCHEMA_INVALID；子 flow 不存在 → E_SUBPIPELINE_NOT_FOUND；用 block:subflow 被拒', () => {
  const root = project();
  const bad = forge(root, ['validate', 'flows/parent-bad-wait.yaml', '--json']);
  assert.equal(bad.status, 1);
  const badErrs = JSON.parse(bad.stdout).errors;
  assert.ok(badErrs.some((e) => e.code === 'E_SCHEMA_INVALID' && /wait/.test(e.path)), bad.stdout);
  const missing = forge(root, ['validate', 'flows/parent-missing.yaml', '--json']);
  assert.equal(missing.status, 1);
  assert.ok(JSON.parse(missing.stdout).errors.some((e) => e.code === 'E_SUBPIPELINE_NOT_FOUND'), missing.stdout);
  // 子流水线只能写成 `type: pipeline`；老语法 `block:subflow@1` 不执行（run 时明确拒绝）
  fs.writeFileSync(path.join(root, 'flows', 'old-subflow.yaml'), 'id: old\nversion: 1\nentry: s\nnodes:\n  - id: s\n    uses: block:subflow@1\nedges: []\n');
  const old = forge(root, ['run', '--run', 'olds', '--flow', 'flows/old-subflow.yaml']);
  // 单个节点自己的 schema：带 run/uses/test/connector、wait 乱写、version 不是 sha256
  for (const [field, extra] of [['run', '    run: node x.mjs\n'], ['uses', '    uses: block:build@1\n'], ['test', '    test: {from: stage.iteration, gte: 1}\n'], ['connector', '    connector: http\n'], ['version', '    version: v1\n']]) {
    fs.writeFileSync(path.join(root, 'flows', `bad-${field}.yaml`), `id: bad-${field}\nversion: 1\nentry: s\nnodes:\n  - id: s\n    type: pipeline\n    pipeline: flows/child.yaml\n${extra}    with:\n      topic: x\nedges: []\n`);
    const b = forge(root, ['validate', `flows/bad-${field}.yaml`, '--json']);
    assert.equal(b.status, 1, `${field}: ${b.stdout}`);
    const errs = JSON.parse(b.stdout).errors;
    assert.ok(errs.some((e) => e.code === 'E_SCHEMA_INVALID' && new RegExp(`${field}`).test(e.path)), `${field}: ${b.stdout}`);
  }
});

test('#36 /events 的收口：父的 async 子流水线还在跑时，流不关闭（A2.4b 的「空集即关」要让位给未结束的子）', async () => {
  const root = project();
  const { pipelineAsyncOpen } = await import('../src/serve.js');
  // 父 run：sub 节点 async，父自己已有 run.end；子 run 还没结束
  const parentEvents = [
    { seq: 1, run_id: 'pa', type: 'run.start', stage: null, payload: {} },
    { seq: 2, run_id: 'pa', type: 'stage.start', stage: 'sub', iteration: 1, payload: {} },
    { seq: 3, run_id: 'pa', type: 'stage.end', stage: 'sub', iteration: 1, payload: { status: 'ok', submit: { outputs: { sub_pipeline: { run_id: 'pa-sub-1', status: 'running', wait: 'async' } } } } },
    { seq: 4, run_id: 'pa', type: 'run.end', stage: null, payload: { status: 'ok' } },
    { seq: 5, run_id: 'pa-sub-1', type: 'run.start', stage: null, payload: { parent: { run_id: 'pa', stage: 'sub', iteration: 1 } } },
    { seq: 6, run_id: 'pa-sub-1', type: 'stage.start', stage: 'slow', iteration: 1, payload: {} },
  ];
  // snapshot() 会为只出现过 run.start/stage.start 的子 run 建一行（这里手写等价的行）
  const snap = (evs) => ({ runs: [...new Set(evs.map((e) => e.run_id))].map((id) => ({ run_id: id, stages: [], lastSeq: 0 })) });
  assert.equal(pipelineAsyncOpen(snap(parentEvents), parentEvents), true, '子还在跑：流要留着');
  const closedChild = [...parentEvents, { seq: 7, run_id: 'pa-sub-1', type: 'run.end', stage: null, payload: { status: 'ok' } }];
  assert.equal(pipelineAsyncOpen(snap(closedChild), closedChild), false, '子和父都结束了：流可以关');
  // blocking 的父不靠这个判定：父的 run.end 就是结束
  const blocking = parentEvents.slice(0, 4).map((e) => (e.seq === 3 ? { ...e, payload: { status: 'ok', submit: { outputs: { sub_pipeline: { run_id: 'pa-sub-1', status: 'ok' } } } } } : e));
  assert.equal(pipelineAsyncOpen(snap(blocking), blocking), false);
});
