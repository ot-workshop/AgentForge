// #73: a run's product opens from the records page — GET /records/artifact reads ONE
// file, only inside the run's own directory, never its bookkeeping. Every case here
// builds its own run directory; nothing reads a real run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/serve.js';
import { resolveArtifact, previewKind, isBookkeeping } from '../src/artifacts.js';
import { artifactUrl, artifactPreview } from '../ui/records-live.js';

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-art-'));
  const run = path.join(root, '.forge', 'runs', 'r1');
  fs.mkdirSync(path.join(run, 'node', 'design@1'), { recursive: true });
  fs.mkdirSync(path.join(run, 'context'), { recursive: true });
  for (const f of ['events.jsonl', 'events.snapshot.jsonl', 'manifest.json', 'checks.lock', 'ABORT']) fs.writeFileSync(path.join(run, f), 'bookkeeping\n');
  fs.writeFileSync(path.join(run, 'context', 'design@1.json'), '{}\n');
  fs.writeFileSync(path.join(run, 'node', 'design@1', 'plan.md'), '# plan\n\nhello\n');
  fs.writeFileSync(path.join(run, 'node', 'design@1', 'cat-bike.html'), '<html><body><script>parent.document.title="pwned"</script></body></html>');
  fs.writeFileSync(path.join(run, 'node', 'design@1', 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 10));
  fs.writeFileSync(path.join(root, 'outside.txt'), 'not a product\n');
  fs.symlinkSync(path.join(root, 'outside.txt'), path.join(run, 'node', 'design@1', 'link.txt'));
  return { root, run };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function req(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}
const url = (run, p, more = '') => `/records/artifact?run=${encodeURIComponent(run)}&path=${encodeURIComponent(p)}${more}`;

test('#73 the artifact route reads a product of the run — both path shapes', async () => {
  const { root } = workspace();
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const a = await req(port, url('r1', '.forge/runs/r1/node/design@1/plan.md'));
    assert.equal(a.status, 200, a.body);
    assert.equal(a.body, '# plan\n\nhello\n');
    assert.match(a.headers['content-type'], /^text\/markdown/);
    assert.equal(a.headers['x-content-type-options'], 'nosniff');
    assert.equal(a.headers['content-disposition'], 'inline; filename="plan.md"');
    // the same file named relative to the run directory
    const b = await req(port, url('r1', 'node/design@1/plan.md'));
    assert.equal(b.status, 200);
    assert.equal(b.body, a.body);
    // the HTTP shape
    const viaLib = resolveArtifact(root, 'r1', 'node/design@1/plan.md');
    assert.equal(viaLib.rel, 'node/design@1/plan.md');
  } finally {
    server.close();
  }
});

test('#73 the artifact route refuses escapes, bookkeeping and other runs', async () => {
  const { root } = workspace();
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    // `..` out of the run directory
    const dotdot = await req(port, url('r1', '.forge/runs/r1/../../../outside.txt'));
    assert.equal(dotdot.status, 404, dotdot.body);
    // an absolute path
    const abs = await req(port, url('r1', '/etc/hostname'));
    assert.equal(abs.status, 400);
    assert.match(abs.body, /never absolute/);
    // a symlink that points outside the run
    const link = await req(port, url('r1', 'node/design@1/link.txt'));
    assert.equal(link.status, 404);
    // the run's own bookkeeping
    for (const f of ['events.jsonl', 'events.snapshot.jsonl', 'manifest.json', 'checks.lock', 'ABORT', 'context/design@1.json']) {
      const r = await req(port, url('r1', `.forge/runs/r1/${f}`));
      assert.equal(r.status, 404, `${f}: ${r.body}`);
      assert.match(r.body, /bookkeeping/);
    }
    // another run (its directory is not there)
    const other = await req(port, url('r9', 'node/design@1/plan.md'));
    assert.equal(other.status, 404);
    // a run id that is a path
    const badRun = await req(port, '/records/artifact?run=..%2F..&path=x');
    assert.equal(badRun.status, 400);
    // a directory, not a file
    const dir = await req(port, url('r1', 'node/design@1'));
    assert.equal(dir.status, 404);
  } finally {
    server.close();
  }
});

test('#73 an HTML product is sandboxed by its own response; an over-size file is a download', async () => {
  const { root } = workspace();
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await listen(server);
  try {
    const html = await req(port, url('r1', 'node/design@1/cat-bike.html'));
    assert.equal(html.status, 200);
    assert.match(html.headers['content-type'], /^text\/html/);
    assert.match(html.headers['content-security-policy'], /sandbox allow-scripts/);
    assert.equal(html.headers['x-preview'], 'html');
    const big = await req(port, url('r1', 'node/design@1/big.txt'));
    assert.equal(big.status, 200);
    assert.equal(big.headers['x-preview'], 'download');
    assert.match(big.headers['content-disposition'], /^attachment/);
    const forced = await req(port, url('r1', 'node/design@1/plan.md', '&download=1'));
    assert.match(forced.headers['content-disposition'], /^attachment/);
  } finally {
    server.close();
  }
});

test('#73 the page links a product and picks how to show it (pure functions)', () => {
  const u = artifactUrl('r1', '.forge/runs/r1/node/design@1/plan.md');
  assert.equal(u, '/records/artifact?run=r1&path=.forge%2Fruns%2Fr1%2Fnode%2Fdesign%401%2Fplan.md');
  assert.match(artifactUrl('r1', 'x.md', { download: true }), /&download=1$/);
  assert.equal(artifactUrl(null, 'x.md'), null);
  assert.equal(artifactPreview('a/plan.md'), 'text');
  assert.equal(artifactPreview('a/cat-bike.html'), 'html');
  assert.equal(artifactPreview('a/pic.png'), 'download');
  assert.equal(artifactPreview('a/big.txt', 3 * 1024 * 1024), 'download');
  assert.equal(previewKind('a/cat-bike.html', 10), 'html');
  assert.equal(previewKind('a/plan.md', 2 * 1024 * 1024 + 1), 'download');
  assert.equal(isBookkeeping('node/design@1/plan.md'), false);
  assert.equal(isBookkeeping('events.jsonl'), true);
});
