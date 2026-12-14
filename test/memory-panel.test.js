// #94 (shangxinha: 「选中流水线以后，项目记忆、流水线记忆、各个 agent 职责这些分层记忆我都在界面上看不到」):
// GET /memory and GET /roles are the two read-only views behind the canvas 记忆 tab and
// the agent part of 选中节点. Nothing here writes; a read-only project answers 200.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { writeMemories } from '../src/memory.js';
import { memoryView, rolesView } from '../src/memory-view.js';
import { createServer } from '../src/serve.js';

const REPO = new URL('..', import.meta.url).pathname;
const README_TEXT = '# 测试项目\n\n这是 README 里的项目背景。\n';

function project({ readme = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-memory-panel-'));
  for (const d of ['blocks', 'agents', 'roles', 'flows', 'ui']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  if (readme) fs.writeFileSync(path.join(root, 'README.md'), README_TEXT);
  return root;
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const close = (server) => { server.closeAllConnections?.(); return new Promise((r) => server.close(() => r())); };
const get = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    let s = '';
    res.on('data', (c) => (s += c));
    res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '', json, text: s }); });
  }).on('error', reject);
});

// A flow whose stage `write` may write memory: L1 stays with the stage, L2 lands on the project.
const doc = { nodes: [{ id: 'write', uses: 'script:write@1' }, { id: 'draw', uses: 'block:draw@1' }] };

test('#94 /memory on an empty project: notes [] and README as a marked fallback, never as a note', async () => {
  const root = project();
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const r = await get(port, '/memory');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.project, []);
    assert.deepEqual(r.json.groups, []);
    assert.deepEqual(r.json.agents, []);
    assert.deepEqual(r.json.other, []);
    assert.equal(r.json.fallback.source, 'README.md');
    assert.match(r.json.fallback.body, /README 里的项目背景/);
    // no fallback when there is no README: said, not invented
    fs.unlinkSync(path.join(root, 'README.md'));
    const none = await get(port, '/memory');
    assert.equal(none.status, 200);
    assert.equal(none.json.fallback.missing, true);
    assert.equal(none.json.fallback.body, null);
  } finally { await close(server); }
});

test('#94 /memory groups one L1 and one L2: an agent note by owner, a project decision under project', async () => {
  const root = project();
  writeMemories({ rootDir: root, doc, stage: 'write', runId: 'run-1', iteration: 1, writes: [{ layer: 'L1', title: 'notes of the writer', content: 'writer private note' }] });
  writeMemories({ rootDir: root, doc, stage: 'write', runId: 'run-1', iteration: 1, writes: [{ layer: 'L2', title: 'deploy day', content: 'we deploy on Tuesday' }] });
  // a second file of the same subject with a different conclusion (written as an editor
  // or a merge would leave it): both stay, each names the other in conflicts (#27)
  const dir = path.join(root, '.forge', 'memory');
  const first = fs.readdirSync(dir).find((f) => f.endsWith('.md') && fs.readFileSync(path.join(dir, f), 'utf8').includes('we deploy on Tuesday'));
  const firstId = first.slice(0, -3);
  const copy = fs.readFileSync(path.join(dir, first), 'utf8').replace('we deploy on Tuesday', 'we deploy on Wednesday').replace('contentHash: ', 'contentHash: 0');
  const secondId = 'l2-project-project-deploy-day-22222222';
  fs.writeFileSync(path.join(dir, `${secondId}.md`), copy, { mode: 0o600 });
  const v = memoryView(root);
  assert.equal(v.project.length, 2, 'two project (L2) conclusions');
  assert.equal(v.agents.length, 1);
  assert.equal(v.agents[0].owner, 'write');
  assert.equal(v.agents[0].notes.length, 1);
  assert.equal(v.agents[0].notes[0].layer, 'L1');
  assert.equal(v.agents[0].notes[0].body, 'writer private note');
  assert.equal(v.agents[0].notes[0].stage, 'write');
  assert.equal(v.agents[0].notes[0].run, 'run-1');
  assert.equal(v.agents[0].notes[0].use, 0);
  const tue = v.project.find((n) => n.body === 'we deploy on Tuesday');
  const wed = v.project.find((n) => n.body === 'we deploy on Wednesday');
  assert.ok(tue && wed, 'both conclusions are kept');
  assert.deepEqual(tue.conflicts, [wed.id]);
  assert.deepEqual(wed.conflicts, [tue.id]);
  assert.deepEqual(tue.supersedes, []);
  assert.equal(v.fallback, undefined, 'no fallback when there is project memory');
  // every note names a project-relative file, never an absolute path
  for (const n of [...v.project, ...v.agents.flatMap((a) => a.notes)]) {
    assert.equal(path.isAbsolute(n.file), false);
    assert.match(n.file, /^\.forge\/memory\/.+\.md$/);
  }
  // and through the route, the same
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const r = await get(port, '/memory');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, JSON.parse(JSON.stringify(v)));
    assert.equal(r.text.includes(root), false, 'no absolute path in the payload');
  } finally { await close(server); }
});

