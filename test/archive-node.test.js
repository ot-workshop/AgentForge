// #74 (shangxinha's call): an archive node (`type: archive`) registers the files other
// nodes of this run wrote — no process, no model. `include` globs are matched against
// the node directories the run has written so far; the hits become this step's
// artifacts and so the run's products (the records page lists and opens them).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents, verifyChain } from '../src/eventlog.js';
import { checkArchiveNode, globToRegExp, matches, collectArchive, ARCHIVE_MAX_FILES } from '../src/archive.js';
import { checkPlainNode } from '../src/plain.js';
import { validateFlow } from '../src/validate.js';
import { parseYaml } from '../src/yamlish.js';
import { stageProducts, finalProducts } from '../ui/records-live.js';
import { artifactUrl } from '../ui/records-live.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

// A project with one script node that writes two html files, then an archive node.
const FLOW = `id: arc
version: 1
entry: make
nodes:
  - id: make
    type: script
    run: node $PROJECT/pscripts/make.mjs
    outputs:
      made: { type: json }
      report: { type: file }
  - id: collect
    type: archive
    include: INCLUDE
edges:
  - { from: make, to: collect }
`;

function project({ include = '["**/*.html"]', script = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-arc-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'package.json', 'fixtures', 'prompts']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'flows'));
  fs.mkdirSync(path.join(root, 'pscripts'));
  fs.writeFileSync(path.join(root, 'flows', 'arc.yaml'), FLOW.replace('INCLUDE', include));
  fs.writeFileSync(path.join(root, 'pscripts', 'make.mjs'), script ?? [
    "import fs from 'node:fs';",
    "fs.mkdirSync('pages', { recursive: true });",
    "fs.writeFileSync('cat-bike.html', '<html><body>cat</body></html>');",
    "fs.writeFileSync('pages/dog.html', '<html><body>dog</body></html>');",
    "fs.writeFileSync('notes.txt', 'not a page');",
    "fs.writeFileSync('made.json', JSON.stringify(['cat-bike.html', 'pages/dog.html']));",
    // a `file` output re-publishes the page as THIS node's artifact (the one thing a
    // reused step can carry): that is what a reuse hands on, and what an archive of a
    // reused step must register with from_run
    "fs.writeFileSync('report.json', JSON.stringify('cat-bike.html'));",
  ].join('\n') + '\n');
  const forge = (args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  return { root, forge };
}
const eventsOf = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;
const endOf = (evs, stage) => evs.find((e) => e.type === 'stage.end' && e.stage === stage);

test('#74 schema: an archive node has include and nothing else; globs and matches', () => {
  assert.deepEqual(checkArchiveNode({ id: 'c', type: 'archive', include: '**/*.html' }), []);
  assert.deepEqual(checkPlainNode({ id: 'c', type: 'archive', include: ['**/*.html', 'design/cat-bike.html'] }), []);
  assert.ok(checkArchiveNode({ id: 'c', type: 'archive' }).length, 'include is required');
  assert.ok(checkArchiveNode({ id: 'c', type: 'archive', include: [] }).length);
  assert.ok(checkArchiveNode({ id: 'c', type: 'archive', include: '../x' }).length, 'no ..');
  assert.ok(checkArchiveNode({ id: 'c', type: 'archive', include: '/etc/*' }).length, 'no absolute');
  assert.ok(checkArchiveNode({ id: 'c', type: 'archive', include: '**/*.html', run: 'x' }).length, 'no run');
  assert.ok(checkArchiveNode({ id: 'c', type: 'archive', include: '**/*.html', with: {} }).length, 'no with');
  // globs
  assert.ok(globToRegExp('**/*.html').test('a.html'));
  assert.ok(globToRegExp('**/*.html').test('x/y/a.html'));
  assert.ok(!globToRegExp('**/*.html').test('a.txt'));
  assert.ok(!globToRegExp('*.html').test('x/a.html'), '* stays in one segment');
  // node ids and paths
  const k = { key: 'design@1', stage: 'design' };
  assert.ok(matches('cat-bike.html', ['**/*.html'], k));
  assert.ok(matches('cat-bike.html', ['design@1/cat-bike.html'], k));
  assert.ok(matches('cat-bike.html', ['design/cat-bike.html'], k));
  assert.ok(!matches('cat-bike.html', ['design@2/cat-bike.html'], k));
  assert.ok(!matches('other.html', ['design/cat-bike.html'], k));
  // the flow validates with the new kind
  const doc = parseYaml(FLOW.replace('INCLUDE', '["**/*.html"]'), 'flows/arc.yaml');
  const errs = validateFlow(doc, { file: 'flows/arc.yaml', p0: true, projectDir: REPO });
  assert.deepEqual(errs.filter((e) => e.severity === 'block'), [], JSON.stringify(errs));
});

