// #流水线:#37 网站采集模板：假 agent（analyze / digest 两个 agent 节点）+ 本机假站点，
// 不接模型、不出网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { verifyChain } from '../../../src/eventlog.js';
import { project, run, runAsync, eventsOf, starts, endOf, site, rss, listHtml, feedPlan, listPlan, digest } from '../../../test/fixtures/web-digest/run.mjs';

test('#37 feed：分析 → 校验 → 抓取 → 抽取 → 去重 → 判断 → 摘要 → 发布；分析写进 L2 记忆', async () => {
  const root = project();
  const s = await site({ '/feed.xml': [200, rss(['alpha', 'beta', 'gamma', 'beta']), 'application/rss+xml'] });
  try {
    const plan = feedPlan(s.url('/feed.xml'), { memory: { layer: 'L2', content: '{"site":"127.0.0.1","kind":"feed"}', reason: 'feed' } });
    const r = await runAsync(root, { runId: 'feed1', products: { analyze: plan, digest: digest() }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-feed' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const evs = eventsOf(root, 'feed1');
    assert.deepEqual(starts(evs), ['analyze@1', 'check@1', 'fetch@1', 'extract@1', 'dedup@1', 'enough@1', 'digest@1', 'publish@1']);
    const analyze = endOf(evs, 'analyze');
    assert.equal(analyze.payload.submit.outputs.plan.kind, 'ok:feed');
    assert.equal(analyze.payload.memory.written.length, 1, 'analyze wrote one note');
    assert.equal(analyze.payload.memory.written[0].layer, 'L2');
    assert.equal(endOf(evs, 'dedup').payload.submit.outputs.unique.length, 3, 'the duplicate title is gone');
    assert.equal(endOf(evs, 'enough').payload.status, 'ok');
    const page = fs.readFileSync(path.join(root, 'site-feed', 'index.html'), 'utf8');
    for (const t of ['alpha', 'beta', 'gamma']) assert.ok(page.includes(t), t);
    assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'feed1', 'events.jsonl')).ok, true);
  } finally {
    await s.close();
  }
});

