// #27: stable ids + `supersedes`, same-scope conflicts kept and marked, and the
// rebuildable `.index.json` cache — the files are the truth, the cache is not.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { writeMemories, loadNotes, loadNotesUncached, recall, memoryDir, markSuperseded } from '../src/memory.js';

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem27-'));
const write = (r, w) => writeMemories({ rootDir: r, doc: null, stage: 'build', runId: 'r', iteration: 1, writes: [w] });
const view = (notes) => notes.map((n) => ({ id: n.id, scope: n.meta.scope, owner: n.meta.owner, supersedes: n.meta.supersedes ?? [], conflicts: n.conflicts ?? [] }));
const onDisk = (r) => fs.readdirSync(memoryDir(r)).filter((f) => f.endsWith('.md')).sort();

test('#27 the id is the subject, not the text: rewritten notes update one file and record what they supersede', () => {
  const r = fresh();
  const [a] = write(r, { layer: 'L2', title: 'deploy window', content: 'deploy on Tuesday' });
  const [b] = write(r, { layer: 'L2', title: 'deploy window', content: 'deploy on Wednesday' });
  assert.equal(b.id, a.id, 'the title is the id');
  write(r, { layer: 'L2', title: 'deploy window', content: 'deploy on Wednesday' });
  assert.deepEqual(onDisk(r), [`${a.id}.md`], 'same subject, one file, whatever the text');
  const notes = loadNotesUncached(r);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].meta.contentHash, loadNotes(r)[0].meta.contentHash);
  assert.equal(notes[0].body, 'deploy on Wednesday');
  assert.equal(notes[0].meta.use, 0, "`use` survives the rewrite");
  const sup = notes[0].meta.supersedes;
  assert.equal(sup.length, 1, 'only the one text that was replaced');
  assert.match(sup[0], new RegExp(`^${a.id}@[0-9a-f]{8}$`));
  assert.notEqual(sup[0].slice(-8), notes[0].meta.contentHash);
});

test('#27 an explicit title is the id: a changed text keeps one file and records the version it replaced', () => {
  const r = fresh();
  const [a] = write(r, { layer: 'L2', title: 'deploy window', content: 'deploy on Tuesday' });
  const [b] = write(r, { layer: 'L2', title: 'deploy window', content: 'deploy on Wednesday' });
  assert.equal(b.id, a.id, 'same title, same file');
  assert.equal(b.updated, true);
  assert.equal(onDisk(r).length, 1);
  const [n] = loadNotesUncached(r);
  assert.equal(n.body, 'deploy on Wednesday');
  assert.equal(n.meta.supersedes.length, 1);
  assert.match(n.meta.supersedes[0], new RegExp(`^${a.id}@[0-9a-f]{8}$`));
  assert.notEqual(n.meta.supersedes[0].slice(-8), n.meta.contentHash);
  // the person's original case: one stage, one question, a revised answer
  const p = fresh();
  const [x] = write(p, { layer: 'L2', content: 'we deploy on Tuesday' });
  const [y] = write(p, { layer: 'L2', content: 'we deploy on Wednesday' });
  assert.notEqual(x.id, y.id);
  assert.equal(onDisk(p).length, 1, 'the revised answer replaces the old one');
  assert.equal(loadNotesUncached(p)[0].meta.supersedes[0], `${x.id}@${x.contentHash}`);
  assert.equal(loadNotesUncached(p)[0].body, 'we deploy on Wednesday');
  // an older answer written again is re-superseded by the newest note in the chain
  const [z] = write(p, { layer: 'L2', content: 'we deploy on Tuesday' });
  assert.equal(onDisk(p).length, 1);
  const [last] = loadNotesUncached(p);
  assert.equal(last.body, 'we deploy on Tuesday');
  assert.equal(last.meta.supersedes.length, 2, 'the replaced Wednesday version is recorded');
});

test('#27 a different conclusion under the same subject is a second file: both stay, each names the other', () => {
  const r = fresh();
  const [a] = write(r, { layer: 'L2', title: 'cache policy', content: 'cache for five minutes' }).slice(0, 1);
  // The files are the truth: a second file of the same subject written by someone
  // else (an editor, a merge, another runtime) is kept and both are marked, never
  // folded one into the other.
  const ledger = path.join(memoryDir(r), 'l2-project-project-cache-policy-11111111.md');
  const copy = fs.readFileSync(path.join(memoryDir(r), `${a.id}.md`), 'utf8').replace('cache for five minutes', 'never cache').replace('contentHash: ', 'contentHash: 0');
  fs.writeFileSync(ledger, copy, { mode: 0o600 });
  assert.equal(onDisk(r).length, 2);
  const notes = loadNotes(r);
  const by = Object.fromEntries(notes.map((n) => [n.id, n]));
  assert.deepEqual(by[a.id].conflicts, ['l2-project-project-cache-policy-11111111']);
  assert.deepEqual(by['l2-project-project-cache-policy-11111111'].conflicts, [a.id]);
  assert.deepEqual(view(loadNotesUncached(r)), view(notes), 'the cache agrees with the files');
  // a different scope is not a conflict
  writeMemories({ rootDir: r, doc: null, stage: 'design', runId: 'r', iteration: 1, writes: [{ layer: 'L2', title: 'other decision', content: 'unrelated' }] });
  const p = loadNotes(r).find((n) => n.meta.scope === 'project' && n.id === a.id);
  assert.deepEqual(p.conflicts, ['l2-project-project-cache-policy-11111111'], 'same-scope neighbours only');
  const other = loadNotes(r).find((n) => n.meta.scope === 'project' && !n.id.includes('cache-policy'));
  assert.equal(other.conflicts, undefined, 'an unrelated project note is not dragged in');
  // two files with the same text under one subject are not a conflict either
  const q = fresh();
  write(q, { layer: 'L2', title: 't', content: 'same' });
  const f = path.join(memoryDir(q), 'l2-project-project-duplicate-00000000.md');
  fs.writeFileSync(f, fs.readFileSync(path.join(memoryDir(q), onDisk(q)[0]), 'utf8'), { mode: 0o600 });
  const notes2 = loadNotes(q);
  assert.equal(notes2.length, 2);
  assert.deepEqual(notes2.map((n) => n.conflicts ?? []), [[], []], 'same text, no conflict');
});

