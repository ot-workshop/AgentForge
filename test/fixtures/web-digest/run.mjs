// #37 的测试都用这里起 run：假 agent（analyze 走 `--runtime`、digest 走
// `--agent-bin`）+ 本机假站点，不接模型、不出网。每个测试一个自己的项目副本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';

export const REPO = path.resolve(new URL('../../..', import.meta.url).pathname);
export const FAKE_ANALYZE = path.join(REPO, 'test', 'fixtures', 'web-digest', 'fake-agent.sh');
export const FAKE_DIGEST = path.join(REPO, 'test', 'fixtures', 'web-digest', 'digest-agent.sh');
export const FLOW = 'examples/web-digest/flows/web-digest.yaml';

export function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-web-digest-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(REPO, 'examples', 'web-digest'), path.join(root, 'examples', 'web-digest'), { recursive: true });
  return root;
}

// The two agent nodes' products. A plan marked `ok:` is a complete one.
export const feedPlan = (url, opts = {}) => ({
  outputs: { plan: { kind: 'ok:feed', allowed_host: '127.0.0.1', feed_url: url, fields: ['title', 'url'], ...(opts.planExtra ?? {}) } },
  ...(opts.memory ? { memory_writes: [opts.memory] } : {}),
});
export const listPlan = (url) => ({ outputs: { plan: { kind: 'ok:list_page', allowed_host: '127.0.0.1', list_url: url, item_selector: 'li.news', fields: ['title', 'url', 'heat'] } } });
// #50: the digest's shape is fixed ({title, items: [{title, url}]}); the fake items
// carry real links, as a model's would.
export const digest = (items = [{ title: 'alpha', url: 'https://example.com/alpha' }, { title: 'beta', url: 'https://example.com/beta' }, { title: 'gamma', url: 'https://example.com/gamma' }]) => ({ outputs: { digest: { title: '今日摘要', items } } });

function argv(root, opts) {
  const agents = opts.agents ?? ['analyze', 'digest'];
  const a = [path.join(root, 'bin', 'forge.js'), 'run', '--run', opts.runId, '--flow', FLOW];
  if (agents.includes('analyze')) a.push('--runtime', 'analyze', '--runtime-bin', FAKE_ANALYZE);
  // The digest node names its own executor; this picks which binary it is.
  if (agents.includes('digest')) a.push('--agent-bin', `digest=${FAKE_DIGEST}`);
  a.push('--max-runtime-calls', '4');
  for (const [k, v] of Object.entries(opts.params ?? {})) a.push('--param', `${k}=${v}`);
  return a;
}
const env = (root, opts) => ({ ...process.env, FORGE_ROOT: root, FAKE_PRODUCTS: JSON.stringify(opts.products ?? {}), ...(opts.env ?? {}) });

export function run(root, opts) {
  return spawnSync(process.execPath, argv(root, opts), { cwd: root, env: env(root, opts), encoding: 'utf8', timeout: 60000 });
}
// A run that talks to a local site while the test's server is listening must not
// block this event loop (spawnSync would): same env, async spawn.
export function runAsync(root, opts) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv(root, opts), { cwd: root, env: env(root, opts), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

export function eventsOf(root, runId) {
  const file = path.join(root, '.forge', 'runs', runId, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
export const starts = (evs) => evs.filter((e) => e.type === 'stage.start').map((e) => `${e.stage}@${e.iteration}`);
export const endOf = (evs, stage) => evs.find((e) => e.type === 'stage.end' && e.stage === stage) ?? null;

export async function site(routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const hit = routes[req.url];
    if (!hit) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(hit[0], { 'content-type': hit[2] ?? 'text/html; charset=utf-8' });
    res.end(hit[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { port, hits, url: (p) => `http://127.0.0.1:${port}${p}`, close: () => new Promise((r) => server.close(r)) };
}

export const rss = (titles) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${titles.map((t, i) => `<item><title>${t}</title><link>http://127.0.0.1/${i}</link></item>`).join('')}</channel></rss>`;
export const listHtml = (rows) => `<!doctype html><ul>${rows.map(([t, h]) => `<li class="news"><h3>${t}</h3><a href="/n/${encodeURIComponent(t)}">open</a><span class="heat">${h}</span></li>`).join('')}</ul>`;
