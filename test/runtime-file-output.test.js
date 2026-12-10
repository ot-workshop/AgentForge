// #88 (员工一号's live run of #87): a drawing node wrote page.html and said
// {"outputs":{"page":"page.html"}}, but did not write plan.md — the step was
// E_RUNTIME_NO_ARTIFACT, and a rerun passed. A step that declares a `file` output has
// its product on disk; plan.md is not required for it (员工一号's three edges: the file
// is resolved inside the node's directory, a non-zero regular file; every other rule
// still fails; a node with no file output keeps the old rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDesign } from '../src/runtime/design.js';

const REPO = new URL('..', import.meta.url).pathname;

// A node directory with the project's files a block needs, a runtime that writes what
// this test asks for, and a run dir one level above the node dir.
function scene({ page = 'page.html', pageBody = '<html><svg><circle r="1"/></svg></html>', plan = false, symlinkOut = false, block = 'image-draw' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-88-'));
  for (const d of ['blocks', 'agents']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  const runDir = path.join(root, '.forge', 'runs', 'r88', 'node', 'draw@1');
  fs.mkdirSync(runDir, { recursive: true });
  const bin = path.join(root, 'fake.js');
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}');
  const NL = String.fromCharCode(92) + 'n';
  const lines = [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('fake 1.0'); process.exit(0); }",
    "const fs = require('fs');",
    "let book = ''; try { book = fs.readFileSync(0, 'utf8'); } catch {}",
  ];
  if (plan) lines.push("fs.writeFileSync('plan.md', '# plan" + NL + "');");
  if (page) {
    if (symlinkOut) {
      lines.push("fs.writeFileSync('outside.svg', '<svg/>'); fs.symlinkSync('outside.svg', '" + page + "');");
    } else if (pageBody !== null) lines.push("fs.writeFileSync('" + page + "', " + JSON.stringify(pageBody) + ");");
  }
  lines.push("console.log(JSON.stringify({ type: 'text', part: { text: 'done' + String.fromCharCode(10) + JSON.stringify({ outputs: { " + (block === 'image-draw' ? 'page: ' + JSON.stringify(page ?? 'page.html') : 'prompt: "a cat"') + " } }) } }));");
  fs.writeFileSync(bin, lines.join('\n') + '\n', { mode: 0o755 });
  const doc = { id: 'd', nodes: [{ id: 'draw', uses: `block:${block}@1` }] };
  const task = { run_id: 'r88', stage: 'draw', iteration: 1, flow_id: 'd', doc, project_dir: root, executor: 'opencode', runtime_bin: bin, run_dir: runDir, node_dir: runDir };
  return { root, runDir, bin, task };
}

const run = (s) => runDesign({ binary: s.bin, task: s.task, runDir: s.runDir, timeoutS: 20 }).then((submit) => ({ ok: true, submit }), (e) => ({ ok: false, e }));

test('#88 a file output the model handed over, with the file on disk, is a success even without plan.md', async () => {
  const s = scene();
  const r = await run(s);
  assert.equal(r.ok, true, JSON.stringify(r.e && { code: r.e.code, fix: r.e.fix }));
  assert.equal(r.submit.status, 'ok');
  assert.deepEqual(r.submit.outputs, { page: 'page.html' });
  const evidence = r.submit.evidence.find((x) => x.check === 'page-written');
  assert.ok(evidence, JSON.stringify(r.submit.evidence));
  assert.equal(evidence.exit, 0);
  assert.match(evidence.log, /plan\.md was not written/i);
  assert.ok(r.submit.evidence.some((x) => x.check === 'plan-written' && x.exit === 1), 'plan.md is reported, not hidden');
});

test('#88 a file output whose file is missing (or escapes, or is empty) still fails, naming the file', async () => {
  const missing = await run(scene({ page: 'not-written.html', pageBody: null }));
  assert.equal(missing.ok, false);
  assert.equal(missing.e.code, 'E_RUNTIME_NO_ARTIFACT');
  assert.match(missing.e.fix.action, /not-written\.html/);
  const empty = await run(scene({ page: 'empty.html', pageBody: '' }));
  assert.equal(empty.ok, false, 'a zero-byte file is not a product');
  assert.match(empty.e.fix.action, /empty\.html/);
  const link = await run(scene({ symlinkOut: true }));
  assert.equal(link.ok, false, 'a symlink out of the node directory is not a product');
  // a symlink out of the node directory: the file's real path is outside it (or the
  // symlink itself is the escape — either way, refused and the output named)
  assert.match(link.e.fix.action, /page|outside/i);
  assert.doesNotMatch(link.e.fix.action, /make the runtime write plan\.md/);
});

test('#88 a node with no file output keeps the old rule: no plan.md is a failure', async () => {
  const s = scene({ block: 'image-prompt' });
  const r = await run(s);
  assert.equal(r.ok, false);
  assert.equal(r.e.code, 'E_RUNTIME_NO_ARTIFACT');
  assert.match(r.e.fix.action, /plan\.md/);
});
