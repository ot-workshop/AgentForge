// #92 (shangxinha: 「为什么我现在一个流水线 yaml 都看不到了?」): the canvas's sample picker
// parsed the server's /samples answer only after escaping every backtick in it — the
// examples' comments carry backticks, the parse then failed, and the picker was EMPTY
// with no word about it. The answer is JSON; read it as JSON.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer, sampleFlows } from '../src/serve.js';

const REPO = new URL('..', import.meta.url).pathname;
const page = fs.readFileSync(new URL('../ui/canvas.js', import.meta.url), 'utf8');

test('#92 the page reads /samples as JSON — no backtick escaping that breaks a sample with a backtick', () => {
  assert.ok(!page.includes('fromCharCode(96)'), 'the backtick-escape step is gone');
  const i = page.indexOf("// #92 (shangxinha");
  const j = page.indexOf('renderSampleNote(why,', i);
  const seg = page.slice(i, j);
  assert.match(seg, /await r\.json\(\)/, 'the answer is parsed as JSON');
  assert.match(page, /renderSampleNote\(why, \(samples\?\.samples \?\? \[\]\)\.length\)/, 'and a failure says why in the picker, not silently');
});

test('#92 the answer really holds backticks (so the old step would have broken it) and parses as JSON', async () => {
  const flows = sampleFlows(REPO);
  assert.ok(flows.length >= 5);
  assert.ok(flows.some((s) => s.yaml.includes('`')), 'an example carries a backtick');
  // the old code’s transform breaks the same text
  assert.throws(() => JSON.parse(JSON.stringify({ samples: flows }).replaceAll('`', '\\`')));
  // the new code’s parse does not
  assert.doesNotThrow(() => JSON.parse(JSON.stringify({ samples: flows })));
  // and over the wire
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-92-'));
  fs.cpSync(path.join(REPO, 'flows'), path.join(root, 'flows'), { recursive: true });
  fs.cpSync(path.join(REPO, 'examples'), path.join(root, 'examples'), { recursive: true });
  const server = createServer({ rootDir: root, scheduler: false });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  try {
    const body = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/samples' }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve(s));
      }).on('error', reject);
    });
    const j = JSON.parse(body);
    assert.ok(j.samples.length >= 5, 'the picker gets every sample');
    assert.ok(j.samples.every((s) => typeof s.yaml === 'string'));
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  }
});

// #92 (员工一号): a failed or empty read is SAID, not silent — and the note logic is
// pure enough to check with a tiny fake DOM
function fakeDoc(ids) {
  const made = {};
  const doc = {
    getElementById: (id) => (made[id] ??= { id, hidden: true, textContent: '', disabled: false, children: [] }),
    createElement: (tag) => ({ tag, hidden: true, textContent: '', disabled: false, addEventListener() {} }),
  };
  for (const id of ids ?? []) doc.getElementById(id);
  return doc;
}
test('#92 the note: a failed read says why and offers 重试; an empty answer says so; a good one says nothing', () => {
  const doc = fakeDoc(['sample-note', 'sample-retry', 'sample']);
  const el = (id) => doc.getElementById(id);
  const render = new Function('document', 'el', (() => {
    const from = page.indexOf('function renderSampleNote(');
    const end = page.indexOf('\n}\n', from) + 3;
    return page.slice(from, end) + '\nreturn renderSampleNote;';
  })())(doc, el);
  render('HTTP 500 E_SAMPLES_UNAVAILABLE', 0);
  assert.match(el('sample-note').textContent, /样例列表读取失败：HTTP 500 E_SAMPLES_UNAVAILABLE/);
  assert.equal(el('sample-retry').hidden, false, '重试 is offered');
  assert.equal(el('sample').disabled, true);
  render(null, 0);
  assert.match(el('sample-note').textContent, /这个项目没有样例/);
  assert.equal(el('sample-retry').hidden, true);
  render(null, 8);
  assert.equal(el('sample-note').hidden, true, 'a good list says nothing');
  assert.equal(el('sample').disabled, false);
});

test('#92 loadBlocks reports a failed /blocks read instead of an empty library', () => {
  const from = page.indexOf('async function loadBlocks(');
  const end = page.indexOf('\n}\n', from) + 3;
  const body = page.slice(from, end);
  assert.match(body, /why = `HTTP \$\{r\.status\}`/, 'a non-ok answer is a reason');
  assert.match(body, /块库读取失败：\$\{why\}/, 'and the palette warns');
});

test('#92 a project root that cannot be read: /samples answers an error that names it, not 200 []', async () => {
  const server = createServer({ rootDir: '/nonexistent/forge-92', scheduler: false });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  try {
    const { status, body } = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/samples' }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
      }).on('error', reject);
    });
    assert.equal(status, 500);
    assert.equal(body.errors[0].code, 'E_SAMPLES_UNAVAILABLE');
    assert.match(body.errors[0].fix.root, /forge-92/);
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  }
});
