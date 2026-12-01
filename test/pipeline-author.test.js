// #流水线:#38 节点选型标准：docs/node-selection.md 与 prompts/pipeline-author.md 是同一份判据；
// 用同一份 web-digest 模板配两个站，节点与连线完全相同，只有参数/提示词不同。
// 纯比较，不跑模型、不连网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../src/yamlish.js';
import { exportFlow, parseFlow } from '../ui/flow-yaml.js';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const criteria = (text) => {
  const m = /<!-- node-selection:criteria -->\n([\s\S]*?)\n<!-- \/node-selection:criteria -->/.exec(text);
  return m ? m[1] : null;
};

test('#38 docs/node-selection.md 与 prompts/pipeline-author.md 的判据段落逐字一致', () => {
  const doc = criteria(read('docs/node-selection.md'));
  const prompt = criteria(read('prompts/pipeline-author.md'));
  assert.ok(doc && doc.length > 500, 'docs 里有判据段落');
  assert.equal(prompt, doc, '两份文件的判据段落必须逐字相同');
  for (const q of ['输出形状', '同一答案', '自己想办法', '多久坏一次', '三条硬规则']) assert.ok(doc.includes(q), q);
  // prompts/<executor>.md 的固定前缀 = 第一个 $SLOT 之前的全部文字；这份文件没有 slot，
  // 所以整份就是固定前缀：加内容不能碰判据段落，改判据要两份一起改。
  assert.equal(prompt.includes('$'), false, 'pipeline-author.md 没有变量槽');
});

test('#38 选型标准的正文照搬自员工的草案（四问 + 节点对照 + 三条硬规则都在判据段落里）', () => {
  const doc = criteria(read('docs/node-selection.md'));
  for (const row of ['`agent`（输出结构化 plan）', '判断 plan 是否完整', '去重、合并、计数、格式化', '发布静态页', '阈值判断']) assert.ok(doc.includes(row), row);
  // 草案里的 7 行节点对照（pipeline 一行是后加的，见 PR 说明）
  assert.equal((doc.match(/^\| /gm) ?? []).length, 8, '表头 + 分隔 + 7 行对照 + pipeline');
});

// 同一模板的两个站：站点特有的东西只在 params 里。
const template = ({ host, feed, goal }) => `id: web-digest
version: 1
entry: analyze
params:
  goal: { type: string, default: "${goal}" }
  allowed_host: { type: string, default: "${host}" }
  feed_url: { type: string, default: "${feed}" }
  min_items: { type: number, default: 3 }
nodes:
  - id: analyze
    uses: block:analyze@1
    with:
      request: "按目标找这个站的采集方式：{{params.goal}}"
  - id: check
    type: judge
    test: { from: analyze.plan, count: { gte: 1 } }
  - id: fetch
    type: script
    run: node $PROJECT/scripts/fetch.mjs
    with:
      url: "{{params.feed_url}}"
      allowed_host: "{{params.allowed_host}}"
    outputs:
      items: { type: json }
  - id: digest
    uses: block:digest@1
    with:
      request: "挑值得看的几条：{{params.goal}}"
  - id: publish
    type: script
    run: node $PROJECT/scripts/publish.mjs
    outputs:
      page: { type: json }
edges:
  - from: analyze
    to: check
  - from: check
    to: fetch
    on: { status: pass }
  - from: fetch
    to: digest
  - from: digest
    to: publish
`;

const SHAPE = (doc) => ({
  nodes: doc.nodes.map((n) => n.id),
  edges: doc.edges.map((e) => `${e.from}->${e.to}${e.on ? ' on ' + (e.on.status ?? JSON.stringify(e.on)) : ''}`),
});
const agentNodes = (doc) => doc.nodes.filter((n) => typeof n.uses === 'string').map((n) => n.id).sort();

test('#38 同一 web-digest 模板配两个站：节点与连线完全相同，只有参数/提示词不同', () => {
  const a = parseYaml(template({ host: '127.0.0.1', feed: 'http://127.0.0.1:1/a.xml', goal: '采 A 站每天的新闻' }));
  const b = parseYaml(template({ host: 'localhost', feed: 'http://localhost:1/b.xml', goal: '采 B 站的榜单' }));
  assert.deepEqual(SHAPE(a), SHAPE(b), '节点与连线一模一样');
  // agent 只在必须理解内容的地方：分析站点、挑哪几条
  assert.deepEqual(agentNodes(a), ['analyze', 'digest']);
  // 站点特有的值只在 params 里，不在节点/边上
  const nodesText = JSON.stringify({ nodes: a.nodes, edges: a.edges });
  for (const site of ['127.0.0.1:1/a.xml', 'localhost:1/b.xml']) assert.ok(!nodesText.includes(site), site);
  assert.equal(a.params.goal.default, '采 A 站每天的新闻');
  assert.equal(b.params.goal.default, '采 B 站的榜单');
});

test('#38 同一模板换站后，只有 run 参数变化：画布导出后语义仍相等（连线不丢）', () => {
  const flow = template({ host: '127.0.0.1', feed: 'http://127.0.0.1:1/a.xml', goal: 'A' });
  const round = exportFlow(parseFlow(flow));
  const before = SHAPE(parseYaml(flow));
  const after = SHAPE(parseYaml(round));
  assert.deepEqual(after, before, '导出不改节点与连线');
});
