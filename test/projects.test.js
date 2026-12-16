// #82 (shangxinha): a serve may know more than one project — the deployed one
// (read-only) and a working copy (editable). The table is explicit: projects.json in
// the server's root; without it there is exactly one project (this root, writable) and
// nothing about today's behaviour changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { readProjects, pickProject, PROJECTS_FILE } from '../src/projects.js';
import { createServer } from '../src/serve.js';

function dirs() {
  const prod = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-82-prod-'));
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-82-test-'));
  return { prod, testDir };
}
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
// a server this test keeps open must not keep the test process alive (node:test)
const close = (server) => { server.closeAllConnections?.(); return new Promise((r) => server.close(() => r())); };
const req = (port, method, p, body) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: body ? { 'content-type': 'application/json' } : {} }, (res) => {
    let s = '';
    res.on('data', (c) => (s += c));
    res.on('end', () => { let json = null; try { json = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, body: json, text: s }); });
  });
  r.on('error', reject);
  if (body) r.write(JSON.stringify(body));
  r.end();
});

test('#82 no projects.json: one project, this root, writable — today\'s behaviour', () => {
  const { prod } = dirs();
  const { projects, error } = readProjects(prod);
  assert.equal(error, undefined);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].root, fs.realpathSync(prod));
  // #93: the single switch became two — run and write (an old table's `writable` means both)
  assert.equal(projects[0].run, true);
  assert.equal(projects[0].write, true);
  assert.equal(pickProject(projects, null).project, projects[0]);
  assert.equal(pickProject(projects, '').project, projects[0]);
});

test('#82 a table names the projects, resolves each root, and a broken table is an error, never a fallback', () => {
  const { prod, testDir } = dirs();
  const write = (doc) => fs.writeFileSync(path.join(prod, PROJECTS_FILE), typeof doc === 'string' ? doc : JSON.stringify(doc));
  write({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] });
  const ok = readProjects(prod);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.projects.map((p) => [p.name, p.root, p.run, p.write]), [['正式', fs.realpathSync(prod), false, false], ['测试', fs.realpathSync(testDir), true, true]]);
  assert.equal(pickProject(ok.projects, '测试').project.root, fs.realpathSync(testDir));
  const unknown = pickProject(ok.projects, 'nope');
  assert.equal(unknown.error.code, 'E_UNKNOWN_PROJECT');
  assert.deepEqual(unknown.error.fix.available, ['正式', '测试']);

  for (const [doc, why] of [
    ['{nope', 'not JSON'],
    [{}, 'no projects array'],
    [{ projects: [] }, 'empty'],
    [{ projects: [{ name: 'a', root: '.' }] }, 'writable missing (a read-only flag must be explicit)'],
    [{ projects: [{ name: 'a', root: '.', writable: 'yes' }] }, 'writable not a boolean'],
    [{ projects: [{ name: 'a', root: '.', writable: false }, { name: 'a', root: '.', writable: true }] }, 'duplicate name'],
    [{ projects: [{ name: 'a', root: '/does/not/exist', writable: true }] }, 'root not a directory'],
    [{ projects: [{ name: 'bad name!', root: '.', writable: true }] }, 'bad name'],
  ]) {
    write(doc);
    const r = readProjects(prod);
    assert.equal(r.error?.code, 'E_PROJECTS_FILE', why);
    assert.equal(r.projects.length, 0, `${why}: no fallback project`);
  }
});

