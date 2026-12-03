// #48: a plain node's `with:` may name an agent node's DECLARED output.
// 员工一号 6d19b0f9: after #47 made web-digest's `check` a script with
// `with: { plan: "{{analyze.plan}}" }`, every run refused it with
// E_UNBOUND_INPUT check#with — the plan's binding only looked at the target's
// declared inputs, while the run itself binds `analyze.plan` (a block output) fine.
// No model, no network: an analyse stand-in writes plan.json like an agent's
// structured output, and the script under test is the template's own check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');
const CHECK = path.join('examples', 'web-digest', 'scripts', 'check-plan.mjs');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plain-with-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(REPO, 'examples', 'web-digest'), path.join(root, 'examples', 'web-digest'), { recursive: true });
  fs.mkdirSync(path.join(root, 'flows'));
  // a second script step: it records the inputs it was handed, so the test can see
  // that `{{analyze.plan}}` arrived as the plan value, not as a template string
  fs.writeFileSync(path.join(root, 'after.mjs'), "import fs from 'node:fs';\nfs.writeFileSync('passed.json', process.env.FORGE_SCRIPT_INPUTS);\n");
  return root;
}
const run = (root, id) => spawnSync(process.execPath, [FORGE, 'run', '--run', id, '--flow', 'flows/main.yaml'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
const events = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;

// `analyze` uses the real analyze block (so its `plan` is a block output), but its
// product comes from a script standing in for the agent: plan.json.
const FLOW = `id: plain-with
version: 1
entry: start
nodes:
  - id: start
    type: start
  - id: analyze
    uses: block:analyze@1
    runtime: { runner: fake }
    with: { request: "find a feed" }
  - id: check
    type: script
    run: node $PROJECT/${CHECK.replace(/\\/g, '/')}
    with: { plan: "{{analyze.plan}}" }
  - id: after
    type: script
    run: node $PROJECT/after.mjs
    with: { seen: "{{analyze.plan}}" }
    outputs: { passed: { type: json } }
edges:
  - from: start
    to: analyze
  - from: analyze
    to: check
  - from: check
    to: after
`;

function fakeAnalyze(root, plan) {
  // opencode's `--format json` dialect: one text event per line, the last one is the
  // product line (the #46 contract). The plan travels in a file, not in the script.
  const f = path.join(root, 'fake-analyze.sh');
  fs.writeFileSync(path.join(root, 'fake-plan.json'), JSON.stringify({ outputs: { plan } }));
  fs.writeFileSync(f, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake-analyze 1.0"; exit 0; fi
cat > /dev/null
printf '# plan\\n' > plan.md
node -e 'process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "done" } }) + "\\n")'
node -e 'const p = require("fs").readFileSync(process.argv[1], "utf8"); process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: p } }) + "\\n")' '${path.join(root, 'fake-plan.json')}'
`, { mode: 0o755 });
  return f;
}

test('#48 a script\'s `with: {{analyze.plan}}` takes the agent node\'s block output (was E_UNBOUND_INPUT)', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), FLOW);
  const plan = { kind: 'feed', allowed_host: 'news.example', feed_url: 'https://news.example/feed.xml', fields: ['title'] };
  const bin = fakeAnalyze(root, plan);
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'ok1', '--flow', 'flows/main.yaml', '--runtime', 'analyze', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = events(root, 'ok1');
  assert.deepEqual(evs.filter((e) => e.type === 'stage.start').map((e) => e.stage), ['analyze', 'check', 'after']);
  assert.equal(evs.find((e) => e.type === 'stage.end' && e.stage === 'check').payload.status, 'ok');
  const seen = fs.readFileSync(path.join(root, '.forge', 'runs', 'ok1', 'node', 'after@1', 'passed.json'), 'utf8');
  assert.deepEqual(JSON.parse(seen).seen, plan, 'the script got the plan value itself');
});

test('#48 a `with:` naming an output the agent node does not declare is still refused', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'flows', 'main.yaml'), FLOW.replace('{{analyze.plan}}', '{{analyze.items_that_do_not_exist}}'));
  const plan = { kind: 'feed', allowed_host: 'news.example', feed_url: 'https://news.example/feed.xml', fields: ['title'] };
  const bin = fakeAnalyze(root, plan);
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'bad1', '--flow', 'flows/main.yaml', '--runtime', 'analyze', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 1);
  const end = events(root, 'bad1').at(-1);
  assert.equal(end.type, 'run.end');
  assert.equal(end.payload.status, 'failed');
  assert.ok(['E_UNBOUND_INPUT', 'E_CONTRACT_MISMATCH'].includes(end.payload.code), `got ${end.payload.code}`);
  // bound at run time, so the refusal comes from the check step itself, before it
  // starts a process (#48: the static checker accepts a declared output; the run
  // refuses one that was declared but never produced).
  assert.equal(end.payload.stage, 'check');
  assert.ok(!events(root, 'bad1').some((e) => e.type === 'stage.start' && e.stage === 'after'), 'nothing downstream ran');
});
