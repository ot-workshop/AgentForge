// #43 ①: a block may carry a display name (`title:` in blocks/<id>/v<n>.yaml). The
// canvas shows it in the library and on a node; the id and the `block:<id>@<n>` ref
// never change, and the YAML never learns about the name.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanBlocks } from '../src/canvas-api.js';
import { buildBlocks } from '../tools/canvas-sync.mjs';
import { parseFlow, exportFlow } from '../ui/flow-yaml.js';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('#43 ① every repository block has a Chinese title; the id and ref are unchanged', () => {
  const { blocks } = scanBlocks(ROOT);
  assert.ok(blocks.length >= 11);
  for (const b of blocks) {
    assert.equal(b.ref, `block:${b.id}@${b.version}`, b.id);
    assert.ok(b.title && /[\u4e00-\u9fff]/.test(b.title), `${b.id} has a Chinese title (got ${JSON.stringify(b.title)})`);
    // the file's own id/version still match the directory: a title neither replaces
    // nor renames anything
    const yaml = read(`blocks/${b.id}/v${b.version}.yaml`);
    assert.match(yaml, new RegExp(`^id: ${b.id}$`, 'm'));
    assert.match(yaml, /^title: .+$/m);
  }
  const named = Object.fromEntries(blocks.map((b) => [b.id, b.title]));
  assert.equal(named.design, '需求拆解');
  assert.equal(named.build, '编码实现');
  assert.equal(named.verify, '检查验证');
  assert.equal(named.analyze, '分析站点');
  assert.equal(named.digest, '写摘要');
});

test('#43 ① a block without a title falls back to its id; the browser copy carries the titles', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'blocks-notitle-'));
  try {
    fs.mkdirSync(path.join(dir, 'blocks', 'plain'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'blocks', 'plain', 'v1.yaml'), 'id: plain\nversion: 1\nagent: a@1\ninputs: {}\noutputs: {}\nchecks: []\n');
    const [b] = scanBlocks(dir).blocks;
    assert.equal(b.id, 'plain');
    assert.equal(b.title, null, 'the page falls back to the id');
    assert.deepEqual(JSON.parse(read('ui/blocks.json')), buildBlocks());
    const shipped = JSON.parse(read('ui/blocks.json')).blocks;
    for (const s of shipped) assert.ok(s.title || s.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#43 ① a flow keeps its block refs through open → export: the title is presentation only', () => {
  for (const f of ['flows/main.yaml', 'examples/web-digest/flows/web-digest.yaml', 'examples/daily-news/flows/daily.yaml']) {
    const text = read(f);
    const out = exportFlow(parseFlow(text));
    // the flow's own `site_title` param and node inputs are its content; what must
    // not appear is a block's display name on a node
    assert.deepEqual(parseFlow(out).nodes.map((n) => n.extra?.title ?? null), parseFlow(text).nodes.map((n) => n.extra?.title ?? null), f);
    assert.deepEqual(parseFlow(out).nodes.map((n) => n.uses), parseFlow(text).nodes.map((n) => n.uses), f);
  }
});
