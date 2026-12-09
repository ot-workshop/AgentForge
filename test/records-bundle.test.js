// #73: the run's registered products as one tar — only what the events register, a
// manifest.txt with path/size/sha256 inside, no bookkeeping, no symlink followed, and
// nothing at all when no product was registered.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createServer } from '../src/serve.js';
import { buildBundle, registeredProducts, BUNDLE_MAX_BYTES } from '../src/bundle.js';
import { bundleUrl, hasRegisteredProducts } from '../ui/records-live.js';

// A tiny tar reader for what this route writes (ustar, regular files only).
function untar(buf) {
  const out = {};
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(h.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8);
    off += 512;
    out[name] = buf.subarray(off, off + size).toString('utf8');
    off += size + (size % 512 === 0 ? 0 : 512 - (size % 512));
  }
  return out;
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bundle-'));
  const run = path.join(root, '.forge', 'runs', 'r1');
  fs.mkdirSync(path.join(run, 'node', 'design@1'), { recursive: true });
  fs.mkdirSync(path.join(run, 'node', 'collect@1'), { recursive: true });
  fs.writeFileSync(path.join(run, 'node', 'design@1', 'cat-bike.html'), '<html>cat</html>\n');
  fs.writeFileSync(path.join(run, 'node', 'design@1', 'notes.txt'), 'not registered\n');
  for (const f of ['events.jsonl', 'manifest.json']) fs.writeFileSync(path.join(run, f), 'x\n');
  const events = [
    { seq: 1, stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { seq: 2, stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: 'node/design@1/cat-bike.html', kind: 'file' }], summary: 's', evidence: [] } } },
    { seq: 3, stage: 'collect', iteration: 1, type: 'stage.start', payload: {} },
    { seq: 4, stage: 'collect', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: 'node/design@1/cat-bike.html', kind: 'file' }], summary: 'c', evidence: [] } } },
  ];
  const lines = [];
  let seq = 0;
  for (const e of events) lines.push(JSON.stringify({ v: 1, seq: ++seq, ts: new Date().toISOString(), run_id: 'r1', actor: { kind: 'orchestrator', name: 't' }, ...e }));
  fs.writeFileSync(path.join(run, 'events.jsonl'), lines.join('\n') + '\n');
  return { root, run, events };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('#73 the bundle holds the registered products once, with a manifest — no bookkeeping, no unregistered file', () => {
  const { root, events } = workspace();
  const b = buildBundle(root, 'r1', events);
  assert.ok(b.tar, JSON.stringify(b.error ?? null));
  assert.equal(b.files.length, 1, 'the same path registered twice is one file');
  const files = untar(b.tar);
  assert.deepEqual(Object.keys(files).sort(), ['manifest.txt', 'node/design@1/cat-bike.html']);
  const body = files['node/design@1/cat-bike.html'];
  const sha = createHash('sha256').update(body).digest('hex');
  assert.equal(files['manifest.txt'], `node/design@1/cat-bike.html\t${body.length}\t${sha}\n`);
  assert.ok(!Object.keys(files).some((k) => /events\.jsonl|manifest\.json|notes\.txt/.test(k)), 'bookkeeping and unregistered files stay out');
});

test('#73 a design-style run whose product is only plan.md has nothing to export (员工一号\'s review)', () => {
  const ev = [
    { seq: 1, stage: 'design', iteration: 1, type: 'stage.start', payload: {} },
    { seq: 2, stage: 'design', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: '.forge/runs/r1/node/design@1/plan.md', kind: 'file' }], summary: 's', evidence: [] } } },
    { seq: 3, stage: 'collect', iteration: 1, type: 'stage.start', payload: {} },
    { seq: 4, stage: 'collect', iteration: 1, type: 'stage.end', payload: { status: 'ok', archive: true, submit: { artifacts: [{ path: 'node/collect@1/report.md', kind: 'file' }], summary: 'c', evidence: [] } } },
  ];
  // plan.md alone: not a registered product; the archive step's report.md is
  assert.deepEqual(buildBundle('/tmp', 'r1', ev.slice(0, 2)).error?.code, 'E_BUNDLE_EMPTY');
  assert.equal(hasRegisteredProducts(ev.slice(0, 2)), false, 'the page greys the button out for the same run');
  assert.deepEqual(registeredProducts(ev).map((p) => [p.path, Boolean(p.archive)]), [['node/collect@1/report.md', true]]);
  assert.equal(hasRegisteredProducts(ev), true);
});

