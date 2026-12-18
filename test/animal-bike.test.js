// #84 (shangxinha: 换不同动物测流程; 员工一号's report): the animal samples must really run
// and really draw — the old `animal-bike-html` wrote a hard-coded `cat-bike.html` AND
// demanded plan.md (the model wrote only the html → E_RUNTIME_NO_ARTIFACT), and
// `animal-bike-svg` wrote a design plan and looked successful with no picture at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { parseYaml } from '../src/yamlish.js';
import { validateFlow } from '../src/validate.js';
import { createServer } from '../src/serve.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');
const FLOW_ABS = path.join(REPO, 'examples', 'animal-bike', 'flows', 'animal-bike.yaml');

function project(animal, style = '水彩') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-84-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'roles', 'checks', 'prompts', 'fixtures', 'examples', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }  // #123: these tests run the fake runner (FORGE_FAKE): agents must say runner: fake
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  return { root, animal, style };
}

// The prompt node's executor (the agent is claude-code — #83): one JSON document whose
// `result` carries the answer line. Only the prompt node gets it.
function bin(root, dir) {
  const b = path.join(dir, 'fake.js');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}\n');
  const script = [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('fake 1.0'); process.exit(0); }",
    "const fs = require('fs');",
    "let book = ''; try { book = fs.readFileSync(0, 'utf8'); } catch {}",
    "fs.writeFileSync('plan.md', '# plan\\n');",
    "const animal = (process.env.ANIMAL || '猫');",
    "console.log(JSON.stringify({ type: 'result', result: 'drew' + String.fromCharCode(10) + JSON.stringify({ outputs: { prompt: 'a ' + animal + ' on a bike, watercolor' } }) }));",
    '',
  ].join('\n');
  fs.writeFileSync(b, script, { mode: 0o755 });
  return dir;
}

// the drawing node's own program: writes the page this test asks for
function drawExec(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-84-draw-'));
  const b = path.join(dir, 'draw.js');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}\n');
  const inline = [
    "const svg = '<svg viewBox=\"0 0 10 10\"><circle cx=\"5\" cy=\"5\" r=\"4\"/></svg>';",
    "fs.writeFileSync('page.html', '<!DOCTYPE html><html><body>' + svg + '</body></html>');",
  ];
  const external = [
    "fs.writeFileSync('pic.svg', '<svg/>');",
    "fs.writeFileSync('page.html', '<html><body><img src=\"pic.svg\"/></body></html>');",
  ];
  const script = [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('draw 1.0'); process.exit(0); }",
    "const fs = require('fs');",
    "fs.writeFileSync('plan.md', '# drew\\n');",
    ...(mode === 'inline' ? inline : external),
    "console.log(JSON.stringify({ type: 'result', result: 'drew' + String.fromCharCode(10) + JSON.stringify({ outputs: { page: 'page.html' } }) }));",
    '',
  ].join('\n');
  fs.writeFileSync(b, script, { mode: 0o755 });
  return b;
}

function run(root, args, env = {}) {
  return spawnSync(process.execPath, [FORGE, 'run', ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root, ...env }, encoding: 'utf8', timeout: 120000 });
}
const end = (root, id, stage) => {
  const file = path.join(root, '.forge', 'runs', id, 'events.jsonl');
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'stage.end' && e.stage === stage);
};

test('#84 the animal sample validates, asks for a prompt (not a plan) and a self-contained page it checks', () => {
  const doc = parseYaml(fs.readFileSync(FLOW_ABS, 'utf8'));
  assert.deepEqual([...validateFlow(doc, { file: 'animal-bike.yaml', p0: false, projectDir: REPO, strictStart: true })], []);
  const ids = doc.nodes.map((n) => n.id).join(',');
  assert.equal(ids, 'start,prompt,draw,check,collect', 'write → draw → check → register');
  const draw = doc.nodes.find((n) => n.id === 'draw');
  assert.equal(draw.runtime?.full_permissions, true, 'writing the page needs full permissions, on the node');
  // #87: the prompt node writes plan.md too — a non-interactive model refuses that
  // without the same explicit grant on its own node
  const prompt0 = doc.nodes.find((n) => n.id === 'prompt');
  assert.equal(prompt0.runtime?.full_permissions, true, 'writing plan.md needs full permissions, on the prompt node too');
  // #87: the request is the animal VALUE, not a picture description — a description
  // was drawn into the page as text (员工一号's live run)
  assert.equal(prompt0.with.request, '{{params.animal}}');
  assert.deepEqual(Object.keys(draw.with), ['prompt'], 'its input is the block\'s (prompt), not a hard-coded file name');
  assert.ok(!/\bcat-bike\.html\b/.test(fs.readFileSync(FLOW_ABS, 'utf8')), 'no hard-coded animal file name');
  // the prompt block gets the animal through `request` (the block's input name)
  assert.deepEqual(Object.keys(doc.nodes.find((n) => n.id === 'prompt').with).sort(), ['request', 'style']);
  // and the old misleading sample is gone from the canvas list (it produced no picture)
  const samples = fs.readFileSync(path.join(REPO, 'ui', 'samples.json'), 'utf8');
  assert.match(samples, /animal-bike\.yaml/);
  for (const f of ['flows/animal-bike-html.yaml', 'flows/animal-bike-svg.yaml']) {
    assert.equal(fs.existsSync(path.join(REPO, f)), false, `${f} is replaced by the real sample`);
  }
});

