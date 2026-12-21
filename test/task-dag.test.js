// 任务 DAG 调度（#流水线, shangxinha 2026-12-20）：`type: pipeline` 节点的
// `tasks: "{{...}}"` —— 每个任务是一个子 run；有依赖的任务等前置 ok 后才起，
// 无关联的任务同时跑（最多 tasks_max 个）；失败只阻塞下游。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { validateFlow } from '../src/validate.js';
import { planTasks, checkTasksNode } from '../src/task-dag.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-taskdag-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'tools']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools', 'work.mjs'), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const slow = Number(process.env.SLOW_MS || 300);",
    "const root = path.resolve(process.env.FORGE_NODE_DIR, '..', '..', '..', '..', '..');",
    "const mark = path.join(root, 'order.log');",
    "const i = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');",
    "fs.appendFileSync(mark, 'start:' + (i.task || '') + '\\n');",
    "await new Promise((r) => setTimeout(r, slow));",
    "if (String(i.task || '').includes('FAIL')) { console.error('boom'); process.exit(1); }",
    "fs.appendFileSync(mark, 'end:' + (i.task || '') + '\\n');",
    "fs.writeFileSync('x.json', JSON.stringify({ ok: true, task: i.task || '' }));",
  ].join('\n') + '\n');
  for (const n of ['web-frontend', 'game-logic', 'art', 'frontend', 'backend']) {
    fs.writeFileSync(path.join(root, 'flows', `${n}.yaml`), `id: ${n}\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      task: { type: string, default: "" }\n  - id: work\n    type: script\n    run: node $PROJECT/tools/work.mjs\n    with:\n      task: "{{params.task}}"\n    outputs:\n      x: { type: json }\nedges:\n  - { from: start, to: work }\n`);
  }
  fs.writeFileSync(path.join(root, 'flows', 'plan.yaml'), `id: plan\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      tasks: { type: string, default: "[]" }\n  - id: do-domains\n    type: pipeline\n    tasks: "{{params.tasks}}"\n    tasks_max: 4\n  - id: after\n    type: script\n    run: node $PROJECT/tools/after.mjs\n    outputs:\n      y: { type: json }\nedges:\n  - { from: start, to: do-domains }\n  - { from: do-domains, to: after }\n`);
  fs.writeFileSync(path.join(root, 'tools', 'after.mjs'), `import fs from 'node:fs'; fs.writeFileSync('y.json', JSON.stringify({ ok: true }));`);
  return root;
}
const run = (root, runId, tasks, extraEnv = {}) => spawnSync(process.execPath, [FORGE, 'run', '--run', runId, '--flow', 'flows/plan.yaml', '--param', `tasks=${JSON.stringify(tasks)}`], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1', ...extraEnv }, encoding: 'utf8', timeout: 60000 });
const times = (root, runId) => {
  const log = fs.readFileSync(path.join(root, 'order.log'), 'utf8').trim().split('\n').map((l) => l.split(':'));
  const out = {};
  log.forEach(([k, v], i) => { out[v] = out[v] || {}; out[v][k] = i; });
  return out;
};

test('task DAG: 无关联的两个任务并行，依赖的任务等前置 ok 后再跑；父 stage.end 汇总每个任务', () => {
  const root = workspace();
  const tasks = [
    { id: 'front', domain: 'frontend', task: 'front' },
    { id: 'art', domain: 'art', task: 'art' },
    { id: 'backend', domain: 'backend', task: 'backend', depends_on: ['front'] },
  ];
  const r = run(root, 'dag1', tasks);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const t = times(root, 'dag1');
  // front 和 art 都是第一批（art 在 front 结束前就开始）→ 并行
  assert.ok(t.art.start < t.front.end, `art should start before front ends: ${JSON.stringify(t)}`);
  // backend 依赖 front → 在 front 结束之后才开始
  assert.ok(t.backend.start > t.front.end, `backend must wait for front: ${JSON.stringify(t)}`);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'dag1', 'events.jsonl')).events;
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'do-domains');
  assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload));
  assert.equal(end.payload.tasks, true);
  const sp = end.payload.submit.outputs.sub_pipeline;
  assert.equal(sp.ok, 3); assert.equal(sp.failed, 0); assert.equal(sp.blocked, 0);
  assert.deepEqual(sp.tasks.map((x) => x.id), ['front', 'art', 'backend']);
  assert.ok(sp.tasks.every((x) => x.status === 'ok' && x.run_id));
  assert.equal(sp.tasks[2].run_id, 'dag1-do-domains-1-backend');
  // 父仍继续走 after
  assert.ok(evs.some((e) => e.type === 'stage.end' && e.stage === 'after' && e.payload.status === 'ok'));
});