test('#73 no registered product: the bundle refuses (no empty archive) and the page would grey the button out', () => {
  const { root } = workspace();
  const b = buildBundle(root, 'r1', [{ seq: 1, stage: 's', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [], summary: 's' } } }]);
  assert.equal(b.error?.code, 'E_BUNDLE_EMPTY');
  assert.equal(hasRegisteredProducts([{ type: 'stage.end', payload: { submit: { artifacts: [] } } }]), false);
  assert.equal(hasRegisteredProducts([{ type: 'stage.end', payload: { submit: { artifacts: [{ path: 'a' }] } } }]), true);
  assert.equal(bundleUrl('r1'), '/records/artifact-bundle?run=r1');
  assert.equal(bundleUrl(null), null);
});

test('#73 a symlink is not followed, and over the size limit the bundle refuses with E_BUNDLE_TOO_LARGE', () => {
  const { root, run, events } = workspace();
  fs.writeFileSync(path.join(root, 'secret.txt'), 'no');
  fs.symlinkSync(path.join(root, 'secret.txt'), path.join(run, 'node', 'design@1', 'link.txt'));
  const ev = [{ seq: 1, stage: 'd', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: 'node/design@1/link.txt' }], summary: 's' } } }];
  const b = buildBundle(root, 'r1', ev);
  // realpath resolves inside the run dir? No: the target is outside, so it is skipped
  assert.equal(b.error?.code, 'E_BUNDLE_EMPTY', JSON.stringify(b.files ?? b.error));
  assert.ok(b.error.fix.skipped.some((s) => s.path.endsWith('link.txt') && s.why === 'outside this run'));
  // a big registered file
  fs.writeFileSync(path.join(run, 'node', 'design@1', 'big.bin'), Buffer.alloc(BUNDLE_MAX_BYTES + 1));
  fs.unlinkSync(path.join(run, 'node', 'design@1', 'link.txt'));
  const big = buildBundle(root, 'r1', [{ seq: 1, stage: 'd', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: 'node/design@1/big.bin' }], summary: 's' } } }]);
  assert.equal(big.error?.code, 'E_BUNDLE_TOO_LARGE');
  void events;
});

// #80 (员工一号 on 78-real-9): an archive node registers run-relative paths
// (`node/draw@1/cat-moon.svg`), an absolute one for a file the runtime wrote
// (`.forge/runs/<run>/node/…`), and for a REUSED step the ORIGINAL run's path — the
// bundle must resolve every one of them (under this run, or under `from_run`'s run)
// and refuse to follow a path that leaves it.
function shaped82(root) {
  const mk = (id) => {
    const run = path.join(root, '.forge', 'runs', id);
    fs.mkdirSync(path.join(run, 'node', 'draw@1'), { recursive: true });
    fs.mkdirSync(path.join(run, 'node', 'prompt@1'), { recursive: true });
    return run;
  };
  const r1 = mk('r80');
  const r0 = mk('r79');
  fs.writeFileSync(path.join(r1, 'node', 'draw@1', 'cat-moon.svg'), '<svg/>\n');
  fs.writeFileSync(path.join(r1, 'node', 'prompt@1', 'plan.md'), '# plan\n');
  fs.writeFileSync(path.join(r0, 'node', 'prompt@1', 'plan.md'), '# plan from r79\n');
  return { r1, r0 };
}
const ev80 = (arts, extra = {}) => [{ seq: 1, stage: 'collect', iteration: 1, type: 'stage.end', payload: { status: 'ok', archive: true, submit: { artifacts: arts, summary: 'c', evidence: [] }, ...extra } }];