test('#82 /projects lists the table; a read-only project refuses a flow save (403); a writable one does not', async () => {
  const { prod, testDir } = dirs();
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false });
  const port = await listen(server);
  try {
    const list = await req(port, 'GET', '/projects');
    assert.equal(list.status, 200);
    // #93: three switches in words — 看 is always on
    assert.deepEqual(list.body.projects.map((p) => [p.name, p.run, p.write]), [['正式', false, false], ['测试', true, true]]);

    const yaml = 'id: t\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n';
    const refused = await req(port, 'POST', '/save-flow?project=' + encodeURIComponent('正式'), { flow: 'flows/t.yaml', yaml });
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.body.errors[0].code, 'E_PROJECT_READ_ONLY');
    assert.equal(fs.existsSync(path.join(prod, 'flows', 't.yaml')), false, 'nothing was written');

    const saved = await req(port, 'POST', '/save-flow?project=' + encodeURIComponent('测试'), { flow: 'flows/t.yaml', yaml });
    assert.notEqual(saved.status, 403, saved.text);
    assert.equal(saved.body?.errors?.[0]?.code === 'E_PROJECT_READ_ONLY', false);

    const unknown = await req(port, 'GET', '/healthz?project=nope');
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.errors[0].code, 'E_UNKNOWN_PROJECT');
  } finally {
    await close(server);
  }
});

test('#82 a broken table answers 500 with E_PROJECTS_FILE, not a server that silently edits the deployed root', async () => {
  const { prod } = dirs();
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), '{');
  const server = createServer({ rootDir: prod, scheduler: false });
  const port = await listen(server);
  try {
    const health = await req(port, 'GET', '/healthz');
    assert.equal(health.status, 500);
    assert.equal(health.body.errors[0].code, 'E_PROJECTS_FILE');
  } finally {
    await close(server);
  }
});

// #82 (员工一号's 口径 4): two projects do not see each other's runs or flows — each
// request reads the root its project names, nothing else.
function projectTree(root, label) {
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  fs.mkdirSync(path.join(root, 'blocks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'flows', `${label}.yaml`), `id: ${label}\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n`);
  const run = path.join(root, '.forge', 'runs', `${label}-run`);
  fs.mkdirSync(run, { recursive: true });
  const ev = (seq, e) => JSON.stringify({ v: 1, seq, ts: new Date().toISOString(), run_id: `${label}-run`, actor: { kind: 'orchestrator', name: 't' }, ...e });
  fs.writeFileSync(path.join(run, 'events.jsonl'), [
    ev(1, { stage: null, type: 'run.start', payload: { flow: `flows/${label}.yaml` } }),
    ev(2, { stage: null, type: 'run.end', payload: { status: 'ok' } }),
  ].join('\n') + '\n');
}

test('#82 the two projects see their own runs and flows only, and the records page names its project', async () => {
  const { prod, testDir } = dirs();
  projectTree(prod, 'main');
  projectTree(testDir, 'zz-78-draw');
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false });
  const port = await listen(server);
  try {
    const q = (name) => '?project=' + encodeURIComponent(name);
    const prodRuns = await req(port, 'GET', '/records/runs' + q('正式'));
    const testRuns = await req(port, 'GET', '/records/runs' + q('测试'));
    assert.deepEqual(prodRuns.body.runs.map((r) => r.run_id), ['main-run']);
    assert.deepEqual(testRuns.body.runs.map((r) => r.run_id), ['zz-78-draw-run']);
    assert.equal(testRuns.body.runs[0].flow, 'zz-78-draw');
    // #97: the version is the server's deployment in every project — not 'unknown'
    // just because the 测试 project's root is a scratch dir without a sha name
    assert.equal(testRuns.body.version, prodRuns.body.version);
    // no parameter: the first project (the deployed one)
    const first = await req(port, 'GET', '/records/runs');
    assert.deepEqual(first.body.runs.map((r) => r.run_id), ['main-run']);
    // the other project's run is not found by id
    const cross = await req(port, 'GET', '/records/run/zz-78-draw-run' + q('正式'));
    assert.equal(cross.status, 404);
    // the canvas sees the project's own flow list, and only that
    const blocksTest = await req(port, 'GET', '/blocks' + q('测试'));
    const blocksProd = await req(port, 'GET', '/blocks' + q('正式'));
    assert.equal(blocksTest.status, 200);
    assert.equal(blocksProd.status, 200);
    // #82 (员工一号's review): the canvas's reads name the project too — /blocks and
    // /samples are read from the project this request asked for, not the server's root
    const samplesTest = await req(port, 'GET', '/samples' + q('测试'));
    const samplesProd = await req(port, 'GET', '/samples' + q('正式'));
    const flowsOf = (r, key) => (r.body?.[key] ?? []).map((x) => x.file ?? x.name ?? x);
    assert.ok(flowsOf(samplesTest, 'samples').some((f) => String(f).includes('zz-78-draw')), samplesTest.text.slice(0, 300));
    assert.ok(!flowsOf(samplesProd, 'samples').some((f) => String(f).includes('zz-78-draw')), samplesProd.text.slice(0, 300));
  } finally {
    await close(server);
  }
});