test('task DAG: 失败任务的下游被标 blocked 不跑，无关分支照常跑完；节点 failed → run failed', () => {
  const root = workspace();
  const tasks = [
    { id: 'a', domain: 'backend', task: 'a FAIL' },
    { id: 'b', domain: 'frontend', task: 'b', depends_on: ['a'] },
    { id: 'c', domain: 'art', task: 'c' },
  ];
  const r = run(root, 'dag2', tasks);
  assert.notEqual(r.status, 0);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'dag2', 'events.jsonl')).events;
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'do-domains');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_TASKS_FAILED');
  const sp = end.payload.submit.outputs.sub_pipeline;
  assert.deepEqual(sp.tasks.map((x) => x.status), ['failed', 'blocked', 'ok']);
  assert.equal(sp.tasks[1].run_id, undefined, 'blocked task starts no child run');
  assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'dag2-do-domains-1-b')), false);
  assert.equal(readEvents(path.join(root, '.forge', 'runs', 'dag2', 'events.jsonl')).events.at(-1).payload.status, 'failed');
});

test('task DAG: 同一文件两个写任务自动串行（按列表顺序），不需要 declares depends_on', () => {
  const root = workspace();
  const tasks = [
    { id: 'x', domain: 'frontend', task: 'x', writes: ['index.html'] },
    { id: 'y', domain: 'art', task: 'y', writes: ['index.html'] },
    { id: 'z', domain: 'backend', task: 'z' },
  ];
  const r = run(root, 'dag3', tasks);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const t = times(root, 'dag3');
  assert.ok(t.y.start > t.x.end, `same-file writers must be ordered: ${JSON.stringify(t)}`);
  const sp = readEvents(path.join(root, '.forge', 'runs', 'dag3', 'events.jsonl')).events.find((e) => e.type === 'stage.end' && e.stage === 'do-domains').payload.submit.outputs.sub_pipeline;
  assert.deepEqual(sp.tasks.find((x) => x.id === 'y').deps, ['x']);
});

test('task DAG plan: 域后缀流（frontend → flows/frontend.yaml 或 flows/frontend-*.yaml）；环/未知依赖/非数组 → E_TASKS_INPUT', () => {
  const plan = planTasks([{ id: 'a', domain: 'backend' }, { id: 'b', domain: 'art', depends_on: ['a'] }], 'n');
  assert.deepEqual(plan.deps, { a: [], b: ['a'] });
  assert.ok(planTasks([{ id: 'a', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }], 'n').error.code === 'E_TASKS_INPUT');
  assert.ok(planTasks([{ id: 'a', depends_on: ['nope'] }], 'n').error.code === 'E_TASKS_INPUT');
  assert.ok(planTasks('not json', 'n').error.code === 'E_TASKS_INPUT');
  assert.deepEqual(planTasks('[]', 'n').order, []);
  assert.deepEqual(checkTasksNode({ type: 'pipeline', tasks: '{{a.b}}' }), []);
  assert.ok(checkTasksNode({ type: 'pipeline', tasks: 'x', tasks_max: 99 }).length > 0);
  assert.ok(checkTasksNode({ type: 'pipeline', tasks: '{{a.b}}', pipeline: 'flows/x.yaml' }).length > 0);
});

test('task DAG validate: tasks node 没有 pipeline/parallel 也合法；与 pipeline 混用被拒', () => {
  const root = workspace();
  const doc = (node) => ({ id: 'p', version: 1, entry: 'start', nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'pipeline', ...node }], edges: [{ from: 'start', to: 'w' }] });
  assert.deepEqual(validateFlow(doc({ tasks: '{{params.tasks}}' }), { file: 'flows/p.yaml', projectDir: root, p0: false }), []);
  assert.ok(validateFlow(doc({ tasks: '{{params.tasks}}', pipeline: 'flows/art.yaml' }), { file: 'flows/p.yaml', projectDir: root, p0: false }).length > 0);
});

