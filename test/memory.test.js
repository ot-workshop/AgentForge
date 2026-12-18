// Project memory (#流水线:#35): memory_writes land as Markdown under .forge/memory
// (L1 for the stage, L2 for its group else the project), never world-readable,
// never in the event stream; recall is a scan with the documented score.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { writeMemories, loadNotes, recall, readableBy, placementFor, memoryDir } from '../src/memory.js';

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem-'));
const write = (rel, body) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), body); };
write('blocks/build/v1.yaml', 'id: build\nversion: 1\nagent: coder@1\ninputs: {}\noutputs: {}\nchecks: []\n');
write('agents/coder.yaml', 'name: coder\nversion: 1\ngroup: crew-a\n');
const doc = { nodes: [{ id: 'build', uses: 'block:build@1' }, { id: 'design', uses: 'block:never@1' }] };

test('#35 placement: L1 is the stage, L2 is the stage group when the spec has one, else the project', () => {
  assert.deepEqual(placementFor({ layer: 'L1', rootDir: repo, doc, stage: 'build' }), { layer: 'L1', scope: 'agent', owner: 'build' });
  assert.deepEqual(placementFor({ layer: 'L2', rootDir: repo, doc, stage: 'build' }), { layer: 'L2', scope: 'group', owner: 'crew-a' });
  assert.deepEqual(placementFor({ layer: 'L2', rootDir: repo, doc, stage: 'design' }), { layer: 'L2', scope: 'project', owner: 'project' });
});

test('#35 a write lands as one 0600 Markdown file, masked, and the same content rewrites the same file', () => {
  const clean = (s) => String(s).replace(/sk-[A-Za-z0-9]{8,}/g, '[masked]');
  const w1 = writeMemories({ rootDir: repo, doc, stage: 'build', runId: 'r1', iteration: 1, clean, writes: [
    { layer: 'L2', content: 'the API key is sk-abcdefgh1234', reason: 'remember it', },
    { layer: 'L1', content: 'working note one' },
  ] });
  assert.equal(w1.length, 2);
  assert.deepEqual(w1.map((x) => [x.layer, x.scope]), [['L2', 'group'], ['L1', 'agent']]);
  const dir = memoryDir(repo);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 2);
  for (const f of files) {
    const st = fs.statSync(path.join(dir, f));
    assert.equal(st.mode & 0o777, 0o600, f);
    assert.equal(st.mode & 0o077, 0, `${f} is not readable by group or others`);
  }
  assert.equal(dir.endsWith(path.join('.forge', 'memory')), true);
  const text = fs.readFileSync(path.join(dir, files.find((f) => f.startsWith('l2-'))), 'utf8');
  assert.ok(!text.includes('sk-abcdefgh1234'), 'a key shape never becomes a note');
  assert.match(text, /\[masked\]/);
  assert.match(text, /layer: L2/);
  assert.match(text, /scope: group/);
  // the same decision again is the same file, not a second copy
  const again = writeMemories({ rootDir: repo, doc, stage: 'build', runId: 'r2', iteration: 3, clean, writes: [{ layer: 'L2', content: 'the API key is sk-abcdefgh1234', reason: 'remember it' }] });
  assert.equal(again[0].updated, true);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('#35 bad writes are skipped, the per-stage cap holds, and an empty list writes nothing', () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem2-'));
  assert.deepEqual(writeMemories({ rootDir: fresh, doc, stage: 'build', runId: 'r', iteration: 1, writes: [] }), []);
  const many = Array.from({ length: 9 }, (_, i) => ({ layer: 'L1', content: `note ${i}` }));
  const out = writeMemories({ rootDir: fresh, doc, stage: 'build', runId: 'r', iteration: 2, writes: [{ layer: 'L3', content: 'nope' }, { layer: 'L1', content: '   ' }, ...many] });
  assert.equal(out.length, 5, 'at most five notes per stage');
});