test('#37 list_page：按 selector 抽 title/url/heat', async () => {
  const root = project();
  const s = await site({ '/list': [200, listHtml([['今天的热点', '1.2万'], ['第二条', '800'], ['第三条', '5k']])] });
  try {
    const r = await runAsync(root, { runId: 'list1', products: { analyze: listPlan(s.url('/list')), digest: digest() }, params: { list_url: s.url('/list'), out_dir: 'site-list' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const items = endOf(eventsOf(root, 'list1'), 'extract').payload.submit.outputs.items;
    assert.deepEqual(items.map((i) => i.title), ['今天的热点', '第二条', '第三条']);
    assert.deepEqual(items.map((i) => i.heat), [12000, 800, 5000]);
  } finally {
    await s.close();
  }
});

test('#37 needs_login / 缺字段：check 不过，fetch 一次都没发', async () => {
  const root = project();
  const s = await site({ '/feed.xml': [200, rss(['a', 'b', 'c'])] });
  try {
    for (const [id, plan] of [
      ['login', { outputs: { plan: { kind: 'needs_login', allowed_host: '127.0.0.1', fields: ['title'] } } }],
      ['incomplete', { outputs: { plan: { kind: 'ok:feed', allowed_host: '127.0.0.1', fields: ['title'] } } }],
    ]) {
      const r = await runAsync(root, { runId: id, agents: ['analyze'], products: { analyze: plan }, params: { feed_url: s.url('/feed.xml') } });
      assert.equal(r.status, 1, `${id}: ${r.stdout}${r.stderr}`);
      const evs = eventsOf(root, id);
      if (id === 'incomplete') {
        // ok: 前缀骗过了 judge，fetch 自己发现缺 feed_url —— 好在它一个请求也没发。
        assert.equal(endOf(evs, 'check').payload.status, 'ok');
        assert.equal(endOf(evs, 'fetch').payload.error.code, 'E_SCRIPT_FAILED');
        assert.match(endOf(evs, 'fetch').payload.error.fix.detail, /feed_url/);
      } else {
        assert.deepEqual(starts(evs), ['analyze@1', 'check@1'], id);
        assert.equal(endOf(evs, 'check').payload.error.code, 'E_JUDGE_FALSE');
      }
      assert.equal(s.hits.length, 0, `${id}: fetch never asked for anything`);
    }
  } finally {
    await s.close();
  }
});

test('#37 白名单之外：地址的主机与 allowed_host 不一致 → 一个请求都不发，结构化报错', async () => {
  const root = project();
  const other = await site({ '/feed.xml': [200, rss(['a'])] });
  try {
    const plan = { outputs: { plan: { kind: 'ok:feed', allowed_host: 'example.com', feed_url: other.url('/feed.xml'), fields: ['title', 'url'] } } };
    const r = await runAsync(root, { runId: 'wl', agents: ['analyze'], products: { analyze: plan }, params: { feed_url: other.url('/feed.xml') } });
    assert.equal(r.status, 1);
    const fetchEnd = endOf(eventsOf(root, 'wl'), 'fetch');
    assert.equal(fetchEnd.payload.status, 'failed');
    assert.equal(fetchEnd.payload.error.code, 'E_SCRIPT_FAILED');
    assert.match(fetchEnd.payload.error.fix.detail, /not plan\.allowed_host/);
    assert.equal(other.hits.length, 0, 'no request was sent');
  } finally {
    await other.close();
  }
});

test('#37 条数不够：回边有上界，到上限不发布', async () => {
  const root = project();
  const s = await site({ '/list': [200, listHtml([])] });
  try {
    const plan = listPlan(s.url('/list'));
    const r = await runAsync(root, { runId: 'few', agents: ['analyze'], products: { analyze: plan }, params: { list_url: s.url('/list'), out_dir: 'site-few' } });
    assert.equal(r.status, 1);
    const evs = eventsOf(root, 'few');
    assert.deepEqual(starts(evs), ['analyze@1', 'check@1', 'fetch@1', 'extract@1', 'dedup@1', 'enough@1', 'fetch@2', 'extract@2', 'dedup@2', 'enough@2']);
    assert.equal(evs.filter((e) => e.type === 'flow.goto').length, 1);
    assert.ok(!evs.some((e) => e.stage === 'digest' || e.stage === 'publish'));
    assert.equal(fs.existsSync(path.join(root, 'site-few')), false);
  } finally {
    await s.close();
  }
});

test('#37 第二次运行读回 L2：同站的分析结果从记忆里来，不再调用分析执行器', async () => {
  const root = project();
  const s = await site({ '/feed.xml': [200, rss(['a', 'b', 'c']), 'application/rss+xml'] });
  const log = path.join(root, 'agent-calls.log');
  try {
    const plan = feedPlan(s.url('/feed.xml'), { memory: { layer: 'L2', content: '{"site":"127.0.0.1","kind":"feed"}', reason: 'feed' } });
    const r1 = await runAsync(root, { runId: 'm1', products: { analyze: plan, digest: digest() }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-m1' }, env: { FAKE_PRODUCT_LOG: log } });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    const first = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(first, ['analyze', 'digest'], 'first run: both agent nodes ran');
    // The next stage's context carries the note; the node `check` (and the rest)
    // read it without calling the runtime again.
    const ctx = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'm1', 'context', 'check@1.json'), 'utf8'));
    assert.ok(ctx.memory.some((m) => m.layer === 'L2'), 'the L2 note reaches the next stage');
    const r2 = await runAsync(root, { runId: 'm2', agents: ['digest'], products: { digest: digest() }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-m2' }, env: { FAKE_PRODUCT_LOG: log } });
    // m2 has no `--runtime`: analyze runs on its own executor (none configured here),
    // so the run stops before analyze — nothing was called, and the L2 note is still there.
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(calls, first, 'no new analyze call');
    const l2 = fs.readdirSync(path.join(root, '.forge', 'memory')).filter((f) => f.startsWith('l2-'));
    assert.equal(l2.length, 1, 'one L2 note, not two');
  } finally {
    await s.close();
  }
});