test('#94 /roles: every agent with its name, identity, responsibility and role; a missing or broken role is a problem, never a 500', async () => {
  const root = project();
  // no role at all
  fs.writeFileSync(path.join(root, 'agents', 'bare.yaml'), 'name: bare\nversion: 1\nidentity:\n  role: 没有职责的 agent\nmodel: { provider: fake, model: fake }\n');
  // responsibility points at a role file that is not there
  fs.writeFileSync(path.join(root, 'agents', 'ghost.yaml'), 'name: ghost\nversion: 1\nresponsibility: nobody\n');
  // a broken role YAML
  fs.writeFileSync(path.join(root, 'roles', 'broken.yaml'), 'id: broken\nmission: [unclosed\n');
  fs.writeFileSync(path.join(root, 'agents', 'broke.yaml'), 'name: broke\nversion: 1\nresponsibility: broken\n');
  // a broken agent YAML: its file name is the only name there is
  fs.writeFileSync(path.join(root, 'agents', 'bad.yaml'), 'name: [unclosed\n');
  // a spec whose `name:` differs from its file name is listed under the spec's name,
  // and its file is still the relative agents/<file>.yaml
  fs.writeFileSync(path.join(root, 'agents', 'alias.yaml'), 'name: alias-agent\nversion: 1\nidentity:\n  role: 别名\n');

  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const r = await get(port, '/roles');
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.json.agents.map((a) => [a.name, a]));
    // a healthy one: coder → builder
    assert.equal(by.coder.file, 'agents/coder.yaml');
    assert.deepEqual(by.coder.identity, { role: '实现' });
    assert.equal(by.coder.responsibility, 'builder');
    assert.equal(by.coder.role.id, 'builder');
    assert.equal(by.coder.role.file, 'roles/builder.yaml');
    assert.match(by.coder.role.mission, /设计计划/);
    assert.ok(by.coder.role.criteria.length > 0);
    assert.ok(by.coder.role.may.includes('write_src'));
    assert.ok(by.coder.role.may_not.includes('modify_checks'));
    assert.equal(by.coder.problem, undefined);
    // no role → problem, role null
    assert.equal(by.bare.responsibility, null);
    assert.equal(by.bare.role, null);
    assert.match(by.bare.problem, /responsibility/);
    assert.match(by.bare.identity.role, /没有职责/);
    // missing role file → problem names the file, the pointer is kept
    assert.equal(by.ghost.responsibility, 'nobody');
    assert.match(by.ghost.problem, /roles\/nobody\.yaml/);
    // broken role YAML → problem, not a crash
    assert.match(by.broke.problem, /roles\/broken\.yaml/);
    assert.equal(by.broke.role, null);
    // broken agent YAML → problem on that agent, others still present
    assert.match(by.bad.problem, /agents\/bad\.yaml/);
    assert.equal(by.coder.role.id, 'builder', 'other agents are unaffected by a broken sibling');
    // a spec whose `name:` differs from its file name keeps the file it came from
    assert.equal(by['alias-agent'].file, 'agents/alias.yaml');
    assert.equal(by['alias-agent'].identity.role, '别名');
    // every listed agent has a relative agents/<file>.yaml
    for (const a of r.json.agents) assert.match(a.file, /^agents\/[a-z-]+\.yaml$/);
  } finally { await close(server); }
});

test('#94 a read-only project (看 ✓ 跑 ✗ 改 ✗) still answers /memory and /roles 200, and the page carries the three sections', async () => {
  const prod = project();
  const other = project();
  writeMemories({ rootDir: prod, doc, stage: 'write', runId: 'r1', iteration: 1, writes: [{ layer: 'L2', title: 'prod decision', content: 'this is the deployed project memory' }] });
  fs.writeFileSync(path.join(prod, 'projects.json'), JSON.stringify({ projects: [{ name: '正式', root: '.', run: false, write: false }, { name: '测试', root: other, run: true, write: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false });
  const port = await listen(server);
  try {
    const mem = await get(port, '/memory?project=' + encodeURIComponent('正式'));
    assert.equal(mem.status, 200);
    assert.equal(mem.json.project.length, 1);
    assert.equal(mem.json.project[0].body, 'this is the deployed project memory');
    const roles = await get(port, '/roles?project=' + encodeURIComponent('正式'));
    assert.equal(roles.status, 200);
    assert.ok(roles.json.agents.some((a) => a.name === 'coder' && a.role?.id === 'builder'));
    // the 测试 project is a different root: its own (empty) memory, not 正式's
    const testMem = await get(port, '/memory?project=' + encodeURIComponent('测试'));
    assert.equal(testMem.status, 200);
    assert.deepEqual(testMem.json.project, []);
    assert.ok(testMem.json.fallback);
    // and a write is still refused in 正式
    const refused = await new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/save-flow?project=' + encodeURIComponent('正式'), method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) })); });
      r.on('error', reject); r.end('{}');
    });
    assert.equal(refused.status, 403);
    // the page: the 记忆 tab and its three sections, plus the empty-state words
    const html = await get(port, '/ui/');
    assert.equal(html.status, 200);
    for (const s of ['id="tab-memory"', 'id="pane-memory"', '记忆', '项目记忆', '各 agent 的工作笔记（按 agent）', 'agent 职责']) assert.ok(html.text.includes(s), `page has ${s}`);
    const js = await get(port, '/ui/canvas.js');
    for (const s of ['这个项目还没有任何项目记忆', '还没有工作笔记', 'GET /memory', 'GET /roles', "withProject('/memory')", "withProject('/roles')"]) assert.ok(js.text.includes(s), `canvas.js has ${s}`);
  } finally { await close(server); }
});

test('#94 rolesView reads the repository agents: each one has a role', () => {
  const list = rolesView(REPO);
  assert.ok(list.length >= 5);
  for (const a of list) {
    assert.equal(a.problem, undefined, `${a.name}: ${a.problem}`);
    assert.ok(a.role && a.role.id && Array.isArray(a.role.criteria), `${a.name} has a role`);
  }
  const coder = list.find((a) => a.name === 'coder');
  assert.equal(coder.responsibility, 'builder');
  assert.equal(coder.identity.role, '实现');
  assert.ok(coder.role.may_not.includes('network'));
});
