// #流水线:#18 失败节点重跑：`forge rerun` 是一次新 run，从原 run 的失败步接着走。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents, EventWriter } from '../src/eventlog.js';
import { project } from '../src/project.js';
import { readOriginalRun, resumePoint, RERUN_ACCEPTABLE_CODES, filterRerunErrors } from '../src/run.js';

const ROOT = new URL('..', import.meta.url).pathname;
const FORGE = path.join(ROOT, 'bin', 'forge.js');

function project_() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rerun-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
    for (const f of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', f + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
return root;
}

function forge(root, args, fake = '1') {
  const r = spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: fake }, encoding: 'utf8' });
  return r;
}

const events = (root, id) => [...project(readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events, 0)];
const keys = (evs) => evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`);

test('#流水线:#18 块本身失败（不在循环上限上）：续跑从那一格原地重跑，轮次号不变', () => {
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'orig', '--flow', 'flows/main.yaml'], 'fail-build').status, 1);
  const r = forge(root, ['rerun', '--run', 'orig', '--new-run', 'again'], '1');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const evs = events(root, 'again');
  assert.deepEqual(keys(evs), ['build@1', 'verify@1'], 'build@1 重来一次，不是 @2');
  const start = evs.find((e) => e.type === 'run.start');
  assert.equal(start.payload.resumed_from.run_id, 'orig');
  assert.equal(start.payload.resumed_from.stage, 'build');
  assert.equal(start.payload.resumed_from.iteration, 1);
  // 块失败时那一格要重跑，所以它不在 prior 里；它前面成功的那一格在
  assert.deepEqual(start.payload.resumed_from.prior.map((p) => `${p.stage}@${p.iteration}:${p.status}`), ['design@1:ok']);
  // 判据 2：prior 的 artifacts/summary 就是原 run 同一 stage.end.payload.submit 的原样
  const origEnd = events(root, 'orig').find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.deepEqual(start.payload.resumed_from.prior[0].artifacts, origEnd.payload.submit.artifacts);
  assert.equal(start.payload.resumed_from.prior[0].summary, origEnd.payload.submit.summary);
  assert.equal(start.payload.resumed_from.prior[0].seq, origEnd.seq);
  // 判据 1：原 run 前序格在新 run 里没有任何 stage.start/stage.end
  assert.ok(!evs.some((e) => (e.type === 'stage.start' || e.type === 'stage.end') && e.stage === 'design'));
});

test('#流水线:#18 循环到上限失败：续跑从 on: fail 边的目标进入（build@4），上限的计数不从零开始', () => {
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'cap', '--flow', 'fixtures/loop-bounded.yaml'], 'retry-verify:9').status, 1);
  const capEnd = events(root, 'cap').at(-1);
  assert.equal(capEnd.payload.code, 'E_LIMIT_UNBOUNDED');
  // 同一个 fake 再跑：verify@4 又失败，但 goto 计数已满 → 不再 goto，直接按上限收尾
  const r = forge(root, ['rerun', '--run', 'cap', '--new-run', 'cap-again'], 'retry-verify:9');
  assert.equal(r.status, 1);
  const evs = events(root, 'cap-again');
  assert.deepEqual(keys(evs), ['build@4', 'verify@4']);
  assert.equal(evs.filter((e) => e.type === 'flow.goto').length, 0, '上限的预算不能因为续跑多给一轮');
  assert.equal(evs.at(-1).payload.code, 'E_LIMIT_UNBOUNDED');
  // 原 run 失败那格在 prior 里（没被重跑）
  const prior = evs.find((e) => e.type === 'run.start').payload.resumed_from.prior;
  assert.ok(prior.some((p) => p.stage === 'verify' && p.iteration === 3 && p.status === 'failed'));
});

test('#流水线:#18 原 run 没有失败步 / 未知 stage / 原 run 未结束：各自结构化拒绝，不建 run 目录', () => {
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'ok', '--flow', 'flows/main.yaml'], '1').status, 0);
  const runsBefore = fs.readdirSync(path.join(root, '.forge', 'runs')).length;
  const nothing = JSON.parse(forge(root, ['rerun', '--run', 'ok', '--new-run', 'n1', '--json']).stdout);
  assert.equal(nothing.errors[0].code, 'E_NOTHING_TO_RERUN');
  const unknown = JSON.parse(forge(root, ['rerun', '--run', 'ok', '--new-run', 'n2', '--from', 'nope', '--json']).stdout);
  assert.equal(unknown.errors[0].code, 'E_UNKNOWN_STAGE');
  assert.equal(fs.readdirSync(path.join(root, '.forge', 'runs')).length, runsBefore, '拒绝不建 run 目录');
  // 未结束的原 run：手写一条没有 run.end 的事件流
  const dir = path.join(root, '.forge', 'runs', 'open');
  fs.mkdirSync(dir, { recursive: true });
  const w = new EventWriter(dir, []).open();
  w.append({ run_id: 'open', stage: null, actor: { kind: 'orchestrator', name: 't' }, type: 'run.start', payload: {} });
  w.close();
  const open = JSON.parse(forge(root, ['rerun', '--run', 'open', '--new-run', 'n3', '--json']).stdout);
  assert.equal(open.errors[0].code, 'E_RUN_IN_PROGRESS');
});

test('#流水线:#18 流程 sha 变了：默认 E_FLOW_CONTENT_DRIFT 且不建目录；--accept-flow-change 才继续并记两边 sha', () => {
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'd0', '--flow', 'flows/main.yaml'], 'fail-build').status, 1);
  const flow = path.join(root, 'flows', 'main.yaml');
  fs.appendFileSync(flow, '\n# edited after the original run\n');
  const refused = forge(root, ['rerun', '--run', 'd0', '--new-run', 'no', '--json']);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).errors[0].code, 'E_FLOW_CONTENT_DRIFT');
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'no')));
  const ok = forge(root, ['rerun', '--run', 'd0', '--new-run', 'yes', '--accept-flow-change', '--json']);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const start = events(root, 'yes').find((e) => e.type === 'run.start');
  assert.equal(start.payload.flowChange.from.length, 64);
  assert.equal(start.payload.flowChange.to.length, 64);
  assert.notEqual(start.payload.flowChange.from, start.payload.flowChange.to);
});

test('#流水线:#18 单独 E_MISSING_EXIT 必须拒；E_MISSING_EXIT 随 E_CYCLE 才放行（员工一号 e7269597 的两个形状）', () => {
  assert.deepEqual([...RERUN_ACCEPTABLE_CODES].sort(), ['E_CYCLE', 'E_P0_UNSUPPORTED']);
  // 白名单过滤本身（不跑子进程）：这里断言的是"随行"这一条规则——
  // E_MISSING_EXIT 只在同一份报错里有 E_CYCLE 时才被过滤掉（放行），否则照留（拒绝）。
  const drop = (codes) => filterRerunErrors(codes.map((code) => ({ code })), RERUN_ACCEPTABLE_CODES).map((e) => e.code);
  assert.deepEqual(drop(['E_MISSING_EXIT']), ['E_MISSING_EXIT'], 'alone: refused');
  assert.deepEqual(drop(['E_MISSING_EXIT', 'E_CYCLE']), [], 'beside E_CYCLE: tolerated');
  assert.deepEqual(drop(['E_CYCLE']), [], 'shape: tolerated');
  assert.deepEqual(drop(['E_UNKNOWN_REF']), ['E_UNKNOWN_REF'], 'reference: refused');
  assert.deepEqual(drop(['E_P0_UNSUPPORTED']), [], 'P0 shape: tolerated');
  // 端到端：形状类的 flow（E_CYCLE + E_MISSING_EXIT）在 --accept-flow-change 下能续跑；
  // 引用类（build 指向不存在的块）照拒，且不建 run 目录。
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 's0', '--flow', 'flows/main.yaml'], 'fail-build').status, 1);
  const base = fs.readFileSync(path.join(root, 'flows/main.yaml'), 'utf8');
  const shapeFlow = path.join(root, 'flows/shape.yaml');
  fs.writeFileSync(shapeFlow, `${base}  - from: verify\n    to: design\n    on:\n      from: check.result\n      status: fail\n`);
  const shape = forge(root, ['rerun', '--run', 's0', '--new-run', 'shape', '--flow', 'flows/shape.yaml', '--accept-flow-change', '--json']);
  assert.equal(shape.status, 0, `${shape.stdout}${shape.stderr}`);
  const refFlow = path.join(root, 'flows/ref.yaml');
  fs.writeFileSync(refFlow, base.replace('    uses: block:build@1', '    uses: block:no-such-block@1'));
  const ref = forge(root, ['rerun', '--run', 's0', '--new-run', 'refused', '--flow', 'flows/ref.yaml', '--accept-flow-change', '--json']);
  assert.equal(ref.status, 1);
  // 未知块引用会被入口先判成「接缝/未绑定」一类；关键是它不在白名单、被拒且不建目录
  const refCode = JSON.parse(ref.stdout).errors[0].code;
  assert.ok(['E_UNKNOWN_REF', 'E_UNBOUND_INPUT', 'E_CONTRACT_MISMATCH'].includes(refCode), refCode);
  assert.ok(!RERUN_ACCEPTABLE_CODES.has(refCode));
  assert.ok(!fs.existsSync(path.join(root, '.forge', 'runs', 'refused')));
});

// The two shapes 员工一号 e7269597 gave, end to end through `rerun --accept-flow-change`:
//   - a BOUNDED back edge (verify -> build, max_iterations: 2) is not counted as a cycle,
//     but the graph still has no terminal node: `validate` reports E_MISSING_EXIT alone.
//     Alone it means "this flow really has no exit" — refused, and no run dir is made.
//   - a self loop (build -> build, no bound) reports E_MISSING_EXIT + E_CYCLE: the exit
//     complaint rides along with the tolerated shape code, so the rerun starts.
const ONLY_MISSING_EXIT = `id: only-missing-exit-3
version: 1
entry: design
nodes:
  - id: design
    uses: block:design@1
    with:
      request: "{{input.request}}"
  - id: build
    uses: block:build@1
  - id: verify
    uses: block:verify@1