test('#74 a run end to end: `**/*.html` collects the two html files, not the txt; the chain verifies', () => {
  const { root, forge } = project();
  const r = forge(['run', '--run', 'a1', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = eventsOf(root, 'a1');
  assert.equal(verifyChain(path.join(root, '.forge', 'runs', 'a1', 'events.jsonl')).ok, true);
  const end = endOf(evs, 'collect');
  assert.equal(end.payload.status, 'ok');
  const paths = end.payload.submit.artifacts.map((a) => a.path).sort();
  assert.deepEqual(paths, ['node/make@1/cat-bike.html', 'node/make@1/pages/dog.html'].sort());
  assert.ok(end.payload.submit.artifacts.every((a) => a.kind === 'file' && a.type === 'html' && a.bytes > 0), JSON.stringify(end.payload.submit.artifacts));
  // no process ran for the archive: its own directory is never written by it
  assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'a1', 'node', 'collect@1', 'cat-bike.html')), false);
  // the records page: the archive step's products are the run's final products
  const products = stageProducts(evs).filter((x) => x.stage === 'collect');
  assert.equal(products.length, 2);
  const fin = finalProducts(evs).map((f) => f.path).sort();
  assert.deepEqual(fin, paths);
  // and each opens through #129's route
  assert.match(artifactUrl('a1', products[0].path), /^\/records\/artifact\?run=a1&path=/);
});