// #93: a project with 跑 ✗ refuses a run (the message names 跑 and where to change it);
// a project with 跑 ✓ is not stopped by that rule
test('#82 a project that may not run refuses a run (403, naming 跑); one that may reaches the run path', async () => {
  const { prod, testDir } = dirs();
  projectTree(prod, 'main');
  projectTree(testDir, 'zz-78-draw');
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false, allowRun: true });
  const port = await listen(server);
  try {
    const q = (name) => '?project=' + encodeURIComponent(name);
    const refused = await req(port, 'POST', '/run' + q('正式'), { flowPath: 'flows/main.yaml', params: {} });
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.body.errors[0].code, 'E_PROJECT_RUN_DISABLED');
    assert.match(refused.body.errors[0].fix.action, /跑 ✗/);
    assert.match(refused.body.errors[0].fix.action, /项目权限/);
    assert.equal(fs.existsSync(path.join(prod, '.forge', 'runs', 'main-run')), true);
    const before = fs.readdirSync(path.join(prod, '.forge', 'runs'));
    assert.deepEqual(before, ['main-run'], 'the refused run wrote nothing into the read-only project');
    // the writable project is not stopped by the read-only rule (it may still fail for
    // its own reasons — that is not a 403 for being read-only)
    const other = await req(port, 'POST', '/run' + q('测试'), { flowPath: 'flows/zz-78-draw.yaml', params: {} });
    assert.notEqual(other.status, 403, other.text);
  } finally {
    await close(server);
  }
});

// #97 (shangxinha: 「管家新建的 test-animal-bike.yaml 报错 that flow file does not exist」):
// POST /run ran against the server's own root, not the project named with ?project= —
// a flow saved into 测试 (a writable project) was looked up in the deployment root and
// not found. The run must resolve flowPath inside the active project.
test('#97 /run resolves flowPath inside the project the request names', async () => {
  const { prod, testDir } = dirs();
  projectTree(prod, 'main');
  projectTree(testDir, 'zz-78-draw');
  fs.writeFileSync(path.join(testDir, 'flows', 'only-in-test.yaml'), fs.readFileSync(path.join(testDir, 'flows', 'zz-78-draw.yaml')));
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false, allowRun: true });
  const port = await listen(server);
  try {
    const q = (name) => '?project=' + encodeURIComponent(name);
    const ok = await req(port, 'POST', '/run' + q('测试'), { flowPath: 'flows/only-in-test.yaml', params: {} });
    // the file is found now: a validation error or a started run, never "does not exist"
    assert.ok(!/does not exist/.test(JSON.stringify(ok.body)), ok.text);
    assert.ok(ok.body.run_id || ok.status === 400, ok.text);
    // and the flow is still not found in a project that does not hold it
    const miss = await req(port, 'POST', '/run' + q('正式'), { flowPath: 'flows/only-in-test.yaml', params: {} });
    // 正式 is 跑 ✗ here, so it is refused before the file is looked at — not a 404/400 "exists" surprise
    assert.ok(miss.status === 403 || miss.status === 400, miss.text);
    assert.ok(miss.status !== 200);
  } finally { await close(server); }
});

