// #41: a node's answer is read back from L2 memory instead of being produced again.
// The decision is about a SITE (exact host from the run's parameters, matched against
// the remembered plan's `allowed_host`), never about two goals reading the same; the
// tests here are pure except the last one, which runs the web-digest flow offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryHit, hitSubmit, targetHosts, planOfNote, planProblems, hostOf, planText, MAX_NOTE_TEXT } from '../src/memory-hit.js';

const note = (meta, body) => ({ id: meta.id ?? 'l2-project-project-feeds-0000000000', meta: { layer: 'L2', scope: 'project', owner: 'project', stage: 'analyze', run: 'r1', ...meta }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const plan = { kind: 'ok:feed', allowed_host: 'news.example', feed_url: 'https://news.example/feed.xml', fields: ['title', 'url'] };

test('#41 the site comes from the source URL parameter, and no parameter means no hit', () => {
  assert.deepEqual(targetHosts({ feed_url: 'https://news.example/feed.xml' }), ['news.example']);
  assert.deepEqual(targetHosts({ list_url: 'http://list.example/page' }), ['list.example']);
  // the source URL wins over any other URL a parameter mentions
  assert.deepEqual(targetHosts({ feed_url: 'https://news.example/feed.xml', note: 'see https://other.example/x' }), ['news.example']);
  assert.deepEqual(targetHosts({ goal: '每天看新闻' }), []);
  assert.deepEqual(targetHosts({}), []);
  assert.equal(hostOf('https://Deep.Example:8443/x'), 'deep.example');
});

test('#41 a hit is the newest L2 note whose plan names the exact host; anything else is a miss', () => {
  const notes = [
    note({ id: 'l2-project-project-feeds-0000000001', updated: '2026-12-01T00:00:00Z', generation: 2 }, plan),
    note({ id: 'l2-project-project-feeds-0000000002', updated: '2026-12-01T01:00:00Z', generation: 3 }, { ...plan, feed_url: 'https://news.example/feed2.xml' }),
    note({ id: 'l2-project-project-other-0000000003', updated: '2026-12-02T00:00:00Z' }, { ...plan, allowed_host: 'other.example' }),
    note({ id: 'l1-agent-analyze-private-00000004', updated: '2026-12-02T00:00:00Z', layer: 'L1', scope: 'agent', owner: 'analyze' }, plan),
    note({ id: 'l2-project-project-old-0000000005', updated: '2026-12-02T00:00:00Z', superseded_by: 'l2-project-project-feeds-0000000002' }, plan),
    note({ id: 'l2-project-project-broken-0000000006', updated: '2026-12-02T00:00:00Z' }, { kind: 'ok:feed', allowed_host: 'news.example' }),
    note({ id: 'l2-project-project-gone-0000000007', updated: '2026-12-02T00:00:00Z' }, { ...plan, kind: 'needs_login' }),
  ];
  const hit = memoryHit({ notes, params: { feed_url: 'https://news.example/feed.xml' } });
  assert.equal(hit.id, 'l2-project-project-feeds-0000000002', 'newest generation among the site\'s plans');
  assert.deepEqual(hit.plan, { ...plan, feed_url: 'https://news.example/feed2.xml' });
  assert.equal(hit.from_run, 'r1');
  assert.equal(hit.from_stage, 'analyze');
  assert.equal(memoryHit({ notes, params: { feed_url: 'https://elsewhere.example/feed.xml' } }), null);
  assert.equal(memoryHit({ notes, params: {} }), null);
  // a plan whose URL points at another host is not a plan for this site
  const wrongHost = [note({ id: 'l2-project-project-wrong-0000000008', updated: '2026-12-02T00:00:00Z' }, { ...plan, feed_url: 'https://other.example/feed.xml' })];
  assert.equal(memoryHit({ notes: wrongHost, params: { feed_url: 'https://news.example/feed.xml' } }), null);
  assert.ok(planProblems({ ...plan, feed_url: 'https://other.example/feed.xml' }).some((p) => /allowed_host/.test(p)));
});

test('#41 a hit becomes an ok Submit with clickable evidence and names memory, not an executor', () => {
  const notes = [note({ generation: 1 }, plan)];
  const hit = memoryHit({ notes, params: { feed_url: 'https://news.example/feed.xml' } });
  const submit = hitSubmit(hit, { goal: '看新闻', outDir: 'out' });
  assert.equal(submit.status, 'ok');
  assert.deepEqual(submit.outputs.plan, plan);
  assert.deepEqual(submit.runtime, { name: 'memory', id: hit.id });
  const ev = submit.evidence.find((e) => e.check === 'memory-hit');
  assert.equal(ev.cmd, `memory:${hit.id}`);
  assert.equal(ev.exit, 0);
  assert.match(ev.log, /from_run=r1 stage=analyze/);
  assert.deepEqual(submit.artifacts, [{ path: 'plan.md' }]);
  // the note it replaces is named and the snapshot keeps the full plan
  assert.equal(submit.memory_writes[0].supersedes_note, hit.id);
  assert.equal(submit.memory_writes[0].title, 'collect plan news.example', 'one fixed subject per site, not the old reason text');
  assert.deepEqual(submit.memory_writes[0].plan_snapshot, { plan, params: { goal: '看新闻', out_dir: 'out' } });
  assert.equal(submit.memory_writes[0].layer, 'L2');
});

test('#41 plans are found in a note\'s own text and in a snapshot; a plan bigger than a note keeps its size limit', () => {
  assert.deepEqual(planOfNote(note({}, plan)), plan);
  assert.deepEqual(planOfNote(note({}, { plan, params: { goal: 'g' } })), plan);
  assert.equal(planOfNote(note({}, 'just prose, not a plan')), null);
  assert.equal(planOfNote(note({}, '{not json')), null);
  const s = '[]';
  assert.match(planText({ t: s }), /^\{/);
  const big = { kind: 'ok:feed', allowed_host: 'big.example', feed_url: 'https://big.example/feed.xml', fields: ['title'], pad: 'x'.repeat(MAX_NOTE_TEXT + 100) };
  assert.ok(planText(big).length <= MAX_NOTE_TEXT);
});