test('#80 run-relative archive products (node/<stage>@<n>/…), absolute in-run paths and a reuse\'s original-run path are all packed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bundle80-'));
  shaped82(root);
  const ev = ev80([
    { path: 'node/draw@1/cat-moon.svg', kind: 'file' },
    { path: '.forge/runs/r80/node/draw@1/cat-moon.svg', kind: 'file' },
    { path: 'node/prompt@1/plan.md', kind: 'file', from: 'prompt@1' },
  ]);
  const b = buildBundle(root, 'r80', ev);
  assert.ok(b.tar, JSON.stringify(b.error?.fix ?? b.error ?? null));
  // the same file named run-relative and project-relative is one entry
  assert.deepEqual(b.files.map((f) => f.path).sort(), ['node/draw@1/cat-moon.svg', 'node/prompt@1/plan.md']);
  assert.deepEqual(b.skipped.filter((x) => x.why !== 'missing'), []);

  // a reused step: artifacts under the ORIGINAL run's node dir, `reused.from_run` set
  const reused = buildBundle(root, 'r80', [{
    seq: 2, stage: 'prompt', iteration: 1, type: 'stage.end',
    payload: { status: 'ok', reused: { from_run: 'r79', stage: 'prompt', iteration: 1 }, submit: { artifacts: [{ path: '.forge/runs/r79/node/prompt@1/plan.md', kind: 'file' }], summary: 'reused', evidence: [] } },
  }]);
  assert.ok(reused.tar, JSON.stringify(reused.error?.fix ?? reused.error ?? null));
  assert.equal(reused.files.length, 1);
  assert.equal(reused.files[0].from_run, 'r79');
  assert.equal(untar(reused.tar)['.forge/runs/r79/node/prompt@1/plan.md'], '# plan from r79\n');
  // a reuse path that names a DIFFERENT run than its from_run is not trusted
  const wrong = buildBundle(root, 'r80', [{
    seq: 3, stage: 'prompt', iteration: 1, type: 'stage.end',
    payload: { status: 'ok', reused: { from_run: 'r79' }, submit: { artifacts: [{ path: '.forge/runs/r80/node/prompt@1/plan.md', kind: 'file' }], summary: 'x', evidence: [] } },
  }]);
  assert.equal(wrong.error?.code, 'E_BUNDLE_EMPTY');
  assert.ok(wrong.error.fix.skipped.some((s) => s.path.includes('r80/node/prompt') && s.why === 'outside this run'), JSON.stringify(wrong.error.fix.skipped));
  // (an ARCHIVE node may still register a file ANOTHER run wrote in its own dir — e.g.
  // a node pinned to another run's directory; that keeps packing, as before #80)
  const other = buildBundle(root, 'r80', ev80([{ path: '.forge/runs/r79/node/prompt@1/plan.md', kind: 'file' }]));
  assert.ok(other.tar, JSON.stringify(other.error ?? null));
});

test('#80 a registered path that leaves its run (`..`) or is a symlink out of it is skipped, never followed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bundle80-'));
  const { r1 } = shaped82(root);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'no');
  fs.symlinkSync(path.join(root, 'secret.txt'), path.join(r1, 'node', 'draw@1', 'link.txt'));
  for (const p of ['../../../../secret.txt', '.forge/runs/r80/../../../secret.txt', 'node/draw@1/../../../../secret.txt']) {
    const b = buildBundle(root, 'r80', ev80([{ path: p, kind: 'file' }]));
    assert.equal(b.error?.code, 'E_BUNDLE_EMPTY', p);
    assert.ok(b.error.fix.skipped.some((s) => s.why === 'outside this run' || s.why === 'missing'), `${p}: ${JSON.stringify(b.error.fix.skipped)}`);
  }
  const link = buildBundle(root, 'r80', ev80([{ path: 'node/draw@1/link.txt', kind: 'file' }]));
  assert.equal(link.error?.code, 'E_BUNDLE_EMPTY');
  assert.ok(link.error.fix.skipped.some((s) => s.why === 'outside this run'), JSON.stringify(link.error.fix.skipped));
  // the same run-relative file without the symlink still packs
  const ok = buildBundle(root, 'r80', ev80([{ path: 'node/draw@1/cat-moon.svg', kind: 'file' }]));
  assert.ok(ok.tar, JSON.stringify(ok.error ?? null));
});

test('#73 the route: run-<id>.tar, application/x-tar; 404 for an unknown run, 400 for a bad run id', async () => {
  const { root } = workspace();
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const r = await get(port, '/records/artifact-bundle?run=r1');
    assert.equal(r.status, 200, r.body.toString().slice(0, 200));
    assert.equal(r.headers['content-type'], 'application/x-tar');
    assert.match(r.headers['content-disposition'], /^attachment; filename="run-r1\.tar"/);
    assert.equal(r.headers['x-bundle-files'], '1');
    const files = untar(r.body);
    assert.ok(files['manifest.txt'].includes('node/design@1/cat-bike.html'));
    const unknown = await get(port, '/records/artifact-bundle?run=r9');
    assert.equal(unknown.status, 404);
    const bad = await get(port, '/records/artifact-bundle?run=..%2F..');
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});
