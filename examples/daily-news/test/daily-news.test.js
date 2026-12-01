// 每日新闻样例（#流水线:#34）：抓取 → 去重 → 判断 → 摘要 → 发布页，全部普通节点。
// 不调模型、不碰外网：feed 由本机 127.0.0.1 的假 HTTP 服务喂（script 节点是异步
// 子进程，所以测试里不能 spawnSync —— 那会把假服务的事件循环一起卡住）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname, '..');
const FORGE = path.join(REPO, 'bin', 'forge.js');
const EXAMPLE = path.join(REPO, 'examples', 'daily-news');
const FLOW = 'flows/daily.yaml';

// One project per test: the repo's forge + this example, and nothing else, so a
// run's `.forge/` and its `site/` never land in the checkout.
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-daily-news-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(EXAMPLE, 'flows'), path.join(root, 'flows'), { recursive: true });
  fs.cpSync(path.join(EXAMPLE, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  return root;
}

function forgeRun(root, runId, source, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FORGE, 'run', '--run', runId, '--flow', FLOW, '--param', `source=${source}`, ...extra], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const eventsOf = (root, id) => fs.readFileSync(path.join(root, '.forge', 'runs', id, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const stages = (evs) => evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`);

// 第一天只有 1 条、第二天 3 条：feed 是脚本的输入文件（决定它读到什么），
// 用本机 127.0.0.1 的假 HTTP 服务把文件喂给 run 的 --param source。
async function serve(files) {
  const server = http.createServer((req, res) => {
    const body = typeof files === 'function' ? files(req) : files[req.url.replace(/^\//, '')];
    if (!body) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { url: (name) => `http://127.0.0.1:${port}/${name}`, close: () => new Promise((r) => server.close(r)) };
}
const rss = (titles) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${titles.map((t, i) => `<item><title>${t}</title><link>http://127.0.0.1/${i}</link></item>`).join('')}</channel></rss>`;

test('#34 day one has 1 story, day two has 3: the judge loops back once, then publish writes a page with 3', async () => {
  const root = project();
  let asked = 0;
  const feed = await serve(() => (asked++ === 0 ? rss(['only one']) : rss(['alpha', 'beta', 'gamma'])));
  try {
    const r = await forgeRun(root, 'day', feed.url('day.xml'));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const evs = eventsOf(root, 'day');
    assert.deepEqual(stages(evs), ['fetch@1', 'dedup@1', 'enough@1', 'fetch@2', 'dedup@2', 'enough@2', 'digest@1', 'publish@1']);
    const enough1 = evs.find((e) => e.type === 'stage.end' && e.stage === 'enough' && e.iteration === 1);
    assert.equal(enough1.payload.status, 'failed');
    assert.equal(enough1.payload.error.code, 'E_JUDGE_FALSE');
    assert.match(enough1.payload.submit.summary, /count of dedup\.unique is 1/);
    const enough2 = evs.find((e) => e.type === 'stage.end' && e.stage === 'enough' && e.iteration === 2);
    assert.equal(enough2.payload.status, 'ok');
    const gotos = evs.filter((e) => e.type === 'flow.goto');
    assert.equal(gotos.length, 1);
    assert.equal(gotos[0].payload.to, 'fetch');
    // publish really wrote the page under the project, in its node dir's output
    const page = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
    assert.match(page, /<title>每日新闻 · \d{4}-\d{2}-\d{2}<\/title>/);
    assert.match(page, /<h1>每日新闻<\/h1>/);
    for (const t of ['alpha', 'beta', 'gamma']) assert.match(page, new RegExp(`<li><a href="[^"]+">${t}</a></li>`));
    assert.equal(page.match(/<li>/g).length, 3);
  } finally {
    await feed.close();
  }
});

test('#34 a feed that never reaches 3 stops at max_iterations and publishes nothing', async () => {
  const root = project();
  const feed = await serve({ 'stuck.xml': rss(['still one']) });
  try {
    const r = await forgeRun(root, 'stuck', feed.url('stuck.xml'));
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const evs = eventsOf(root, 'stuck');
    assert.deepEqual(stages(evs), ['fetch@1', 'dedup@1', 'enough@1', 'fetch@2', 'dedup@2', 'enough@2'], 'two passes of the loop, no third fetch');
    const end = evs.at(-1);
    assert.equal(end.type, 'run.end');
    assert.equal(end.payload.status, 'failed');
    // The run stops at the bound with a plain `failed` end; the failed judge's own
    // stage.end is where the reason lives.
    assert.equal(end.payload.status, 'failed');
    const lastEnough = evs.filter((e) => e.type === 'stage.end' && e.stage === 'enough').at(-1);
    assert.equal(lastEnough.payload.error.code, 'E_JUDGE_FALSE');
    assert.equal(evs.filter((e) => e.type === 'flow.goto').length, 1, 'one loop-back only (max_iterations: 1)');
    assert.ok(!evs.some((e) => e.stage === 'digest' || e.stage === 'publish'), 'neither digest nor publish started');
    assert.equal(fs.existsSync(path.join(root, 'site')), false, 'no page was published');
  } finally {
    await feed.close();
  }
});

test('#34 a feed the server refuses (HTTP 404) fails fetch and the run stops before anything else', async () => {
  const root = project();
  const feed = await serve({});
  try {
    const r = await forgeRun(root, 'down', feed.url('missing.xml'));
    assert.equal(r.code, 1);
    const evs = eventsOf(root, 'down');
    const fetchEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'fetch');
    assert.equal(fetchEnd.payload.status, 'failed');
    assert.equal(fetchEnd.payload.error.code, 'E_SCRIPT_FAILED');
    assert.match(fetchEnd.payload.error.fix.detail, /HTTP 404/);
    // fetch fails with no edge for failure: the run stops there, nothing downstream runs.
    assert.deepEqual(stages(evs), ['fetch@1']);
    assert.equal(evs.at(-1).type, 'run.end');
    assert.equal(fs.existsSync(path.join(root, 'site')), false);
  } finally {
    await feed.close();
  }
});

test('#34 dedup keeps the first of a duplicate title or link, case and trailing slash ignored', () => {
  const root = project();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-'));
  const input = [
    { title: 'Release notes', link: 'http://127.0.0.1:1/r1' },
    { title: ' release NOTES ', link: 'http://127.0.0.1:1/other' },
    { title: 'Second', link: 'http://127.0.0.1:1/r1/' },
    { title: 'Third', link: 'http://127.0.0.1:1/r3' },
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'dedup.mjs')], { cwd: dir, env: { ...process.env, FORGE_SCRIPT_INPUTS: JSON.stringify({ items: input }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, stderr);
        const unique = JSON.parse(fs.readFileSync(path.join(dir, 'unique.json'), 'utf8'));
        assert.deepEqual(unique.map((u) => u.title), ['Release notes', 'Third']);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
});

test('#34 the example names no host but the loopback address', () => {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(EXAMPLE);
  const hosts = new Set();
  for (const f of files) {
    if (!/\.(mjs|js|yaml|md)$/.test(f)) continue;
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bhttps?:\/\/([A-Za-z0-9.-]+)/g)) hosts.add(m[1]);
  }
  // 127.0.0.1 may appear inside the scripts' comments and in the test's fake server.
  for (const h of hosts) assert.equal(h, '127.0.0.1', `unexpected host in the example: ${h}`);
});
