// #86 (员工一号's test with the butler): the flow it generated for 「写提示词 → 画图」 put
// the drawing prompt on the prompt node as `with: {prompt: …}` — the image-prompt block's
// input is `request` — and left `full_permissions` off, so a real drawing node could
// never write its page. The rule text says both; and the block list this checkout's
// context carries names every block the server offers (generated before the drawing
// blocks, it had gone stale — a flow maker read a list the API did not match).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homerContextDoc } from '../src/homer.js';

const REPO = new URL('..', import.meta.url).pathname;
const PROMPT = fs.readFileSync(new URL('../prompts/homer-pipeline.md', import.meta.url), 'utf8');

test('#86 the generation rules: a with key is the block\'s own input name, and a file-writing step gets full permissions', () => {
  assert.match(PROMPT, /spelled EXACTLY as the list spells it/);
  assert.match(PROMPT, /writing `prompt:` to a block whose input is `request:`/, 'the exact mistake is named');
  assert.match(PROMPT, /every agent node that writes a file gets `runtime: \{ full_permissions: true \}`/);
  assert.match(PROMPT, /the "write a prompt" agent AND the "draw" agent\s+both get it/);
  assert.match(PROMPT, /Say it on the node, not\s+in the block/);
});

test('#102 the generation rules: read the whole request, keep what the person asked for in with:', () => {
  assert.match(PROMPT, /Read the whole request first — do not drop what the person asked for/);
  assert.match(PROMPT, /in the person's\s+own words/);
  assert.match(PROMPT, /`request: "一只\{\{params\.animal\}\}骑脚踏车"`/);
  assert.match(PROMPT, /never\s+reduce it to `request: "\{\{params\.animal\}\}"`/);
  assert.match(PROMPT, /a scene or style\s+you leave out of `with:` is gone from every run/);
  // and the rule reaches both prompts (the box and the chat's flow path)
  const homer = fs.readFileSync(new URL('../src/homer.js', import.meta.url), 'utf8');
  assert.match(homer, /maker\.split\(['"]\$VERSION['"]\)/, 'the chat flow prompt reuses the maker rules');
});

test('#86 the context a generation call carries names every block this server offers, even added after it was generated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-86-'));
  for (const d of ['blocks', 'agents', 'roles', 'prompts']) fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), fs.readFileSync(path.join(REPO, 'README.md'), 'utf8'));
  // a context generated before the drawing blocks existed
  const stale = homerContextDoc(root).replace(/^- `block:image-(prompt|draw)@1`.*\n/gm, '');
  fs.writeFileSync(path.join(root, 'prompts', 'homer-context.md'), stale);
  const doc = homerContextDoc(root);
  assert.match(doc, /`block:image-prompt@1`.*输入：request:text\(必填\)/);
  assert.match(doc, /`block:image-draw@1`.*输出：page:file/);
  const rows = (doc.match(/^- `block:[^`]+`/gm) ?? []).length;
  assert.equal(Number(/## 块（[^）]*共 (\d+) 个）/.exec(doc)[1]), rows, 'the count is the rows named');
  // the checked-in file is what the server serves: it is current for this checkout
  assert.equal(fs.readFileSync(path.join(REPO, 'prompts', 'homer-context.md'), 'utf8'), homerContextDoc(REPO));
});