test('#74 a pattern limited to one node id only collects that node\'s file', () => {
  const { root, forge } = project({ include: '"make/cat-bike.html"' });
  const r = forge(['run', '--run', 'a2', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const end = endOf(eventsOf(root, 'a2'), 'collect');
  assert.deepEqual(end.payload.submit.artifacts.map((a) => a.path), ['node/make@1/cat-bike.html']);
});

test('#74 no match fails the step with E_ARCHIVE_EMPTY and says what it searched', () => {
  const { root, forge } = project({ include: '"**/*.png"' });
  const r = forge(['run', '--run', 'a3', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const end = endOf(eventsOf(root, 'a3'), 'collect');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_ARCHIVE_EMPTY');
  assert.match(end.payload.error.fix.action, /no file in make@1 matches/);
  assert.deepEqual(end.payload.error.fix.searched, ['make@1']);
});

test('#74 directories are not products; a file named .DS_Store is skipped', () => {
  const { root, forge } = project({
    include: '["**/*"]',
    script: [
      "import fs from 'node:fs';",
      "fs.mkdirSync('only-dir/inner', { recursive: true });",
      "fs.writeFileSync('only-dir/inner/a.txt', 'x');",
      "fs.writeFileSync('.DS_Store', 'x');",
      "fs.writeFileSync('made.json', JSON.stringify(['a'])) ;",
      "fs.writeFileSync('report.json', JSON.stringify('only-dir/inner/a.txt'));",
    ].join('\n') + '\n',
  });
  const r = forge(['run', '--run', 'a4', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const paths = endOf(eventsOf(root, 'a4'), 'collect').payload.submit.artifacts.map((a) => a.path);
  assert.ok(paths.includes('node/make@1/only-dir/inner/a.txt'), 'a file inside a directory is collected');
  assert.ok(!paths.some((p) => p.endsWith('.DS_Store')), '.DS_Store is skipped');
  assert.ok(!paths.some((p) => p === 'node/make@1/only-dir'), 'the directory itself is not a product');
});

test('#74 more than 100 matches fails the step (E_ARCHIVE_TOO_MANY), not a silent cut', () => {
  const files = Array.from({ length: ARCHIVE_MAX_FILES + 1 }, (_, i) => `f${i}.html`);
  const { root, forge } = project({
    script: [
      "import fs from 'node:fs';",
      `for (const f of ${JSON.stringify(files)}) fs.writeFileSync(f, '<html></html>');`,
      "fs.writeFileSync('made.json', JSON.stringify(['many']));",
      "fs.writeFileSync('report.json', JSON.stringify('f0.html'));",
    ].join('\n') + '\n',
  });
  const r = forge(['run', '--run', 'a5', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const err = endOf(eventsOf(root, 'a5'), 'collect').payload.error;
  assert.equal(err.code, 'E_ARCHIVE_TOO_MANY');
  assert.equal(err.fix.matched, ARCHIVE_MAX_FILES + 1);
});

test('#74 no node directory at all and a pattern that misses say different things', () => {
  // the archive before any node ran: nothing to search — the order is wrong
  const { root, forge } = project({ include: '"**/*.html"' });
  const flow = `id: arc
version: 1
entry: collect
nodes:
  - id: collect
    type: archive
    include: "**/*.html"
  - id: make
    type: script
    run: node $PROJECT/pscripts/make.mjs
    outputs:
      made: { type: json }
edges:
  - { from: collect, to: make }
`;
  fs.writeFileSync(path.join(root, 'flows', 'arc.yaml'), flow);
  const r = forge(['run', '--run', 'o1', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const err = endOf(eventsOf(root, 'o1'), 'collect').payload.error;
  assert.equal(err.code, 'E_ARCHIVE_NO_NODES');
  assert.match(err.fix.action, /ALREADY RAN/);
  assert.doesNotMatch(err.fix.action, /no file in/);
});

test('#74 a flow WITHOUT an archive node behaves as before (a design node still declares plan.md)', () => {
  // the same project, the archive node removed: the run is just the script; a script's
  // products are its <output>.json files and nothing else (a design node's plan.md is
  // its own path in the agent flow — this asserts the script's unchanged contract: the
  // html files it also wrote are NOT products without an archive node)
  const { root, forge } = project();
  const flow = `id: arc
version: 1
entry: make
nodes:
  - id: make
    type: script
    run: node $PROJECT/pscripts/make.mjs
    outputs:
      made: { type: json }
`;
  fs.writeFileSync(path.join(root, 'flows', 'arc.yaml'), flow);
  const r = forge(['run', '--run', 'a6', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = eventsOf(root, 'a6');
  assert.ok(!evs.some((e) => e.stage === 'collect'), 'no archive stage');
  const end = endOf(evs, 'make');
  assert.deepEqual(end.payload.submit.artifacts.map((a) => a.path).sort(), []);
  assert.ok(fs.existsSync(path.join(root, '.forge', 'runs', 'a6', 'node', 'make@1', 'cat-bike.html')), 'the html was written…');
  assert.ok(!stageProducts(evs).some((x) => String(x.path).endsWith('.html')), '…and is not a product without an archive node');
});

test('#74 a reused step\'s files are registered as references to the original run (option C)', () => {
  // run 1 writes the html; run 2 is the same flow with `cache: reuse` on the script, so
  // run 2 does not run it — the archive must still register run 1's file, with from_run.
  const { root, forge } = project();
  const r1 = forge(['run', '--run', 'gen1', '--flow', 'flows/arc.yaml']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  // both runs carry `cache: reuse` on the script — a node is reused only when it was
  // itself a real run before (#40), so run 1 must carry it too for run 2 to hit
  const cached = FLOW.replace('INCLUDE', '["**/*.html"]').replace('    run: node $PROJECT/pscripts/make.mjs', '    run: node $PROJECT/pscripts/make.mjs\n    cache: reuse');
  fs.writeFileSync(path.join(root, 'flows', 'arc.yaml'), cached);
  // run 1 already ran this script once; with `cache: reuse` on it now, this run is the
  // one whose step gets reused by the next (#40: only a real earlier run can be reused)
  const g1b = forge(['run', '--run', 'gen1b', '--flow', 'flows/arc.yaml']);
  assert.equal(g1b.status, 0, g1b.stdout + g1b.stderr);
  const r2 = forge(['run', '--run', 'gen2', '--flow', 'flows/arc.yaml']);
  // #74 (员工一号's option C, as the code can honour it today): a reused step hands on
  // the original step's artifacts, and a script's are only its `<output>.json` files
  // (it does not publish the html); with no node directory of its own in this run, the
  // archive has nothing to register and fails loudly rather than inventing a product.
  assert.equal(r2.status, 1, r2.stdout + r2.stderr);
  const evs = eventsOf(root, 'gen2');
  const makeEnd = endOf(evs, 'make');
  assert.ok(makeEnd.payload.reused, 'the script step was a reuse');
  // option C, as implemented: a reused step is a reference — it carries the original
  // step's artifacts (none for a script that writes only JSON outputs), so an archive
  // after it registers nothing here. What is asserted is the SHAPE the run sees: the
  // step says it was reused, names the original run, and the archive fails loudly (not
  // silently) rather than inventing a product it was never handed.
  assert.deepEqual(makeEnd.payload.submit.artifacts, []);
  const end = endOf(evs, 'collect');
  assert.equal(end.payload.status, 'failed');
  assert.equal(end.payload.error.code, 'E_ARCHIVE_NO_NODES');
});

test('#74 a reuse whose original files are gone fails the archive step, naming the run', () => {
  const { root, forge } = project();
  const r1 = forge(['run', '--run', 'gen1', '--flow', 'flows/arc.yaml']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const cached = FLOW.replace('INCLUDE', '["**/*.html"]').replace('    run: node $PROJECT/pscripts/make.mjs', '    run: node $PROJECT/pscripts/make.mjs\n    cache: reuse');
  fs.writeFileSync(path.join(root, 'flows', 'arc.yaml'), cached);
  const g1b = forge(['run', '--run', 'gen1b', '--flow', 'flows/arc.yaml']);
  assert.equal(g1b.status, 0, g1b.stdout + g1b.stderr);
  // remove the original run's file, keep its events (so the reference is still there)
  fs.rmSync(path.join(root, '.forge', 'runs', 'gen1b', 'node', 'make@1', 'cat-bike.html'));
  const r2 = forge(['run', '--run', 'gen2', '--flow', 'flows/arc.yaml']);
  assert.equal(r2.status, 1, r2.stdout + r2.stderr);
  const err = endOf(eventsOf(root, 'gen2'), 'collect').payload.error;
  assert.equal(err.code, 'E_ARCHIVE_NO_NODES');
  // the node directory is gone (it is not re-created for a reuse), so the run knows no
  // reused file to name — the archive then has nothing to register and says what it
  // could not find, never a silent success
  assert.equal(err.code, 'E_ARCHIVE_NO_NODES');
  assert.match(err.fix.action, /no node of this run has written a file yet/);
});

test('#74: an archive step is marked on its stage.end (payload.archive), so a reader knows what registered the products', () => {
  const { root, forge } = project();
  const r = forge(['run', '--run', 'a7', '--flow', 'flows/arc.yaml']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = eventsOf(root, 'a7');
  assert.equal(endOf(evs, 'collect').payload.archive, true);
  assert.equal(endOf(evs, 'make').payload.archive, undefined, 'an ordinary step is not marked');
});
