// #77 (shangxinha's step 1): two drawing blocks — writing a drawing prompt (text out)
// and drawing from a prompt (a single-file page) — plus their agent and role.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { parseYaml } from '../src/yamlish.js';
import { validateFlow } from '../src/validate.js';
import { scanBlocks } from '../src/canvas-api.js';
import { createServer } from '../src/serve.js';
import { readEvents } from '../src/eventlog.js';
import { structuredOutputContract } from '../src/runtime/design.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

const FLOW = `id: draw
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      goal: { type: string, default: "一只戴草帽的橘猫在向日葵田里" }
  - id: prompt
    uses: block:image-prompt@1
    with:
      request: "{{params.goal}}"
  - id: draw
    uses: block:image-draw@1
    with:
      prompt: "{{prompt.prompt}}"
  - id: collect
    type: archive
    include: ["**/*.html"]
edges:
  - { id: e1, from: start, to: prompt }
  - { id: e2, from: prompt, to: draw }
  - { id: e3, from: draw, to: collect }
`;

const readBlock = (id) => parseYaml(fs.readFileSync(path.join(REPO, 'blocks', id, 'v1.yaml'), 'utf8'), `${id}/v1.yaml`);

test('#77 the two blocks: a prompt (text out) and a drawing (a file out), one agent each way round', () => {
  const p = readBlock('image-prompt');
  assert.equal(p.id, 'image-prompt');
  assert.equal(p.title, '写绘画提示词');
  assert.deepEqual(p.inputs, { request: { type: 'text' }, style: { type: 'text', required: false } });
  assert.deepEqual(p.outputs, { prompt: { type: 'text' } }, 'a TEXT, not a tree: the drawing step reads it');
  const d = readBlock('image-draw');
  assert.equal(d.id, 'image-draw');
  assert.equal(d.title, '按提示词画图');
  assert.deepEqual(d.inputs, { prompt: { type: 'text' } });
  assert.deepEqual(d.outputs, { page: { type: 'file' } });
  // one agent for both, and its role exists with a mission and criteria
  assert.equal(p.agent, 'illustrator@1');
  assert.equal(d.agent, 'illustrator@1');
  const spec = parseYaml(fs.readFileSync(path.join(REPO, 'agents', 'illustrator.yaml'), 'utf8'), 'agents/illustrator.yaml');
  assert.equal(spec.name, 'illustrator');
  assert.equal(spec.responsibility, 'illustrator');
  const role = parseYaml(fs.readFileSync(path.join(REPO, 'roles', 'illustrator.yaml'), 'utf8'), 'roles/illustrator.yaml');
  assert.equal(role.id, 'illustrator');
  assert.ok(typeof role.mission === 'string' && role.mission.length > 0);
  assert.ok(Array.isArray(role.criteria) && role.criteria.length >= 2, 'one criterion for each job');
  assert.ok(role.may.includes('write_file'));
  assert.ok(role.may_not.includes('modify_checks'));
  // the drawing prompt says what a drawing product is (checked in the role text too)
  assert.ok(role.criteria.some((c) => /单文件 html/.test(c) && /SVG/.test(c) && /离线/.test(c)));
});

test('#77 a minimal flow using both blocks validates with no errors (start → image-prompt → image-draw → archive)', () => {
  const doc = parseYaml(FLOW, 'flows/draw.yaml');
  const errs = validateFlow(doc, { file: 'flows/draw.yaml', p0: true, projectDir: REPO });
  assert.deepEqual(errs.filter((e) => e.severity === 'block'), [], JSON.stringify(errs));
  // a project copy: `forge validate` from the CLI says the same
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-image-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'roles', 'checks', 'flows', 'package.json', 'fixtures', 'prompts']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'draw.yaml'), FLOW);
  const r = spawnSync(process.execPath, [FORGE, 'validate', 'flows/draw.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.errors.filter((e) => e.severity === 'block'), [], JSON.stringify(out.errors));
});

test('#77 the blocks reach the canvas library and the butler material (both generated from blocks/)', async () => {
  const scan = scanBlocks(REPO);
  assert.deepEqual(scan.warnings, []);
  for (const id of ['image-prompt', 'image-draw']) {
    const b = scan.blocks.find((x) => x.id === id);
    assert.ok(b, `${id} in scanBlocks`);
    assert.ok(b.title);
  }
  // the block inventory in the butler's material names both, with their inputs/outputs
  const doc = fs.readFileSync(path.join(REPO, 'prompts', 'homer-context.md'), 'utf8');
  assert.match(doc, /`block:image-prompt@1`（写绘画提示词） · agent illustrator@1 · 输入：request:text\(必填\)、style:text\(可省\) · 输出：prompt:text/);
  assert.match(doc, /`block:image-draw@1`（按提示词画图） · agent illustrator@1 · 输入：prompt:text\(必填\) · 输出：page:file/);
  // and `/blocks` serves them
  const server = createServer({ rootDir: REPO, scheduler: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const body = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: '/blocks' }, (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve(JSON.parse(t)));
      }).on('error', reject);
    });
    assert.ok(body.blocks.some((b) => b.ref === 'block:image-prompt@1' && b.title));
    assert.ok(body.blocks.some((b) => b.ref === 'block:image-draw@1' && b.title));
  } finally {
    server.close();
  }
});

