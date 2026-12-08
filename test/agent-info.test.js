// #68 (shangxinha, step 1): what an agent node is, read-only, from its files — the
// block, the AgentSpec, the role, the executor/model in effect (and where each comes
// from), the prompt prefix of that executor, and the memory that reaches the step.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentInfo } from '../src/serve.js';
import { writeMemories } from '../src/memory.js';

const REPO = new URL('..', import.meta.url).pathname;

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-info-'));
  for (const d of ['blocks', 'agents', 'roles', 'prompts', 'flows', 'checks']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  fs.mkdirSync(path.join(root, '.forge', 'memory'), { recursive: true });
  return root;
}

test('#68 build/analyze/digest: block → agent → role, the executor and model with their source, the prompt of that executor', () => {
  const root = project();
  const build = agentInfo(root, { uses: 'block:build@1', nodeId: 'build' });
  assert.equal(build.block.file, 'blocks/build/v1.yaml');
  assert.equal(build.agent.file, 'agents/coder.yaml');
  assert.equal(build.agent.responsibility, 'builder');
  assert.equal(build.role.file, 'roles/builder.yaml');
  assert.match(build.role.mission, /设计计划/);
  assert.deepEqual(build.role.may_not, ['modify_checks', 'modify_frozen', 'network']);
  // the AgentSpec says runner: fake, so that is the executor and its source is the spec
  // #68 review: an executor from the spec's `runner:` says so (`via: runner`)
  assert.deepEqual(build.executor, { value: 'fake', from: 'agent', via: 'runner', source: 'AgentSpec 里写的' });
  assert.equal(build.model.value, 'fake');
  // the prompt is the one of the executor in effect
  // `fake` has no prompt file of its own, so the block says so instead of inventing one
  assert.equal(build.prompt, undefined);
  assert.match(build.promptMissing, /prompts\/fake\.md is not there/);

  // analyze: the node's own runtime wins, and its source says so
  const analyze = agentInfo(root, { uses: 'block:analyze@1', nodeId: 'a', nodeRuntime: { executor: 'claude-code', model: 'free-model' } });
  assert.equal(analyze.agent.file, 'agents/site-analyst.yaml');
  assert.deepEqual(analyze.executor, { value: 'claude-code', from: 'node', source: '节点上写的' });
  assert.deepEqual(analyze.model, { value: 'free-model', from: 'node', source: '节点上写的' });
  assert.equal(analyze.prompt.file, 'prompts/claude-code.md', 'the prompt follows the executor in effect');

  // digest (news-editor): no executor on the node — the spec's runner is what counts
  const digest = agentInfo(root, { uses: 'block:digest@1', nodeId: 'd' });
  assert.equal(digest.agent.file, 'agents/news-editor.yaml');
  assert.equal(digest.executor.from, 'agent');
  assert.equal(digest.executor.value, fs.readFileSync(path.join(REPO, 'agents/news-editor.yaml'), 'utf8').match(/runner:\s*(\S+)/)[1]);
});

