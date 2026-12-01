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
  const before = fs.readdirSync(memoryDir(root)).sort().map((f) => [f, fs.readFileSync(path.join(memoryDir(root), f), 'utf8')]);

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

  const after = fs.readdirSync(memoryDir(root)).sort().map((f) => [f, fs.readFileSync(path.join(memoryDir(root), f), 'utf8')]);
  assert.deepEqual(after, before, 'no command changes a note');
});

test('#27 memory search needs a query and a sane k', () => {
  const { forge } = project();
  assert.equal(forge(['memory', 'search']).status, 1);
  assert.equal(forge(['memory', 'search', 'x', '--k', '0']).status, 1);
  assert.equal(forge(['memory', 'search', 'x', '--k', '51']).status, 1);
  assert.equal(forge(['memory']).status, 1);
});