// #81 (shangxinha: 「不是真实图片，画出 svg 的 html 也做不到吗？」; 员工一号's check of
// 78-real-9): the drawn page must show the picture when the HTML file opens ALONE —
// 78-real-9's page.html pointed at `cat-moon.svg` beside it, so the records page showed
// an empty frame. The block now asks for one self-contained file, and the node refuses
// to hand on a page whose picture is not in it.
test('#81 the drawing block asks for one self-contained page (no external file to open beside it)', () => {
  const block = fs.readFileSync(path.join(REPO, 'blocks', 'image-draw', 'v1.yaml'), 'utf8');
  assert.match(block, /single[ -]file|self-contained|inline/i, 'the block says the page is one file');
  const { v } = { v: block };
  const schema = JSON.parse(fs.readFileSync(path.join(REPO, 'blocks', 'image-draw', 'schema.json'), 'utf8'));
  assert.ok(Array.isArray(schema['x-contract']) && schema['x-contract'].some((l) => /inline|self-contained|<svg/i.test(l)), JSON.stringify(schema));
  const contract = structuredOutputContract({ stage: 'draw', project_dir: REPO, doc: { nodes: [{ id: 'draw', uses: 'block:image-draw@1' }] } });
  assert.ok(contract.contract.some((l) => /inline/i.test(l)), 'the model reads the rule in its answer contract');
  void v;
});

test('#81 a page that only points at a file beside it fails; an inlined one passes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-81-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'draw.yaml'), FLOW.replace(/\n  - id: collect/, '\n  - id: collect'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-81-bin-'));
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}');
  const bin = path.join(binDir, 'fake.js');
  // opencode's dialect; the draw node writes the page this test asks for
  const NL = String.fromCharCode(92) + 'n';
  const q = String.fromCharCode(92) + '"';
  const script = [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('fake 1.0'); process.exit(0); }",
    "const fs = require('fs');",
    "const book = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');",
    'const isDraw = /blocks\\/image-draw\\//.test(book);',
    "fs.writeFileSync('plan.md', '# plan" + NL + "');",
    'const say = (text) => console.log(JSON.stringify({ type: "text", part: { text } }));',
    'if (!isDraw) { say("a cat" + String.fromCharCode(10) + JSON.stringify({ outputs: { prompt: "a cat in a hat" } })); process.exit(0); }',
    'if (process.env.DRAW_MODE === "inline") {',
    '  fs.writeFileSync("page.html", "<!DOCTYPE html><html><body><svg viewBox=" + ' + JSON.stringify(q + '0 0 10 10' + q) + ' + "><circle cx=" + ' + JSON.stringify(q + '5' + q) + ' + " cy=" + ' + JSON.stringify(q + '5' + q) + ' + " r=" + ' + JSON.stringify(q + '4' + q) + ' + "/></svg></body></html>");',
    '} else {',
    '  fs.writeFileSync("cat.svg", "<svg/>");',
    '  fs.writeFileSync("page.html", "<!DOCTYPE html><html><body><img src=" + ' + JSON.stringify(q + 'cat.svg' + q) + ' + "/></body></html>");',
    '}',
    'say("drew" + String.fromCharCode(10) + JSON.stringify({ outputs: { page: "page.html" } }));',
    '',
  ].join(String.fromCharCode(10));
  fs.writeFileSync(bin, script, { mode: 0o755 });
  for (const n of ['opencode', 'claude', 'codex']) fs.symlinkSync(bin, path.join(binDir, n));
  const run = (id, mode) => spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/draw.yaml', '--runtime', 'prompt', '--runtime-bin', bin, '--max-runtime-calls', '2'], {
    cwd: root,
    env: { PATH: `${binDir}${path.delimiter}/usr/local/bin:/usr/bin:/bin`, HOME: root, FORGE_ROOT: root, FORGE_ALLOW_RUN: '1', FORGE_CACHE_DIR: path.join(root, '.forge-cache'), DRAW_MODE: mode },
    encoding: 'utf8',
    timeout: 60000,
  });
  const end = (id, stage) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events.find((e) => e.type === 'stage.end' && e.stage === stage);
  // the draw node runs its own program (write files), as the live run's runtime has
  // `full_permissions`; otherwise it goes through the fake runner as before #79
  const flowFile = path.join(root, 'flows', 'draw.yaml');
  fs.writeFileSync(flowFile, fs.readFileSync(flowFile, 'utf8').replace('    uses: block:image-draw@1', '    uses: block:image-draw@1\n    runtime: { executor: opencode }'));
  const bad = run('ext', 'external');
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  const de = end('ext', 'draw');
  assert.equal(de.payload.status, 'failed');
  assert.match(JSON.stringify(de.payload.error?.fix ?? ''), /page\.html|inline|inline|<svg/i);
  const good = run('inl', 'inline');
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.equal(end('inl', 'draw').payload.status, 'ok');
});
