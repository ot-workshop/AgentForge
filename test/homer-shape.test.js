// #75 (shangxinha's step 2): the butler's generation also checks the flow's SHAPE
// against the team's rules — alongside the validator, never instead of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFlowShape, proposeFlow } from '../src/homer.js';
import { parseYaml } from '../src/yamlish.js';
import { readFileSync } from 'node:fs';

const REPO = new URL('..', import.meta.url).pathname;
const codes = (flow) => checkFlowShape(flow).map((x) => x.code);

const START = { id: 'start', type: 'start', params: { goal: { type: 'string', default: 'x' } } };
const ARCHIVE = { id: 'collect', type: 'archive', include: ['**/*.html'] };

test('#75 the rules: every problem is one sentence naming the node', () => {
  // the shape asked for in the task: write the prompt (pure transform, cached) → draw
  // (agent, creative) → evaluate (judge) → archive
  const good = {
    nodes: [
      START,
      { id: 'prompt', uses: 'block:design@1', cache: 'reuse', with: { request: '写提示词：{{params.goal}}' } },
      { id: 'draw', uses: 'block:design@1', with: { request: '画图：按 {{prompt.plan}} 画出 cat-bike.html' } },
      { id: 'check', type: 'judge', test: { from: 'draw.plan', len: 10 } },
      ARCHIVE,
    ],
  };
  assert.deepEqual(codes(good), [], JSON.stringify(checkFlowShape(good)));
  // no archive
  const noArchive = { nodes: [START, { ...good.nodes[1] }] };
  assert.deepEqual(codes(noArchive), ['E_SHAPE_NO_ARCHIVE']);
  // several jobs in one agent
  const multi = { nodes: [START, { id: 'all', uses: 'block:design@1', with: { request: '写提示词并画图、再评价结果' } }, ARCHIVE] };
  const m = checkFlowShape(multi).find((x) => x.code === 'E_SHAPE_MULTI_JOB');
  assert.ok(m, JSON.stringify(checkFlowShape(multi)));
  assert.equal(m.node, 'all');
  assert.deepEqual(m.jobs.sort(), ['写提示词', '画图', '评价'].sort());
  // a deterministic step given to an agent
  const det = { nodes: [START, { id: 'fix', uses: 'block:design@1', with: { request: '把图片缩放到 512 像素并改写占位符' } }, ARCHIVE] };
  assert.ok(codes(det).includes('E_SHAPE_NOT_DETERMINISTIC'));
  // a pure transform agent without cache — a suggestion
  const noCache = { nodes: [START, { id: 'summary', uses: 'block:digest@1', with: { request: '总结已有材料 {{params.goal}}' } }, ARCHIVE] };
  const c = checkFlowShape(noCache).find((x) => x.code === 'E_SHAPE_NO_CACHE');
  assert.ok(c && c.node === 'summary');
  assert.match(c.action, /建议写 cache: reuse/);
  assert.match(c.action, /缓存键是 with 绑定的输入 \+ 参数 \+ 提示词内容 \+ 执行器\/模型/);
  // …but a creative or evaluating agent is never required to cache (员工一号: narrowed)
  const creative = { nodes: [START, { id: 'draw', uses: 'block:design@1', with: { request: '画图：画出猫骑自行车' } }, { id: 'judge', uses: 'block:digest@1', with: { request: '评价这张图的构图，打分' } }, ARCHIVE] };
  assert.deepEqual(codes(creative), []);
  // a cache on a creative step is fine; a broken key is not
  const broken = { nodes: [START, { id: 'draw', uses: 'block:design@1', cache: 'reuse', with: { request: '画图：{{params.goal}}', seed: '{{Date.now()}}' } }, ARCHIVE] };
  assert.deepEqual(codes(broken), ['E_SHAPE_CACHE_BROKEN']);
  // a flow with an archive node only (nothing else) is shape-clean
  assert.deepEqual(codes({ nodes: [START, ARCHIVE] }), []);
});

test('#75 the generation path carries the shape beside the validator, and never blocks the YAML', async () => {
  const flow = [
    'id: shape-demo',
    'version: 1',
    'entry: start',
    'nodes:',
    '  - id: start',
    '    type: start',
    '  - id: all',
    '    uses: block:design@1',
    '    with:',
    '      request: "写提示词并画图、再评价结果"',
    'edges:',
    '  - { from: start, to: all }',
  ].join('\n');
  const ask = async () => ({ answer: 'one flow\n```yaml\n' + flow + '\n```\n' });
  const out = await proposeFlow({ rootDir: REPO, question: '做一张图', ask, deps: {} });
  assert.ok(out.yaml, JSON.stringify(out));
  assert.ok(Array.isArray(out.shape) && out.shape.length >= 2, JSON.stringify(out.shape));
  const got = out.shape.map((x) => x.code).sort();
  // several jobs in one agent, no archive, and (that same step being a pure transform
  // it cannot even be one) no cache — each listed on its own
  assert.deepEqual(got, ['E_SHAPE_MULTI_JOB', 'E_SHAPE_NO_ARCHIVE', 'E_SHAPE_NO_CACHE']);
  // the shape problems do NOT go into the validator's errors, and the YAML is still there
  assert.deepEqual(out.errors, [], 'the validator has nothing to say about it');
  // a flow whose shape is clean carries no shape list, and flow is offered
  const clean = [
    'id: shape-clean',
    'version: 1',
    'entry: start',
    'nodes:',
    '  - id: start',
    '    type: start',
    '  - id: draw',
    '    uses: block:design@1',
    '    with:',
    '      request: "画图：画出猫骑自行车"',
    '  - id: collect',
    '    type: archive',
    '    include: ["**/*.html"]',
    'edges:',
    '  - { from: start, to: draw }',
    '  - { from: draw, to: collect }',
  ].join('\n');
  const out2 = await proposeFlow({ rootDir: REPO, question: '做一张图', ask: async () => ({ answer: '```yaml\n' + clean + '\n```' }), deps: {} });
  assert.equal(out2.shape, undefined);
  assert.ok(out2.flow, JSON.stringify(out2.errors));
});

test('#75 the generation prompt states the team rules and the skeleton ends in an archive node', () => {
  const p = readFileSync(new URL('../prompts/homer-pipeline.md', import.meta.url), 'utf8');
  for (const line of ['Team rules', 'A step that can be written down is a script', 'One agent, one job', '`cache: reuse` for a pure transform', 'End with an archive node']) {
    assert.ok(p.includes(line), line);
  }
  // the skeleton: the block's fill-in placeholders replaced by values, then it parses
  const after = p.split('Start from this skeleton')[1] ?? '';
  const body = /```yaml\n([\s\S]*?)```/.exec(after)?.[1];
  assert.ok(body, 'the skeleton is in the prompt');
  const filled = body
    .replace('id: <short-name>', 'id: skeleton')
    .replace('<what the person changes>', 'x')
    .replace('block:<one from the list below>@<n>', 'block:design@1')
    .replace(/<every input the block declares>: "<see the type rule[^"]*"/, 'request: "{{params.goal}}"')
    .replace('<an existing script, as in the examples>', 'scripts/x.mjs');
  const doc = parseYaml(filled, 'skeleton');
  assert.ok(doc.nodes.some((n) => n.type === 'archive'), 'the skeleton ends in an archive node');
  const last = doc.nodes[doc.nodes.length - 1];
  assert.equal(last.type, 'archive');
});
