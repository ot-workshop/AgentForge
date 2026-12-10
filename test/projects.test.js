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
  assert.equal(projects[0].writable, true);
  assert.equal(pickProject(projects, null).project, projects[0]);
  assert.equal(pickProject(projects, '').project, projects[0]);
});

test('#82 a table names the projects, resolves each root, and a broken table is an error, never a fallback', () => {
  const { prod, testDir } = dirs();
  const write = (doc) => fs.writeFileSync(path.join(prod, PROJECTS_FILE), typeof doc === 'string' ? doc : JSON.stringify(doc));
  write({ projects: [{ name: '正式', root: '.', writable: false }, { name: '测试', root: testDir, writable: true }] });
  const ok = readProjects(prod);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.projects.map((p) => [p.name, p.root, p.writable]), [['正式', fs.realpathSync(prod), false], ['测试', fs.realpathSync(testDir), true]]);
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
    assert.deepEqual(list.body.projects.map((p) => [p.name, p.writable]), [['正式', false], ['测试', true]]);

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

test('#82 a read-only project refuses a run (403, "run it in the test project"); a writable one reaches the run path', async () => {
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
    assert.equal(refused.body.errors[0].code, 'E_PROJECT_READ_ONLY');
    assert.match(refused.body.errors[0].fix.action, /测试项目/);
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
  assert.equal((canvas.match(/fetch\('\/projects'\)/g) ?? []).length, 1, 'the project list itself is not scoped');
  assert.match(canvas, /list\.length < 2/, 'the switcher stays hidden with one project');
});