// #98 (shangxinha: 「改成 full_permissions 后启动流水线却没有 records 记录」): the canvas's
// own run list reads /snapshot?project= — it was the server root's runs, so a run just
// started in 测试 never showed up in the canvas's run bar / run list.
test('#98 /snapshot, /healthz and /events follow the project the request names', async () => {
  const { prod, testDir } = dirs();
  projectTree(prod, 'main');
  projectTree(testDir, 'zz-78-draw');
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false, allowRun: true });
  const port = await listen(server);
  try {
    const q = (name) => '?project=' + encodeURIComponent(name);
    const snapTest = await req(port, 'GET', '/snapshot' + q('测试'));
    assert.deepEqual(snapTest.body.runs.map((r) => r.run_id), ['zz-78-draw-run']);
    const snapProd = await req(port, 'GET', '/snapshot' + q('正式'));
    assert.deepEqual(snapProd.body.runs.map((r) => r.run_id), ['main-run']);
    const hzTest = await req(port, 'GET', '/healthz' + q('测试'));
    assert.ok(hzTest.body.runs.includes('zz-78-draw-run'));
    assert.ok(!hzTest.body.runs.includes('main-run'));
  } finally { await close(server); }
});

// #101 (shangxinha: 「运行 20261215045937-bc59 找不到这次运行（E_UNKNOWN_RUN）」): the canvas
// built /records#<id> without the project it was looking at, so a run started in 测试
// opened the first project's records and said it did not exist. Every records link
// the canvas makes names the current project; the records page's own links keep it too.
test('#101 the canvas and the records page link to runs with the project they are looking at', () => {
  const canvas = fs.readFileSync(new URL('../ui/canvas.js', import.meta.url), 'utf8');
  assert.match(canvas, /const recordsUrl = \(runId = null, hash = false\) => \{/);
  assert.match(canvas, /'\/records' \+ \(projectName \? '\?project=' \+ encodeURIComponent\(projectName\) : ''\)/);
  assert.doesNotMatch(canvas, /link\('\/records#'/, 'no bare /records# link without the project');
  assert.match(canvas, /link\(recordsUrl\(j\.run_id, true\)/);
  const records = fs.readFileSync(new URL('../ui/records.js', import.meta.url), 'utf8');
  assert.match(records, /const recordsHref = \(hash = ''\) => '\/records' \+ \(project \? '\?project='/);
  assert.doesNotMatch(records, /href="\/records#/, 'the run links in the records table carry the project');
  assert.match(fs.readFileSync(new URL('../ui/records.html', import.meta.url), 'utf8'), /id="back-to-list"/);
});

test('#82 the records page offers a project switcher and a 项目 column only when there is more than one; links carry the project', async () => {
  const { prod, testDir } = dirs();
  projectTree(prod, 'main');
  projectTree(testDir, 'zz-78-draw');
  const html = fs.readFileSync(new URL('../ui/records.html', import.meta.url), 'utf8');
  assert.match(html, /id="project-pick"/);
  assert.match(html, /id="col-project" hidden/);
  const live = fs.readFileSync(new URL('../ui/records-live.js', import.meta.url), 'utf8');
  assert.match(live, /export function projectQuery/);
  const js = fs.readFileSync(new URL('../ui/records.js', import.meta.url), 'utf8');
  assert.match(js, /body\.projects\.length > 1/, 'the switcher stays hidden with one project');

  // one project (no table): the list says nothing about projects
  const one = createServer({ rootDir: prod, scheduler: false });
  const p1 = await listen(one);
  try {
    const r = await req(p1, 'GET', '/records/runs');
    assert.equal(r.body.projects.length, 1);
    assert.equal(r.body.project.name, 'default');
  } finally { await close(one); }
  // two projects: the list names the one asked for, and its links can be followed
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] }));
  const two = createServer({ rootDir: prod, scheduler: false });
  const p2 = await listen(two);
  try {
    const r = await req(p2, 'GET', '/records/runs?project=' + encodeURIComponent('测试'));
    assert.deepEqual(r.body.projects.map((p) => p.name), ['正式', '测试']);
    assert.equal(r.body.project.name, '测试');
    assert.deepEqual(r.body.runs.map((x) => x.run_id), ['zz-78-draw-run']);
    const art = await req(p2, 'GET', '/records/run/zz-78-draw-run?project=' + encodeURIComponent('测试'));
    assert.equal(art.status, 200);
    assert.equal(art.body.project.name, '测试');
  } finally { await close(two); }
});

test('#82 the canvas names the project on its requests and offers the switcher only with a table', () => {
  const canvas = fs.readFileSync(new URL('../ui/canvas.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="project-pick"/);
  assert.match(canvas, /const withProject = /);
  // every project-scoped request goes through withProject; the one that lists the
  // projects themselves does not
  for (const path of ['/blocks', '/save-flow', '/samples', '/validate', '/run']) {
    assert.match(canvas, new RegExp(`withProject\\('${path.replace('/', '\\/')}`), path);
  }
  // a plain '/path' or a template '`/path…`' — either way, the project goes with it
  for (const path of ['/homer/chat', '/homer/ask', '/homer/pipeline', '/runtime-info', '/node-provider', '/agent-info']) {
    assert.match(canvas, new RegExp(`withProject\\(['\`]${path.replace(/\//g, '\\/')}`), path);
  }
  // #93: the list (and its edit) are the whole server's, not one project's
  assert.equal((canvas.match(/fetch\('\/projects'\)/g) ?? []).length, 2, 'the list and its PUT are not scoped');
  assert.match(canvas, /fetch\('\/projects', \{ method: 'PUT'/, 'the permissions panel saves through PUT /projects');
  assert.match(canvas, /list\.length < 2/, 'the switcher stays hidden with one project');
});

// #93 (shangxinha: 「我根本看不到权限差异的配置」): two switches per project — 跑 and 改 —
// read from the table (the old `writable` still means both), shown in the canvas, and
// changed there only on a server that says so (`PROJECTS_EDIT=1`).
test('#93 the table: run/write are read separately; an old `writable` still means both', () => {
  const { prod, testDir } = dirs();
  const write = (doc) => fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify(doc));
  write({ projects: [{ name: '正式', root: '.', run: true, write: false }, { name: '测试', root: testDir, run: true, write: true }] });
  let r = readProjects(prod);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.projects.map((p) => [p.name, p.run, p.write]), [['正式', true, false], ['测试', true, true]]);
  write({ projects: [{ name: '正式', root: '.', writable: false }] });
  r = readProjects(prod);
  assert.deepEqual(r.projects.map((p) => [p.name, p.run, p.write]), [['正式', false, false]]);
  write({ projects: [{ name: '正式', root: '.', run: true }] });
  assert.equal(readProjects(prod).error?.code, 'E_PROJECTS_FILE', 'a half-switched table is refused');
});

test('#93 跑 ✓ 改 ✗: /run is allowed, /save-flow is 403; the refusals name the switch', async () => {
  const { prod, testDir } = dirs();
  projectTree(prod, 'main');
  fs.writeFileSync(path.join(prod, 'flows', 'save.yaml'), 'id: s\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n');
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify({ projects: [{ name: '正式', root: '.', run: true, write: false }, { name: '测试', root: testDir, run: true, write: true }] }));
  const server = createServer({ rootDir: prod, scheduler: false, allowRun: true });
  const port = await listen(server);
  try {
    const q = (n) => '?project=' + encodeURIComponent(n);
    const yaml = 'id: t\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n';
    const save = await req(port, 'POST', '/save-flow' + q('正式'), { flow: yaml, path: 'flows/new.yaml' });
    assert.equal(save.status, 403, save.text);
    assert.equal(save.body.errors[0].code, 'E_PROJECT_READ_ONLY');
    assert.match(save.body.errors[0].fix.action, /改 ✗/);
    assert.deepEqual(save.body.errors[0].fix.switches, { view: true, run: true, write: false });
    const run = await req(port, 'POST', '/run' + q('正式'), { flowPath: 'flows/main.yaml', params: {} });
    assert.notEqual(run.status, 403, `跑 ✓: ${run.text}`);
  } finally { await close(server); }
});

test('#93 PUT /projects: changes run/write only, writes the table back, and is refused without PROJECTS_EDIT=1', async () => {
  const { prod, testDir } = dirs();
  const table = { projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] };
  fs.writeFileSync(path.join(prod, PROJECTS_FILE), JSON.stringify(table));
  // without the switch: 403, nothing written
  const locked = createServer({ rootDir: prod, scheduler: false, env: {} });
  let port = await listen(locked);
  try {
    const r = await req(port, 'PUT', '/projects', { projects: [{ name: '正式', run: true, write: false }] });
    assert.equal(r.status, 403);
    assert.equal(r.body.errors[0].code, 'E_PROJECTS_READ_ONLY');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(prod, PROJECTS_FILE), 'utf8')), table, 'the file is untouched');
    const list = await req(port, 'GET', '/projects');
    assert.equal(list.body.editable, false);
  } finally { await close(locked); }
  // with it: the switches change, the name/root/unknown fields do not
  const server = createServer({ rootDir: prod, scheduler: false, env: { PROJECTS_EDIT: '1' } });
  port = await listen(server);
  try {
    const list = await req(port, 'GET', '/projects');
    assert.equal(list.body.editable, true);
    assert.deepEqual(list.body.projects.map((p) => [p.name, p.run, p.write, p.switches]), [['正式', false, false, '看 ✓ 跑 ✗ 改 ✗'], ['测试', true, true, '看 ✓ 跑 ✓ 改 ✓']]);
    for (const bad of [
      [{ name: '正式', run: true, write: false, root: '/tmp' }],
      [{ name: '正式', run: true }],
      [{ name: '正式', run: 'yes', write: false }],
      [{ name: '别的', run: true, write: false }],
    ]) {
      const r = await req(port, 'PUT', '/projects', { projects: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal((await req(port, 'PUT', '/projects', { projects: [{ name: '正式', run: true, write: false }] })).status, 400, 'every project must be listed');
    const ok = await req(port, 'PUT', '/projects', { projects: [{ name: '正式', run: true, write: false }, { name: '测试', run: true, write: true }] });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.body.projects.map((p) => [p.name, p.run, p.write]), [['正式', true, false], ['测试', true, true]]);
    const onDisk = JSON.parse(fs.readFileSync(path.join(prod, PROJECTS_FILE), 'utf8'));
    assert.deepEqual(onDisk.projects.map((p) => [p.name, p.run, p.write]), [['正式', true, false], ['测试', true, true]]);
    // live at once: the new switch decides the next request
    const save = await req(port, 'POST', '/save-flow' + encodeURIComponent('?project=正式'), { flow: 'id: t\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n', path: 'flows/x.yaml' });
    assert.equal(save.status, 403, 'write is still off');
  } finally { await close(server); }
});

test('#93 the canvas shows the switches and has a 项目权限 panel that saves through PUT /projects', () => {
  const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="project-perms-box"/);
  const js = fs.readFileSync(new URL('../ui/canvas.js', import.meta.url), 'utf8');
  assert.match(js, /看 ✓ 跑 \$\{p\.run \? '✓' : '✗'\} 改 \$\{p\.write \? '✓' : '✗'\}/, 'each project says its switches');
  assert.match(js, /async function renderProjectPerms\(\)/);
  assert.match(js, /fetch\('\/projects', \{ method: 'PUT'/);
  const rec = fs.readFileSync(new URL('../ui/records.js', import.meta.url), 'utf8');
  assert.match(rec, /跑 \$\{body\.project\.run \? '✓' : '✗'\}/, 'the records page says them too');
});