test('#68 a missing field is left out, never filled: no role, no model, no memory', () => {
  const root = project();
  // a spec without a role and without a model/runner: only what the files say
  fs.writeFileSync(path.join(root, 'agents', 'bare.yaml'), 'name: bare\nversion: 1\n');
  fs.mkdirSync(path.join(root, 'blocks', 'bare'), { recursive: true });
  fs.writeFileSync(path.join(root, 'blocks', 'bare', 'v1.yaml'), 'id: bare\nversion: 1\nagent: bare@1\ninputs: {}\noutputs: {out: {type: json}}\n');
  const info = agentInfo(root, { uses: 'block:bare@1', nodeId: 'x' });
  assert.equal(info.agent.file, 'agents/bare.yaml');
  assert.equal(info.role, undefined, 'no responsibility → no role block');
  assert.equal(info.roleMissing, undefined);
  assert.deepEqual(info.executor, { default: true, source: '平台默认' }, 'no executor anywhere → platform default, said as such');
  assert.equal(info.executor.via, undefined);
  assert.deepEqual(info.model, { default: true, source: '平台默认' });
  assert.deepEqual(info.memory, []);
  assert.equal(info.prompt.file, 'prompts/opencode.md', 'the platform default executor is opencode');
  // a spec naming a role file that is not there says so and does not invent one
  fs.writeFileSync(path.join(root, 'agents', 'ghost.yaml'), 'name: ghost\nversion: 1\nresponsibility: nobody\n');
  fs.mkdirSync(path.join(root, 'blocks', 'ghost'), { recursive: true });
  fs.writeFileSync(path.join(root, 'blocks', 'ghost', 'v1.yaml'), 'id: ghost\nversion: 1\nagent: ghost@1\noutputs: {out: {type: json}}\n');
  const g = agentInfo(root, { uses: 'block:ghost@1', nodeId: 'g' });
  assert.equal(g.role, undefined);
  assert.equal(g.roleMissing, 'roles/nobody.yaml is not there');
  // no block at all
  const none = agentInfo(root, { uses: 'not-a-block', nodeId: 'n' });
  assert.match(none.blockMissing, /block:<id>@<v>/);
  assert.equal(none.agent, undefined);
});

test('#68 the memory shown is the one that reaches this step: L1 of the node, L2 of its group (the project memory is not a step write)', () => {
  const root = project();
  // an AgentSpec in a group, so L2 has a scope to land in
  fs.appendFileSync(path.join(root, 'agents', 'coder.yaml'), 'group: coders\n');
  const doc = { nodes: [{ id: 'build', uses: 'block:build@1' }] };
  // a write's text is `content` (an empty write is skipped, not an error); L1/L2 are
  // per-step writes, L3 is the project record (#27's placement rule)
  const w = writeMemories({ rootDir: root, doc, stage: 'build', runId: 'r1', iteration: 1, writes: [
    { layer: 'L1', content: '节点自己的经验' },
    { layer: 'L2', content: '这组 agent 的约定' },
  ] });
  assert.equal(w.length, 2, `two notes are written (L3 is the project's own record, not this node's): ${JSON.stringify(w.map((x) => x.layer))}`);
  // one for another node: it must not show up here
  writeMemories({ rootDir: root, doc: { nodes: [{ id: 'other', uses: 'block:build@1' }] }, stage: 'other', runId: 'r1', iteration: 1, writes: [{ layer: 'L1', content: '别的节点的经验' }] });
  const info = agentInfo(root, { uses: 'block:build@1', nodeId: 'build' });
  const layers = info.memory.map((m) => m.layer).sort();
  assert.deepEqual(layers, ['L1', 'L2']);
  assert.ok(info.memory.some((m) => m.body === '节点自己的经验' && m.scope === 'agent' && m.fromThisStep === true));
  assert.ok(info.memory.some((m) => m.body === '这组 agent 的约定' && m.scope === 'group'));
  assert.equal(info.memory.some((m) => m.body === '别的节点的经验'), false);
  // #68 review: the project's own memory is listed but labelled as not written by this step
  const projectId = 'l3-project-project-aaaa';
  fs.writeFileSync(path.join(root, '.forge', 'memory', `${projectId}.md`), '---\nlayer: L3\nscope: project\nowner: project\nstage: x\niteration: 1\nrun: r0\nat: 2026-01-01T00:00:00.000Z\nupdated: 2026-01-01T00:00:00.000Z\nuse: 0\ntitle: t\ncontentHash: abc\nsubject: t\n---\n\n项目自己的记录\n');
  const again = agentInfo(root, { uses: 'block:build@1', nodeId: 'build' });
  const p3 = again.memory.find((m) => m.layer === 'L3');
  assert.ok(p3, 'L3 is listed');
  assert.equal(p3.fromThisStep, false);
});