// 重跑（rerun --from）时，前序节点的 outputs 要从 resumed_from.prior 还原：tasks: 节点引用
// `{{planner.tasks}}` 的 rerun 原来会在 runLinear 里抛 "internal error: undefined"。
test('task DAG rerun: --from the tasks node re-resolves {{planner.tasks}} from the prior run outputs', () => {
  const root = workspace();
  fs.writeFileSync(path.join(root, 'tools', 'plan.mjs'), [
    "import fs from 'node:fs';",
    "fs.writeFileSync('tasks.json', JSON.stringify([{ id: 'art', domain: 'art', task: 'art' }]));",
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'flows', 'plan2.yaml'), `id: plan2\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: planner\n    type: script\n    run: node $PROJECT/tools/plan.mjs\n    outputs:\n      tasks: { type: json }\n  - id: do-domains\n    type: pipeline\n    tasks: "{{planner.tasks}}"\n  - id: after\n    type: script\n    run: node $PROJECT/tools/after.mjs\n    outputs:\n      y: { type: json }\nedges:\n  - { from: start, to: planner }\n  - { from: planner, to: do-domains }\n  - { from: do-domains, to: after }\n`);
  const runIt = (args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8', timeout: 60000 });
  const r1 = runIt(['run', '--run', 'rr1', '--flow', 'flows/plan2.yaml']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  // rerun from do-domains: planner is a prior step whose `tasks` output the tasks node reads
  const r2 = runIt(['rerun', '--run', 'rr1', '--from', 'do-domains', '--new-run', 'rr2']);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  const ev2 = readEvents(path.join(root, '.forge', 'runs', 'rr2', 'events.jsonl')).events;
  assert.equal(ev2.find((e) => e.type === 'run.end').payload.status, 'ok');
  const end = ev2.find((e) => e.type === 'stage.end' && e.stage === 'do-domains');
  assert.equal(end.payload.status, 'ok', JSON.stringify(end.payload));
  assert.deepEqual(end.payload.submit.outputs.sub_pipeline.tasks.map((t) => t.id), ['art']);
  assert.ok(ev2.some((e) => e.type === 'stage.end' && e.stage === 'after' && e.payload.status === 'ok'));
  // a rerun of the rerun keeps the earlier prior steps too (planner ran in rr1, was
  // a prior step of rr2 — rr3's prior must still carry its `tasks` output)
  const r3 = runIt(['rerun', '--run', 'rr2', '--from', 'do-domains', '--new-run', 'rr3']);
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  const ev3 = readEvents(path.join(root, '.forge', 'runs', 'rr3', 'events.jsonl')).events;
  const end3 = ev3.find((e) => e.type === 'stage.end' && e.stage === 'do-domains');
  assert.equal(end3.payload.status, 'ok', JSON.stringify(end3.payload));
  assert.deepEqual(end3.payload.submit.outputs.sub_pipeline.tasks.map((t) => t.id), ['art']);
  assert.deepEqual(ev3.find((e) => e.type === 'run.start').payload.resumed_from.prior.map((p) => p.stage), ['planner']);
});

// 子 run 的编排进程在 stage 中途被杀（没写 run.end）：父的 tasks: 节点不能永远等下去，
// 要判该任务 failed（E_RUNTIME_STALE），其余任务照常，run 收尾。
test('task DAG: a child orchestrator that dies without run.end fails fast (E_RUNTIME_STALE), no hang', async () => {
  const root = workspace();
  // a child flow whose stage kills its own orchestrator process (simulates SIGKILL/OOM)
  fs.writeFileSync(path.join(root, 'tools', 'die.mjs'), "process.kill(process.ppid, 'SIGKILL'); await new Promise((r) => setTimeout(r, 500));\n");
  fs.writeFileSync(path.join(root, 'flows', 'dies.yaml'), `id: dies\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      task: { type: string, default: "" }\n  - id: boom\n    type: script\n    run: node $PROJECT/tools/die.mjs\n    outputs:\n      x: { type: json }\nedges:\n  - { from: start, to: boom }\n`);
  fs.writeFileSync(path.join(root, 'flows', 'plan3.yaml'), `id: plan3\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      tasks: { type: string, default: "[]" }\n  - id: do-domains\n    type: pipeline\n    tasks: "{{params.tasks}}"\nedges:\n  - { from: start, to: do-domains }\n`);
  const tasks = [{ id: 'dead', flow: 'flows/dies.yaml', task: 'd' }, { id: 'art', domain: 'art', task: 'art' }];
  // the parent must be started detached: the dying child kills `process.ppid` (its
  // own orchestrator), and with spawnSync that is the test process itself — so use
  // a detached parent and wait for its end by polling the event file.
  const t0 = Date.now();
  const p = spawn(process.execPath, [FORGE, 'run', '--run', 'dagdie', '--flow', 'flows/plan3.yaml', '--param', `tasks=${JSON.stringify(tasks)}`], { cwd: root, detached: true, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, stdio: 'ignore' });
  const evFile = path.join(root, '.forge', 'runs', 'dagdie', 'events.jsonl');
  const t1 = Date.now();
  let done = false;
  while (Date.now() - t1 < 20000) {
    if (fs.existsSync(evFile)) {
      try { if (readEvents(evFile).events.some((e) => e.type === 'run.end')) { done = true; break; } } catch { /* being written */ }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const ms = Date.now() - t0;
  try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ }
  assert.ok(done, 'the run must end on its own, not hang');
  assert.ok(ms < 15000, `took ${ms}ms`);
  const evs = readEvents(evFile).events;
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'do-domains');
  assert.equal(end.payload.status, 'failed');
  const sp = end.payload.submit.outputs.sub_pipeline;
  assert.deepEqual(sp.tasks.map((t) => [t.id, t.status]), [['dead', 'failed'], ['art', 'ok']]);
  assert.equal(sp.tasks[0].code, 'E_RUNTIME_STALE');
});