edges:
  - from: design
    to: build
  - from: build
    to: verify
  - id: back
    from: verify
    to: build
    max_iterations: 2
`;
const SELF_LOOP = `id: self-loop-no-limit
version: 1
entry: design
nodes:
  - id: design
    uses: block:design@1
    with:
      request: "{{input.request}}"
  - id: build
    uses: block:build@1
edges:
  - from: design
    to: build
  - id: self
    from: build
    to: build
`;

test('#流水线:#18 单独 E_MISSING_EXIT（有界回边、无出口）端到端被拒：rc=1 且不建 run 目录', () => {
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'm0', '--flow', 'flows/main.yaml'], 'fail-build').status, 1);
  fs.writeFileSync(path.join(root, 'flows/only-exit.yaml'), ONLY_MISSING_EXIT);
  const v = forge(root, ['validate', 'flows/only-exit.yaml', '--json']);
  assert.deepEqual(JSON.parse(v.stdout).errors.map((e) => e.code), ['E_MISSING_EXIT'], 'the shape alone, as given');
  const before = fs.readdirSync(path.join(root, '.forge', 'runs')).sort();
  const r = forge(root, ['rerun', '--run', 'm0', '--new-run', 'refused', '--flow', 'flows/only-exit.yaml', '--accept-flow-change', '--json']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).errors.map((e) => e.code), ['E_MISSING_EXIT']);
  assert.deepEqual(fs.readdirSync(path.join(root, '.forge', 'runs')).sort(), before, 'no run dir for the refused rerun');
});

test('#流水线:#18 E_MISSING_EXIT 与 E_CYCLE 同报（build->build 自环）在 --accept-flow-change 下放行', () => {
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'l0', '--flow', 'flows/main.yaml'], 'fail-build').status, 1);
  fs.writeFileSync(path.join(root, 'flows/self.yaml'), SELF_LOOP);
  const v = forge(root, ['validate', 'flows/self.yaml', '--json']);
  assert.deepEqual(JSON.parse(v.stdout).errors.map((e) => e.code).sort(), ['E_CYCLE', 'E_MISSING_EXIT'], 'both reported together');
  const r = forge(root, ['rerun', '--run', 'l0', '--new-run', 'tolerated', '--flow', 'flows/self.yaml', '--accept-flow-change', '--json']);
  // Tolerated means the walk may start, not that the self loop is walkable: it has
  // no bound, so the walk takes build@1 once and stops at that edge with the
  // unbounded-edge ending (the edge's own declared id `self`, 0 gotos). What is
  // asserted here is that this shape is NOT refused up front for E_MISSING_EXIT.
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const errCode = JSON.parse(r.stdout).errors[0].code;
  assert.notEqual(errCode, 'E_MISSING_EXIT', 'the exit complaint rode along with E_CYCLE');
  assert.notEqual(errCode, 'E_CYCLE');
  assert.equal(errCode, 'E_LIMIT_UNBOUNDED');
  const evs = events(root, 'tolerated');
  assert.deepEqual(keys(evs), ['build@1'], 'the walk starts at the failed cell');
  const end = evs.find((e) => e.type === 'run.end').payload;
  assert.equal(end.loopId, 'self', 'the declared id, never a synthesized from->to');
  assert.equal(end.fix.loop_id, 'self');
  assert.equal(end.iterations, 0);
  assert.ok(!JSON.stringify(evs).includes('build->build'), 'no synthesized from->to loopId');
});

test('#流水线:#18 接受流程变更后原来的上限没了：run.end 不发明 loopId，iterations 记真实 goto 数（员工一号 09b72e0f）', () => {
  const root = project_();
  const bounded = fs.readFileSync(path.join(root, 'fixtures/loop-bounded.yaml'), 'utf8');
  // The edit removes the bound of verify -> build only: it becomes an unbounded back
  // edge, and the rest of the flow still has its exit (verify -> ops).
  fs.writeFileSync(path.join(root, 'flows/nobound.yaml'), bounded.replace('    max_iterations: 2\n', ''));
  // The same, plus one index-less self loop whose only exit complaint is its own:
  // the walk takes build@4 first and stops on the unbounded verify -> build edge;
  // the self loop is never reached.
  fs.writeFileSync(path.join(root, 'flows/nobound-self.yaml'), `${bounded.replace('    max_iterations: 2\n', '')}  - from: ops\n    to: ops\n`);
  const cases = [{ flow: 'nobound' }, { flow: 'nobound-self' }];
  for (const c of cases) {
    // Every case runs on its own original run, so the goto count it starts with is 2.
    assert.equal(forge(root, ['run', '--run', `o-${c.flow}`, '--flow', 'fixtures/loop-bounded.yaml'], 'retry-verify:5').status, 1);
    const r = forge(root, ['rerun', '--run', `o-${c.flow}`, '--new-run', `n-${c.flow}`, '--flow', `flows/${c.flow}.yaml`, '--accept-flow-change', '--json']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const evs = events(root, `n-${c.flow}`);
    assert.deepEqual(keys(evs), ['build@4'], `${c.flow}: starts at the back edge target, then the unbounded edge stops the walk`);
    const end = evs.find((e) => e.type === 'run.end').payload;
    assert.equal(end.code, 'E_LIMIT_UNBOUNDED');
    // No bound at all is not "the bound ran out": no loopId is invented (the walk keeps
    // the parsed edge, which carries no raw declaration, so this is null), and
    // `iterations` is what this walk really did through that edge (0 gotos), not 0-from-a
    // made-up loop counter or 2-from-the-original.
    assert.equal(end.loopId, null, `${c.flow}: never a synthesized loopId`);
    assert.equal(end.fix.loop_id, null, `${c.flow}: the same value in fix`);
    assert.equal(end.iterations, 0, `${c.flow}: this walk took no goto through that edge`);
    assert.equal(end.fix.max_iterations, null);
    assert.equal(`${end.from}->${end.to}`, 'build->verify');
    assert.ok(!JSON.stringify(evs).includes('build->verify'), `${c.flow}: no synthesized from->to loopId`);
  }
  // The same edit on a flow whose only back edge is an index-less self loop (no
  // declared id): the single build@1 then stops on it, and again nothing is invented.
  fs.writeFileSync(path.join(root, 'flows/selfonly.yaml'), SELF_LOOP);
  assert.equal(forge(root, ['run', '--run', 'o-self', '--flow', 'flows/main.yaml'], 'fail-build').status, 1);
  const rs = forge(root, ['rerun', '--run', 'o-self', '--new-run', 'n-self', '--flow', 'flows/selfonly.yaml', '--accept-flow-change', '--json']);
  assert.equal(rs.status, 1, rs.stdout + rs.stderr);
  const selfEnd = events(root, 'n-self').find((e) => e.type === 'run.end').payload;
  assert.equal(selfEnd.loopId, 'self', 'an edge that does declare an id keeps it');
  assert.equal(selfEnd.iterations, 0);
  assert.equal(`${selfEnd.from}->${selfEnd.to}`, 'build->build');
});

test('#流水线:#18 续跑入口不写 stage.start/stage.end.payload.iteration：重跑后同一格是 @2，不是 @1', () => {
  // 员工一号 56bb871f / 6a0c7e4c：编号只来自事件的 `iteration`（M3 判据）。续跑一轮之后，
  // 回边再进入的那一格必须继续数到 @2；若事件里另有一份 `payload.iteration`，读者按它
  // 渲染就会把 @2 读回 @1 —— 这条把「入口不写第二份编号」钉死。
  const root = project_();
  assert.equal(forge(root, ['run', '--run', 'orig', '--flow', 'fixtures/loop-bounded.yaml'], 'retry-verify:5').status, 1);
  const again = forge(root, ['rerun', '--run', 'orig', '--new-run', 'again'], '1');
  assert.equal(again.status, 0, again.stderr + again.stdout);
  for (const id of ['orig', 'again']) {
    for (const ev of events(root, id)) {
      if (ev.type !== 'stage.start' && ev.type !== 'stage.end') continue;
      assert.equal(Object.hasOwn(ev.payload, 'iteration'), false, `${id} ${ev.type} ${ev.stage}@${ev.iteration} carries payload.iteration`);
    }
  }
  // 原 run 到上限即停（build 已进 3 次），续跑从 build@4 开始，verify@4 这次通过。
  assert.deepEqual(keys(events(root, 'again')).slice(0, 2), ['build@4', 'verify@4']);
});
