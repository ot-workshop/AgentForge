// 每日新闻样例（#流水线:#34）：抓取 → 去重 → 判断 → 摘要 → 发布页，全部普通节点。
// 不调模型、不碰外网：feed 由本机 127.0.0.1 的假 HTTP 服务喂（script 节点是异步
// 子进程，所以测试里不能 spawnSync —— 那会把假服务的事件循环一起卡住）。
//
// 跑法就是 README 的跑法：**在仓库根、对仓库里的文件原样跑**，不拷贝、不改路径。
// 每次用一个临时的 run id 和一个临时的输出目录（`--param out_dir=…`），
// 所以仓库里除了 `.forge/runs/<run id>/` 之外不会被写脏；测试结束把 run 目录删掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readEvents, verifyChain } from '../../../src/eventlog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FORGE = path.join(ROOT, 'bin', 'forge.js');
const FLOW = 'examples/daily-news/flows/daily.yaml';
const site = `site-${process.pid}`;

function forgeRun(runId, source, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FORGE, 'run', '--run', runId, '--flow', FLOW, '--param', `source=${source}`, ...extra], { cwd: ROOT, env: { ...process.env, FORGE_ROOT: ROOT }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const runDir = (id) => path.join(ROOT, '.forge', 'runs', id);
const eventsOf = (id) => readEvents(path.join(runDir(id), 'events.jsonl')).events;
const stages = (evs) => evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`);
function cleanup(...ids) {
  for (const id of ids) fs.rmSync(runDir(id), { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, site), { recursive: true, force: true });
}

// 第一天只有 1 条、第二天 3 条：feed 由本机 127.0.0.1 的假 HTTP 服务提供。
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
const id = (name) => `dn34-${process.pid}-${name}`;

test('#34 (README run, no copy) day one has 1 story, day two has 3: the judge loops back once, then publish writes a page with 3', async () => {
  const run = id('day');
  const outDir = `${site}/day`;
  let asked = 0;
  const feed = await serve(() => (asked++ === 0 ? rss(['only one']) : rss(['alpha', 'beta', 'gamma'])));
  try {
    const r = await forgeRun(run, feed.url('day.xml'), ['--param', `out_dir=${outDir}`]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const evs = eventsOf(run);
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
    // publish wrote the page where the flow says (out_dir under the project root),
    // and the run's own event chain verifies.
    const page = fs.readFileSync(path.join(ROOT, outDir, 'index.html'), 'utf8');
    assert.match(page, /<title>每日新闻 · \d{4}-\d{2}-\d{2}<\/title>/);
    assert.match(page, /<h1>每日新闻<\/h1>/);
    for (const t of ['alpha', 'beta', 'gamma']) assert.match(page, new RegExp(`<li><a href="[^"]+">${t}</a></li>`));
    assert.equal(page.match(/<li>/g).length, 3);
    assert.equal(verifyChain(path.join(runDir(run), 'events.jsonl')).ok, true);
  } finally {
    await feed.close();
    cleanup(run);
  }
});

test('#34 (README run) a feed that never reaches 3 stops at max_iterations and publishes nothing', async () => {
  const run = id('stuck');
  const outDir = `${site}/stuck`;
  const feed = await serve({ 'stuck.xml': rss(['still one']) });
  try {
    const r = await forgeRun(run, feed.url('stuck.xml'), ['--param', `out_dir=${outDir}`]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const evs = eventsOf(run);
    assert.deepEqual(stages(evs), ['fetch@1', 'dedup@1', 'enough@1', 'fetch@2', 'dedup@2', 'enough@2'], 'two passes of the loop, no third fetch');
    const end = evs.at(-1);
    assert.equal(end.type, 'run.end');
    assert.equal(end.payload.status, 'failed');
    // The run stops at the bound with a plain failed end; the failed judge's own
    // stage.end is where the reason lives.
    const lastEnough = evs.filter((e) => e.type === 'stage.end' && e.stage === 'enough').at(-1);
    assert.equal(lastEnough.payload.error.code, 'E_JUDGE_FALSE');
    assert.equal(evs.filter((e) => e.type === 'flow.goto').length, 1, 'one loop-back only (max_iterations: 1)');
    assert.ok(!evs.some((e) => e.stage === 'digest' || e.stage === 'publish'), 'neither digest nor publish started');
    assert.equal(fs.existsSync(path.join(ROOT, outDir)), false, 'no page was published');
  } finally {
    await feed.close();
    cleanup(run);
  }
});

test('#34 (README run) a feed the server refuses (HTTP 404) fails fetch and the run stops before anything else', async () => {
  const run = id('down');
  const outDir = `${site}/down`;
  const feed = await serve({});
  try {
    const r = await forgeRun(run, feed.url('missing.xml'), ['--param', `out_dir=${outDir}`]);
    assert.equal(r.code, 1);
    const evs = eventsOf(run);
    const fetchEnd = evs.find((e) => e.type === 'stage.end' && e.stage === 'fetch');
    assert.equal(fetchEnd.payload.status, 'failed');
    assert.equal(fetchEnd.payload.error.code, 'E_SCRIPT_FAILED');
    assert.match(fetchEnd.payload.error.fix.detail, /HTTP 404/);
    // fetch fails with no edge for failure: the run stops there, nothing downstream runs.
    assert.deepEqual(stages(evs), ['fetch@1']);
    assert.equal(evs.at(-1).type, 'run.end');
    assert.equal(fs.existsSync(path.join(ROOT, outDir)), false);
  } finally {
    await feed.close();
    cleanup(run);
  }
});

test('#34 dedup keeps the first of a duplicate title or link, case and trailing slash ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-'));
  const input = [
    { title: 'Release notes', link: 'http://127.0.0.1:1/r1' },
    { title: ' release NOTES ', link: 'http://127.0.0.1:1/other' },
    { title: 'Second', link: 'http://127.0.0.1:1/r1/' },
    { title: 'Third', link: 'http://127.0.0.1:1/r3' },
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'examples', 'daily-news', 'scripts', 'dedup.mjs')], { cwd: dir, env: { ...process.env, FORGE_SCRIPT_INPUTS: JSON.stringify({ items: input }) }, stdio: ['ignore', 'pipe', 'pipe'] });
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
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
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
  walk(path.join(ROOT, 'examples', 'daily-news'));
  const hosts = new Set();
  for (const f of files) {
    if (!/\.(mjs|js|yaml|md)$/.test(f)) continue;
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bhttps?:\/\/([A-Za-z0-9.-]+)/g)) hosts.add(m[1]);
  }
  // 127.0.0.1 may appear inside the scripts' comments and in the test's fake server.
  for (const h of hosts) assert.equal(h, '127.0.0.1', `unexpected host in the example: ${h}`);
});
