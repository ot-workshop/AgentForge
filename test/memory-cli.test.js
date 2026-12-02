// #流水线:#27: `forge memory list|search|show` — read-only views over the notes
// #35 writes. list/search print a one-line summary each (never the whole note);
// show prints one note; nothing is written by any of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { writeMemories, memoryDir, loadNotes } from '../src/memory.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');
// #27: the read cache (`.forge/memory/.index.json`) may be rebuilt by a load; the
// truth is the notes, so "nothing is written" compares those.
const notesOnDisk = (root) => fs.readdirSync(memoryDir(root)).filter((f) => f.endsWith('.md')).sort()
  .map((f) => [f, fs.readFileSync(path.join(memoryDir(root), f), 'utf8')]);

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mem-cli-'));
  for (const d of ['bin', 'src', 'package.json']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  const forge = (args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  return { root, forge };
}

test('#27 memory list/search/show read the notes and never write', () => {
  const { root, forge } = project();
  const empty = forge(['memory', 'list']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /（空）/);
  writeMemories({ rootDir: root, doc: null, stage: 'build', runId: 'r1', iteration: 1, writes: [
    { layer: 'L2', content: 'the deploy window is Tuesday morning' },
  ] });
  writeMemories({ rootDir: root, doc: null, stage: 'design', runId: 'r1', iteration: 1, writes: [
    { layer: 'L1', content: 'design keeps the tokens short for the landing page' },
  ] });
  const before = notesOnDisk(root);

  const list = forge(['memory', 'list']);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /L2 project\/project/);
  assert.match(list.stdout, /L1 agent\/design/);
  assert.match(list.stdout, /deploy window is Tuesday/);
  // Each listed note is ONE line (id, layer, scope, time, summary), so a multi-line
  // body never leaks through `list`.
  for (const line of list.stdout.trim().split('\n').slice(1)) assert.ok(!line.includes('\n'));

  const l1 = forge(['memory', 'list', '--layer', 'L1']);
  assert.match(l1.stdout, /L1 agent\/design/);
  assert.ok(!l1.stdout.includes('L2 project\/project'));

  const search = forge(['memory', 'search', 'tuesday', 'deploy']);
  assert.equal(search.status, 0, search.stderr);
  const firstLine = search.stdout.split('\n')[0];
  assert.match(firstLine, /L2/);
  assert.match(search.stdout, /Tuesday/);
  const json = forge(['memory', 'search', 'tokens', '--json']);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.hits[0].layer, 'L1');
  assert.ok(parsed.hits[0].summary.length <= 101);

  const id = JSON.parse(forge(['memory', 'list', '--json']).stdout).notes.find((n) => n.layer === 'L2').id;
  const show = forge(['memory', 'show', id]);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /layer: L2/);
  assert.match(show.stdout, /the deploy window is Tuesday morning/);

  const missing = forge(['memory', 'show', 'nope']);
  assert.equal(missing.status, 1);
  const traversal = forge(['memory', 'show', '../credentials']);
  assert.equal(traversal.status, 1, 'a path-shaped id is refused');

  const after = notesOnDisk(root);
  assert.deepEqual(after, before, 'no command changes a note');
});

test('#27 list keeps a conflict visible: both notes, one flag, the same subject', () => {
  const { root, forge } = project();
  writeMemories({ rootDir: root, doc: null, stage: 'build', runId: 'r1', iteration: 1, writes: [{ layer: 'L2', content: 'deploy on Tuesday' }] });
  // a second conclusion on the same question (same subject line, other answer), as
  // an editor or a merge writes it
  const dir = memoryDir(root);
  const first = fs.readdirSync(dir).find((f) => f.endsWith('.md'));
  fs.writeFileSync(path.join(dir, 'l2-project-project-deploy-on-wednesday-00000000.md'),
    fs.readFileSync(path.join(dir, first), 'utf8')
      .replace('deploy on Tuesday', 'deploy on Wednesday')
      .replace('contentHash: ', 'contentHash: 0') // its own text, its own version
      .replace(/title: .*/, 'title: "deploy on Wednesday"')
      .replace(/subject: .*/, `subject: "${(fs.readFileSync(path.join(dir, first), 'utf8').match(/subject: "(.*)"/) || [])[1] ?? ''}"`), { mode: 0o600 });
  const list = forge(['memory', 'list']);
  assert.equal(list.status, 0, list.stderr);
  const lines = list.stdout.trim().split('\n').slice(1).filter(Boolean);
  assert.equal(lines.length, 2, 'both conclusions are listed');
  const flagged = lines.filter((l) => l.includes('[conflict]'));
  assert.equal(flagged.length, 2, 'each names the other');
  assert.ok(flagged.every((l) => l.includes('deploy on')));
  const json = JSON.parse(forge(['memory', 'list', '--json']).stdout);
  assert.deepEqual(json.notes.map((n) => n.conflicts.length).sort(), [1, 1]);
});

test('#27 memory search needs a query and a sane k', () => {
  const { forge } = project();
  assert.equal(forge(['memory', 'search']).status, 1);
  assert.equal(forge(['memory', 'search', 'x', '--k', '0']).status, 1);
  assert.equal(forge(['memory', 'search', 'x', '--k', '51']).status, 1);
  assert.equal(forge(['memory']).status, 1);
});
