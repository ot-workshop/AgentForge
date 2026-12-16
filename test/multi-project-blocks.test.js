// #116: a serve started for project A (its process FORGE_ROOT) also runs the flows
// of project B named in projects.json. The flow must be judged against B's own
// blocks/ (beside the flow), not A's — before, a new project's own block looked
// unknown (E_UNKNOWN_REF) through POST /run while POST /validate on the same text
// said ok.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/serve.js';

const ROOT = new URL('..', import.meta.url).pathname;

function project(dir, block) {
  fs.mkdirSync(path.join(dir, 'blocks', block), { recursive: true });
  fs.mkdirSync(path.join(dir, 'flows'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'blocks', block, 'v1.yaml'), `id: ${block}\nversion: 1\ntitle: ${block}\nagent: architect@1\noutputs:\n  note:\n    type: text\nchecks: []\n`);
  fs.writeFileSync(path.join(dir, 'flows', 'f.yaml'), `id: f${block}\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: step\n    uses: block:${block}@1\n    with:\n      request: "x"\nedges:\n  - { from: start, to: step }\n`);
}

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

test('#116 a flow of another project runs against that project\'s own blocks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mpblocks-'));
  const A = path.join(tmp, 'a');
  const B = path.join(tmp, 'b');
  project(A, 'block-a');
  project(B, 'block-b');
  fs.writeFileSync(path.join(tmp, 'projects.json'), JSON.stringify({ projects: [{ name: 'a', root: A, writable: true, run: true, write: true }, { name: 'b', root: B, writable: true, run: true, write: true }] }));
  const old = process.env.FORGE_ROOT;
  process.env.FORGE_ROOT = A; // the serve's own root, as in deployment
  const server = createServer({ rootDir: tmp, allowRun: true, scheduler: false, queue: false });
  const port = await listen(server);
  try {
    const body = JSON.stringify({ flowPath: 'flows/f.yaml', executor: 'demo', params: {} });
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/run?project=b', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end(body);
    });
    assert.notEqual(status, 400, 'the other project\'s own block must not be E_UNKNOWN_REF');
  } finally {
    process.env.FORGE_ROOT = old;
    server.close();
  }
});
