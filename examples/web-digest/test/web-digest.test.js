// #流水线:#37 网站采集模板：假 agent（analyze / digest 两个 agent 节点）+ 本机假站点，
// 不接模型、不出网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { verifyChain } from '../../../src/eventlog.js';
import { project, run, runAsync, eventsOf, starts, endOf, site, rss, listHtml, feedPlan, listPlan, digest } from '../../../test/fixtures/web-digest/run.mjs';
import { planNote } from '../../../test/fixtures/web-digest/plan-note.mjs';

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

// #53 (#80 review finding 1): the list_page shapes that once made extract return
// nothing or the wrong links — a quoted class with a space, a title cell not closed
// by its own end tag, the titleline title instead of the vote link, a relative href.
test('#53 list_page：真实页面形状（class 带空格、titleline 标题、相对链接补绝对，两类行混排）稳定抽出 4 条', async () => {
  const root = project();
  // the fixture lives in the repo; a run's project copy does not carry test/
  const page = fs.readFileSync(new URL('../../../test/fixtures/web-digest/real-page.html', import.meta.url), 'utf8');
  const s = await site({ '/list': [200, page] });
  try {
    const plan = { outputs: { plan: { kind: 'list_page', allowed_host: '127.0.0.1', list_url: s.url('/list'), item_selector: 'tr.athing', fields: ['title', 'url'] } } };
    const r = await runAsync(root, { runId: 'real', products: { analyze: plan, digest: digest() }, params: { list_url: s.url('/list'), out_dir: 'site-real' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const items = endOf(eventsOf(root, 'real'), 'extract').payload.submit.outputs.items;
    assert.deepEqual(items.map((i) => i.title), ['First story', 'Second story', 'Third story, relative link', 'Fourth story']);
    // the fixture's shapes: https links kept, the relative href made absolute
    // against the page (never the vote link)
    assert.deepEqual(items.map((i) => i.url), ['https://example.com/first', 'https://example.com/second', s.url('/item/third'), 'https://example.com/fourth']);
    assert.ok(items.every((i) => /^https?:\/\//.test(i.url)), 'every link is absolute');
  } finally {
    await s.close();
  }
});

// #53: the explicitly closed form parses too (the reader must not depend on the
// implicit-close recovery), and its links are the same kind of absolute URLs.
test('#53 list_page：每个标签都显式闭合的页面同样抽出，链接为绝对地址', async () => {
  const root = project();
  const page = fs.readFileSync(new URL('../../../test/fixtures/web-digest/explicit-close-page.html', import.meta.url), 'utf8');
  const s = await site({ '/list': [200, page] });
  try {
    const plan = { outputs: { plan: { kind: 'list_page', allowed_host: '127.0.0.1', list_url: s.url('/list'), item_selector: 'tr.athing', fields: ['title', 'url'] } } };
    const r = await runAsync(root, { runId: 'explicit', products: { analyze: plan, digest: digest() }, params: { list_url: s.url('/list'), out_dir: 'site-explicit' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const items = endOf(eventsOf(root, 'explicit'), 'extract').payload.submit.outputs.items;
    assert.deepEqual(items.map((i) => i.title), ['One', 'Two, relative']);
    assert.deepEqual(items.map((i) => i.url), ['https://example.com/one', s.url('/two')]);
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
      // #47: `check` 看结构（checkPlan），不看 `ok:` 前缀；两种方案都停在 check，
      // 由 check 自己报出缺哪个字段，fetch 根本不启动。
      assert.deepEqual(starts(evs), ['analyze@1', 'check@1'], id);
      assert.equal(endOf(evs, 'check').payload.error.code, 'E_SCRIPT_FAILED');
      assert.match(endOf(evs, 'check').payload.error.fix.detail, /kind: |feed_url|needs_login/, id);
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
    // #47: `check` 与 fetch 同一份规则，主机对不上在 check 就停下；fetch 一步都没起。
    const evs = eventsOf(root, 'wl');
    assert.deepEqual(starts(evs), ['analyze@1', 'check@1']);
    assert.equal(endOf(evs, 'check').payload.error.code, 'E_SCRIPT_FAILED');
    assert.match(endOf(evs, 'check').payload.error.fix.detail, /allowed_host/);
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

test('#41 第二次运行：同站点的方案从记忆里读回，分析执行器一次都不启动；换站才调用', async () => {
  const root = project();
  const s = await site({ '/feed.xml': [200, rss(['a', 'b', 'c']), 'application/rss+xml'] });
  const other = await site({ '/feed.xml': [200, rss(['x', 'y']), 'application/rss+xml'] });
  const log = path.join(root, 'agent-calls.log');
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  try {
    // the note a real analyze writes: the plan itself, for this site
    const plan = feedPlan(s.url('/feed.xml'), { memory: planNote(s) });
    const r1 = await runAsync(root, { runId: 'h1', products: { analyze: plan, digest: digest() }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-h1' }, env: { FAKE_PRODUCT_LOG: log } });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.deepEqual(calls(), ['analyze', 'digest'], 'first run: both agent nodes ran');
    const a1 = endOf(eventsOf(root, 'h1'), 'analyze');
    assert.equal(a1.payload.memory.hit, undefined, 'nothing to hit on the first run');

    // Second run, same site, different goal and output dir: the plan comes from
    // memory, the analyze executor is NOT started, and the plan is field-for-field
    // the one the first run produced; the rest of the flow runs normally.
    const r2 = await runAsync(root, { runId: 'h2', products: { analyze: plan, digest: digest() }, params: { goal: '再看一遍这个站的新闻标题', feed_url: s.url('/feed.xml'), out_dir: 'site-h2' }, env: { FAKE_PRODUCT_LOG: log } });
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.deepEqual(calls(), ['analyze', 'digest', 'digest'], 'second run: no new analyze call');
    const evs2 = eventsOf(root, 'h2');
    assert.deepEqual(starts(evs2), ['analyze@1', 'check@1', 'fetch@1', 'extract@1', 'dedup@1', 'enough@1', 'digest@1', 'publish@1']);
    const ctx = JSON.parse(fs.readFileSync(path.join(root, '.forge', 'runs', 'h2', 'context', 'analyze@1.json'), 'utf8'));
    assert.ok(ctx.memory.some((m) => (m.body || '').includes('allowed_host')), 'the analyze context carries the remembered plan');
    const a2 = endOf(evs2, 'analyze');
    assert.deepEqual(a2.payload.submit.outputs.plan, a1.payload.submit.outputs.plan, 'same plan, field for field');
    assert.equal(a2.payload.submit.runtime.name, 'memory', 'no executor is named');
    assert.equal(a2.payload.submit.runtime.id, a2.payload.memory.hit.id);
    const hitEvidence = a2.payload.submit.evidence.find((e) => e.check === 'memory-hit');
    assert.ok(hitEvidence, 'evidence names the memory hit');
    assert.match(hitEvidence.cmd, /^memory:/);
    assert.match(hitEvidence.log, /from_run=h1 stage=analyze/);
    assert.equal(a2.payload.status, 'ok');
    assert.equal(a2.payload.memory.hit.from_run, 'h1');
    assert.equal(a2.payload.memory.hit.from_stage, 'analyze');
    assert.equal(a2.payload.memory.hit.allowed_host, '127.0.0.1');
    assert.equal(fs.readdirSync(path.join(root, '.forge', 'memory')).filter((f) => f.startsWith('l2-')).length, 1, 'the remembered plan is one L2 note, not a pile');
    assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'h2', 'events.jsonl')).ok, true);

    // The site in the second server is `127.0.0.1` too, but its plan names a
    // different host (`example.com`): a hit is by exact host, so the analyze
    // executor runs once and the run stops before any fetch.
    const otherHost = { outputs: { plan: { kind: 'ok:feed', allowed_host: 'example.com', feed_url: other.url('/feed.xml'), fields: ['title', 'url'] } } };
    const r3 = await runAsync(root, { runId: 'h3', products: { analyze: otherHost, digest: digest() }, params: { feed_url: other.url('/feed.xml'), out_dir: 'site-h3' }, env: { FAKE_PRODUCT_LOG: log } });
    assert.notEqual(r3.status, 0);
    assert.deepEqual(calls(), ['analyze', 'digest', 'digest', 'analyze'], 'another site calls the executor');
    assert.equal(endOf(eventsOf(root, 'h3'), 'analyze').payload.memory.hit, undefined);
    assert.equal(other.hits.length, 0, 'and its fetch never ran');
  } finally {
    await s.close();
    await other.close();
  }
});

test('#41 一次真实重跑也不吞掉新方案的版本：读回的旧笔记记为被取代，旧的版本链不丢', async () => {
  const root = project();
  const s = await site({ '/feed.xml': [200, rss(['a']), 'application/rss+xml'] });
  try {
    const plan = feedPlan(s.url('/feed.xml'), { memory: planNote(s) });
    assert.equal((await runAsync(root, { runId: 'v1', products: { analyze: plan, digest: digest() }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-v1' } })).status, 0);
    assert.equal((await runAsync(root, { runId: 'v2', products: { analyze: plan, digest: digest() }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-v2' } })).status, 0);
    const hitId = endOf(eventsOf(root, 'v2'), 'analyze').payload.memory.hit.id;
    const note = fs.readFileSync(path.join(root, '.forge', 'memory', `${hitId}.md`), 'utf8');
    // the fixed subject per site: one chain, whatever port or reason the first run had
    assert.match(note, /superseded_by: "l2-project-project-collect-plan-127-0-0-1-[0-9a-f]{10}"/, 'the note read back names the note that replaced it');
    assert.match(note, /title: "collect plan 127\.0\.0\.1"/, 'the old note keeps its own title');
    assert.match(note, /provenance: /, 'and the run that read it');
    // v2's own stage.end carries the note ids only: memory text never reaches events
    // #35 does not change here: the Submit is on stage.end (the plan in `outputs`); the
    // note ids are the only memory that rides `payload.memory`.
    const memPayload = JSON.stringify(eventsOf(root, 'v2').map((e) => e.payload?.memory));
    assert.ok(!memPayload.includes('feed_url') && !memPayload.includes('allowed_host:'), 'the note text stays on disk; only ids and the hit ride `payload.memory`');
  } finally {
    await s.close();
  }
});

test('#50 发布把每条做成可点的原文链接；缺 url 的条目按名字拒、不生成网页', async () => {
  const root = project();
  const s = await site({ '/feed.xml': [200, rss(['alpha', 'beta', 'gamma']), 'application/rss+xml'] });
  try {
    const plan = feedPlan(s.url('/feed.xml'));
    const withLinks = digest([{ title: 'alpha', url: 'https://example.com/a?x=1&y=2' }, { title: 'beta', url: 'https://example.com/b' }, { title: 'gamma', url: 'https://example.com/c' }]);
    const r1 = await runAsync(root, { runId: 'links', products: { analyze: plan, digest: withLinks }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-links' } });
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    const page = fs.readFileSync(path.join(root, 'site-links', 'index.html'), 'utf8');
    assert.match(page, /<li><a href="https:\/\/example\.com\/a\?x=1&amp;y=2">alpha<\/a><\/li>/, 'the link is clickable and escaped');
    // a missing link is refused by the digest's own schema (#50), with its path
    const noLink = digest([{ title: 'alpha' }, { title: 'beta', url: 'https://example.com/b' }, { title: 'gamma', url: 'https://example.com/c' }]);
    const r2 = await runAsync(root, { runId: 'nolink', products: { analyze: plan, digest: noLink }, params: { feed_url: s.url('/feed.xml'), out_dir: 'site-nolink' } });
    assert.equal(r2.status, 1);
    const end = endOf(eventsOf(root, 'nolink'), 'digest');
    assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT');
    assert.deepEqual(end.payload.error.fix.problems.map((x) => x.path), ['outputs.digest.items[0].url']);
    assert.ok(!fs.existsSync(path.join(root, 'site-nolink')));
    // publish itself also refuses a digest that skipped the schema (a unit check)
    const node = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-publish-'));
    const p = spawnSync(process.execPath, [path.join(root, 'examples', 'web-digest', 'scripts', 'publish.mjs')], { cwd: node, env: { ...process.env, FORGE_ROOT: root, FORGE_SCRIPT_INPUTS: JSON.stringify({ out_dir: 'site-direct', digest: { title: 't', items: [{ title: 'a' }] } }) }, encoding: 'utf8' });
    assert.equal(p.status, 2);
    assert.match(p.stderr, /items\[0\]\.url/);
  } finally {
    await s.close();
  }
});