test('#27 the index cache gives the same answers, survives a query twice, and a deleted one is rebuilt', () => {
  const r = fresh();
  for (let i = 0; i < 12; i += 1) write(r, { layer: 'L2', title: `note ${i}`, content: `topic ${i} about caching` });
  const index = path.join(memoryDir(r), '.index.json');
  assert.equal(onDisk(r).length, 12);
  assert.equal(loadNotes(r).length, 12);
  assert.ok(fs.existsSync(index), 'the first load builds the cache');
  assert.equal(fs.statSync(index).mode & 0o077, 0, 'the cache is 0600 like the notes');
  const first = recall({ rootDir: r, stage: 'build', query: 'topic 3 caching', k: 5, now: 1000 });
  const second = recall({ rootDir: r, stage: 'build', query: 'topic 3 caching', k: 5, now: 1000 });
  assert.deepEqual(second, first, 'the same query twice is the same result');
  fs.unlinkSync(index);
  const rebuilt = recall({ rootDir: r, stage: 'build', query: 'topic 3 caching', k: 5, now: 1000 });
  assert.deepEqual(rebuilt, first, 'deleting the cache changes nothing');
  assert.ok(fs.existsSync(index), 'and it is rebuilt');
  fs.writeFileSync(index, '{not json');
  assert.deepEqual(view(loadNotes(r)), view(loadNotesUncached(r)), 'a broken cache is ignored');
  fs.writeFileSync(index, JSON.stringify({ v: 99, notes: {} }));
  assert.deepEqual(view(loadNotes(r)), view(loadNotesUncached(r)), 'a cache of another version is ignored');
  // a note that changed since the cache was built is re-read; a deleted one is dropped
  const changed = onDisk(r)[0];
  fs.appendFileSync(path.join(memoryDir(r), changed), '\nan updated line about caching\n');
  const notes = loadNotes(r);
  assert.equal(notes.find((n) => `${n.id}.md` === changed).body.split('\n').pop(), 'an updated line about caching');
  fs.unlinkSync(path.join(memoryDir(r), changed));
  assert.deepEqual(view(loadNotes(r)), view(loadNotesUncached(r)));
});

test('#27 a thousand notes: recall stays under 200 ms, cached or not', () => {
  const r = fresh();
  for (let i = 0; i < 1000; i += 1) write(r, { layer: i % 3 ? 'L2' : 'L1', title: `note ${i}`, content: `measurement ${i} about widgets and sprockets` });
  loadNotes(r); // build the cache
  const t0 = process.hrtime.bigint();
  const hits = recall({ rootDir: r, stage: 'build', query: 'widgets 500', k: 5, now: Date.now() });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(hits.length, 5);
  assert.ok(ms < 200, `recall of 1000 notes took ${ms.toFixed(1)} ms`);
  const t1 = process.hrtime.bigint();
  const raw = loadNotesUncached(r);
  const rawMs = Number(process.hrtime.bigint() - t1) / 1e6;
  assert.ok(rawMs < 200, `a full re-read of 1000 notes took ${rawMs.toFixed(1)} ms`);
  assert.equal(raw.length, 1000);
  assert.deepEqual(view(loadNotes(r)), view(raw));
});

test('#41 a write that names the note it came from records it, and that note records who replaced it and who read it back', () => {
  const r = fresh();
  const [a] = write(r, { layer: 'L2', content: '{"kind":"ok:feed","allowed_host":"news.example"}' });
  // a revised answer to the same question, as a later run writes it
  const [b] = write(r, { layer: 'L2', content: '{"kind":"ok:feed","allowed_host":"news.example","feed_url":"https://news.example/f2.xml"}' });
  markSuperseded({ rootDir: r, id: a.id, by: b.id, provenance: { run: 'r2', stage: 'analyze', iteration: 1, at: '2026-12-02T00:00:00Z' } });
  const old = loadNotesUncached(r).find((n) => n.id === a.id);
  assert.equal(old.meta.superseded_by, b.id);
  assert.equal(old.meta.provenance.run, 'r2');
  assert.equal(old.body, '{"kind":"ok:feed","allowed_host":"news.example"}', 'the note text is untouched');
  // a later write that names the note it came from records it as a superseded version
  const [c] = write(r, { layer: 'L2', title: 'feeds', content: '{"kind":"ok:feed","allowed_host":"news.example","fields":["title"]}', supersedes_note: a.id });
  const named = loadNotesUncached(r).find((n) => n.id === c.id);
  assert.deepEqual(named.meta.supersedes, [a.id]);
  assert.equal(markSuperseded({ rootDir: r, id: 'nope', by: 'x' }), false);
});
