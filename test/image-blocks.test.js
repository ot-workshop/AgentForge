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