test('#35 recall: the stage sees its own L1, its group L2 and project L2 — never another stage\'s L1 or another group', () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem3-'));
  // the shared fixture is frozen by the earlier file-count test, so a real copy of
  // the block + spec is what makes this project know `build` belongs to `crew-a`.
  for (const rel of ['blocks/build/v1.yaml', 'agents/coder.yaml']) {
    fs.mkdirSync(path.dirname(path.join(r, rel)), { recursive: true });
    fs.copyFileSync(path.join(repo, rel), path.join(r, rel));
  }
  writeMemories({ rootDir: r, doc, stage: 'build', runId: 'a', iteration: 1, writes: [
    { layer: 'L1', content: 'build private note about caching' },
    { layer: 'L2', content: 'the project decided to cache the tokens' },
  ] });
  // `design` has no block in this project, so its L2 lands at project scope.
  writeMemories({ rootDir: r, doc, stage: 'design', runId: 'a', iteration: 1, writes: [
    { layer: 'L1', content: 'design private note about caching' },
    { layer: 'L2', content: 'the project decided to cache the tokens' },
  ] });
  const notes = loadNotes(r);
  const forBuild = notes.filter((n) => readableBy(n, 'build', 'crew-a'));
  const forDesign = notes.filter((n) => readableBy(n, 'design', null));
  assert.equal(forBuild.length, 3, 'its own L1, the group L2, the project L2');
  // both L2 texts are the same decision, now two files by scope (project + crew-a)
  assert.equal(forDesign.length, 2, 'design gets the project L2 and its own L1, but not build\'s L1 or group L2');
  assert.ok(!forDesign.some((n) => n.meta.owner === 'build' && n.meta.scope === 'agent'));
  const hit = recall({ rootDir: r, stage: 'build', query: 'caching tokens' });
  assert.ok(hit.length > 0);
  assert.ok(hit.every((h) => h.body && typeof h.score === 'number'));
});

test('#35 recall is deterministic for the same inputs and honours k', () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem4-'));
  const writes = Array.from({ length: 8 }, (_, i) => ({ layer: 'L2', content: `note ${i} about topic ${i}` }));
  writeMemories({ rootDir: r, doc, stage: 'build', runId: 'z', iteration: 1, writes });
  const a = recall({ rootDir: r, stage: 'build', query: 'topic 3', k: 3, now: 1000 });
  const b = recall({ rootDir: r, stage: 'build', query: 'topic 3', k: 3, now: 1000 });
  assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id));
  assert.equal(a.length, 3);
  // a deleted note simply is not recalled (nothing is an index)
  fs.rmSync(path.join(memoryDir(r), `${a[0].id}.md`));
  const c = recall({ rootDir: r, stage: 'build', query: 'topic 3', k: 3, now: 1000 });
  assert.ok(!c.some((x) => x.id === a[0].id));
});

// ---- end to end through `forge run` --------------------------------------
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;

test('#35 a run: the stage reads what it may read, writes its notes, and the event carries ids only', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem-run-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'prompts', 'connectors']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  // #123: these agents run the fake runner (FORGE_FAKE) — the specs must say runner: fake
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }
  // a project-level note the first stage should read
  writeMemories({ rootDir: root, doc: null, stage: 'seed', runId: 'seed', iteration: 1, writes: [{ layer: 'L2', content: 'the deploy window is Tuesday morning' }] });
  fs.writeFileSync(path.join(root, 'fixtures', 'fake-runner.js'), [
    "import fs from 'node:fs';",
    "const stage = process.argv[2];",
    "const ctx = { v: 1, status: 'ok', artifacts: [], summary: stage, evidence: [{ check: 'x', cmd: 'noop', exit: 0 }], memory_writes: [{ layer: 'L2', content: 'build decided to use the cached tokens', reason: 'cost' }] };",
    "process.stdout.write(JSON.stringify(ctx) + String.fromCharCode(10));",
  ].join('\n'));
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'm1', '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'm1', 'events.jsonl')).events;
  const first = evs.find((e) => e.type === 'stage.end');
  assert.ok(first.payload.memory.read.length >= 1, 'the seeded project note was recalled');
  assert.ok(first.payload.memory.written.length >= 1, 'the Submit wrote a note');
  assert.ok(!JSON.stringify(evs).includes('Tuesday'), 'note text never reaches the event stream');
  const notes = loadNotes(root);
  assert.ok(notes.some((n) => n.body.includes('Tuesday')), 'but it is on disk');
  assert.ok(notes.some((n) => n.body.includes('cached tokens')), 'and so is the decision the node wrote');
  const dir = memoryDir(root);
  for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o077, 0, f);
});