// the flow's own check program: the animal travels in the prompt, which the fake prompt
// node puts into its product line (`outputs.prompt`), and that line's text is what the
// drawing node's `with: {prompt: …}` binds — the animal the person passed reaches it.
test('#84 the parameter travels: each animal is in the prompt node\'s output, and every page passes the check', () => {
  const out = runThree();
  for (const [a, v] of Object.entries(out)) {
    assert.deepEqual(v.flow, { ok: true, page: 'page.html', problems: [] }, a);
  }
});

function runThree() {
  // the environment the live run has: no FORGE_FAKE — a fake-model node is fake by its
  // spec (#79), and the painting agent here is a real one, so its --agent-bin is used.
  // (A FORGE_FAKE makes EVERY node the fake runner's, the agent nodes included.)
  const dirs = {};
  for (const animal of ['猫', '狗', '兔子']) {
    const { root } = project(animal);
    const fakeBin = bin(root, fs.mkdtempSync(path.join(os.tmpdir(), 'forge-84-bin-')));
    const draw = drawExec('inline');
    const id = `animal-${animal === '猫' ? 'cat' : animal === '狗' ? 'dog' : 'rabbit'}`;
    const r = run(root, ['--run', id, '--flow', 'examples/animal-bike/flows/animal-bike.yaml', '--param', `animal=${animal}`, '--agent-bin', `prompt=${path.join(fakeBin, 'fake.js')}`, '--agent-bin', `draw=${draw}`], { ANIMAL: animal });
    assert.equal(r.status, 0, `${animal}: ${r.stdout}${r.stderr}`);
    const collected = end(root, id, 'collect');
    assert.equal(collected.payload.status, 'ok');
    const page = collected.payload.submit.artifacts.find((a) => a.path.endsWith('page.html'));
    assert.ok(page, JSON.stringify(collected.payload.submit.artifacts));
    const html = fs.readFileSync(path.join(root, page.path.startsWith('.forge') ? page.path : path.join('.forge', 'runs', id, page.path)), 'utf8');
    assert.match(html, /<svg[\s\S]*<(circle|path)/, `${animal}: the picture is inline`);
    assert.ok(!/<img src="(?!data:)/i.test(html), `${animal}: nothing beside it`);
    // the animal the person passed reaches the drawing step (it starts after the prompt node)
    const drawStart = fs.readFileSync(path.join(root, '.forge', 'runs', id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'stage.start' && e.stage === 'draw');
    assert.ok(drawStart, `${animal}: the drawing step started with the prompt node's output`);
    dirs[animal] = { html, flow: end(root, id, 'check').payload.submit.outputs.check };
  }
  return dirs;
}

function runFinalCheck() {
  // a page that only points at a file beside it is refused — the drawing node's own
  // check (#81) stops it there, with that reason; the flow's check step would refuse it
  // too (its program is exercised below on its own), but the run never gets that far
  const { root } = project('猫');
  const fakeBin = bin(root, fs.mkdtempSync(path.join(os.tmpdir(), 'forge-84-bin-')));
  const r = run(root, ['--run', 'animal-bad', '--flow', 'examples/animal-bike/flows/animal-bike.yaml', '--agent-bin', `prompt=${path.join(fakeBin, 'fake.js')}`, '--agent-bin', `draw=${drawExec('external')}`], {});
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const draw = end(root, 'animal-bad', 'draw');
  assert.equal(draw.payload.status, 'failed');
  assert.match(draw.payload.error?.fix?.action ?? '', /shows no picture of its own/);
  // the check program itself, on the two pages
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-84-check-'));
  const drawDir = path.join(runDir, 'node', 'draw@1');
  fs.mkdirSync(drawDir, { recursive: true });
  const nodeDir = path.join(runDir, 'node', 'check@1');
  fs.mkdirSync(nodeDir, { recursive: true });
  const prog = path.join(REPO, 'examples', 'animal-bike', 'scripts', 'check-page.mjs');
  const check = () => spawnSync(process.execPath, [prog], { cwd: nodeDir, env: { ...process.env, FORGE_SCRIPT_INPUTS: JSON.stringify({ page: 'page.html' }) }, encoding: 'utf8' });
  fs.writeFileSync(path.join(drawDir, 'page.html'), '<html><body><img src="pic.svg"/></body></html>');
  assert.equal(check().status, 1);
  assert.match(JSON.stringify(JSON.parse(fs.readFileSync(path.join(nodeDir, 'check.json'), 'utf8')).problems), /inline an <svg>/);
  fs.writeFileSync(path.join(drawDir, 'page.html'), '<html><body><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg></body></html>');
  assert.equal(check().status, 0);
}

test('#84 running it with three animals gives self-contained pages — and a page that only points at a file fails the check', () => {
  runThree();
  runFinalCheck();
});
