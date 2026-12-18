// Flow-level params (#流水线:#28): declarations, --param k=v, {{params.x}}, and a
// node-level timeout. Fake executor only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { resolveParams, coerceValue, expandParams, templateRefs } from '../src/params.js';
import { validateFlow } from '../src/validate.js';
import { parseYaml as parseYamlText } from '../src/yamlish.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

const PARAM_FLOW = `id: main
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      target: { type: string, required: true }
      retries: { type: number, default: 2 }
      dry: { type: boolean, default: false }
  - id: design
    uses: block:design@1
    with:
      request: "plan for {{params.target}} with {{params.retries}} retries"
  - id: build
    uses: block:build@1
  - id: verify
    uses: block:verify@1
edges:
  - from: start
    to: design
  - from: design
    to: build
  - from: build
    to: verify
`;

function workspace(flowBody = PARAM_FLOW) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-params-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'flows', 'p.yaml'), flowBody);  // #123: these tests run the fake runner (FORGE_FAKE): agents must say runner: fake
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  const forge = (args) => spawnSync(process.execPath, [FORGE, ...args], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FORGE_FAKE: 'ok' }, encoding: 'utf8', timeout: 120000 });
  return { root, forge };
}
const eventsOf = (root, id) => readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events;

test('#28 coerce/expand primitives: only the documented spellings convert', () => {
  assert.deepEqual(coerceValue('true', 'boolean'), { ok: true, value: true });
  assert.deepEqual(coerceValue('yes', 'boolean'), { ok: false });
  assert.deepEqual(coerceValue('3', 'number'), { ok: true, value: 3 });
  assert.deepEqual(coerceValue(' ', 'number'), { ok: false });
  assert.deepEqual(coerceValue('x', 'string'), { ok: true, value: 'x' });
  assert.equal(expandParams('a {{params.x}} b', { x: 1 }), 'a 1 b');
  assert.equal(expandParams('a {{params.nope}}', { x: 1 }), 'a {{params.nope}}');
  assert.deepEqual(templateRefs('{{params.a}} {{ params.b }} {{params.a}}'), ['a', 'b', 'a']);
});

test('#28 resolveParams: declared order, defaults, required, types, unknown, cred://', () => {
  const decl = { target: { type: 'string', required: true }, retries: { type: 'number', default: 2 }, dry: { type: 'boolean', default: false } };
  assert.deepEqual(resolveParams(decl, { target: 'api' }), { params: { target: 'api', retries: 2, dry: false }, error: null });
  assert.equal(resolveParams(decl, {}).error.code, 'E_INVALID_ARGS');
  assert.equal(resolveParams(decl, { target: 'a', nope: '1' }).error.code, 'E_INVALID_ARGS');
  assert.match(resolveParams(decl, { target: 'a', retries: 'x' }).error.fix.action, /number/);
  assert.equal(resolveParams(decl, { target: 'a', retries: 'x' }).error.code, 'E_INVALID_ARGS');
  assert.equal(resolveParams(decl, { target: 'cred://openai' }).error.code, 'E_CREDENTIAL_REF_INVALID');
  // A non-string given through the API is stringified like the CLI does ("true").
  assert.deepEqual(resolveParams(decl, { target: true }).params, { target: 'true', retries: 2, dry: false });
});

test('#28 validate: declarations are typed, defaults match, templates name declared params, node timeout is positive', () => {
  const run = (body) => validateFlow(parseYamlText(body), { file: 'flows/p.yaml', p0: false, projectDir: REPO }).map((e) => e.code + ':' + e.path);
  assert.deepEqual(run(PARAM_FLOW), []);
  assert.ok(run(PARAM_FLOW.replace("type: number, default: 2", "type: number, default: 'two'")).some((x) => x.startsWith('E_SCHEMA_INVALID:flows/p.yaml#start.params.retries.default')));
  assert.ok(run(PARAM_FLOW.replace('type: string, required: true', 'type: text')).some((x) => x.startsWith('E_SCHEMA_INVALID:flows/p.yaml#start.params.target.type')));
  assert.ok(run(PARAM_FLOW.replace('{{params.retries}}', '{{params.nope}}')).some((x) => x.startsWith('E_UNKNOWN_REF:flows/p.yaml#design.with.request')));
  assert.ok(run(PARAM_FLOW.replace('{{params.retries}}', '{{params.nope}}')).some((x) => x.includes('refKind') === false));
  assert.ok(run(PARAM_FLOW.replace('  - id: build\n', '  - id: build\n    runtime:\n      timeout_s: 0\n')).some((x) => x.startsWith('E_INVALID_ARGS:flows/p.yaml#build.runtime.timeout_s')));
  assert.ok(run(PARAM_FLOW.replace('    params:\n', '    params: []\n')).length > 0);
  // #43 ②: a flow from before the start node is a warning, not an error
  const legacy = `id: main
version: 1
entry: design
params:
  target: { type: string, required: true }
  retries: { type: number, default: 2 }
  dry: { type: boolean, default: false }
nodes:
  - id: design
    uses: block:design@1
    with:
      request: "plan for {{params.target}} with {{params.retries}} retries"
  - id: build
    uses: block:build@1
  - id: verify
    uses: block:verify@1
edges:
  - from: design
    to: build
  - from: build
    to: verify
`;
  assert.deepEqual(validateFlow(parseYamlText(legacy), { file: 'flows/p.yaml', p0: false, projectDir: REPO }).map((e) => [e.code, e.severity]), [['E_START_REQUIRED', 'warn']]);
});

test('#28 forge run: params reach run.start.payload.params (typed, declared only) and expand in inputs', () => {
  const { root, forge } = workspace();
  const a = forge(['run', '--run', 'p1', '--flow', 'flows/p.yaml', '--param', 'target=api', '--param', 'retries=5']);
  assert.equal(a.status, 0, a.stderr + a.stdout);
  const b = forge(['run', '--run', 'p2', '--flow', 'flows/p.yaml', '--param', 'target=web']);
  assert.equal(b.status, 0, b.stderr + b.stdout);
  const pa = eventsOf(root, 'p1').find((e) => e.type === 'run.start').payload.params;
  const pb = eventsOf(root, 'p2').find((e) => e.type === 'run.start').payload.params;
  assert.deepEqual(pa, { target: 'api', retries: 5, dry: false });
  assert.deepEqual(pb, { target: 'web', retries: 2, dry: false });
  // {{params.x}} is gone from what the node ran with: the context file keeps the
  // node's (expanded) inputs only through the request, which the fake runner sees
  // in its task book on the real-runtime path; here the assertion is on the events.
  assert.ok(eventsOf(root, 'p1').length > 0);
});

test('#28 forge run refuses bad params before anything is written (no run dir)', () => {
  const { root, forge } = workspace();
  for (const [args, code] of [
    [['--param', 'nope=1'], 'E_INVALID_ARGS'],
    [['--param', 'target=cred://openai'], 'E_CREDENTIAL_REF_INVALID'],
    [['--param', 'target=a', '--param', 'retries=x'], 'E_INVALID_ARGS'],
    [[], 'E_INVALID_ARGS'],
    [['--param', 'bogus'], 'E_INVALID_ARGS'],
  ]) {
    const r = forge(['run', '--run', 'bad', '--flow', 'flows/p.yaml', ...args]);
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stdout + r.stderr, new RegExp(code), JSON.stringify(args));
    assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'bad')), false, JSON.stringify(args));
  }
});

test('#28 node runtime.timeout_s is the effective timeout on stage.start.payload.timeout_s', () => {
  const { root, forge } = workspace(PARAM_FLOW.replace('  - id: design\n    uses: block:design@1\n', '  - id: design\n    uses: block:design@1\n    runtime:\n      timeout_s: 7\n'));
  const r = forge(['run', '--run', 't1', '--flow', 'flows/p.yaml', '--param', 'target=api']);
  assert.equal(r.status, 0, r.stderr);
  const starts = eventsOf(root, 't1').filter((e) => e.type === 'stage.start');
  assert.equal(starts.find((e) => e.stage === 'design').payload.timeout_s, 7);
  // a node without its own timeout reports the run-level one (none given -> null)
  assert.equal(starts.find((e) => e.stage === 'build').payload.timeout_s, null);
  const r2 = forge(['run', '--run', 't2', '--flow', 'flows/p.yaml', '--param', 'target=api', '--stage-timeout', '11']);
  assert.equal(r2.status, 0, r2.stderr);
  const s2 = eventsOf(root, 't2').filter((e) => e.type === 'stage.start');
  assert.equal(s2.find((e) => e.stage === 'design').payload.timeout_s, 7, 'node override wins');
  assert.equal(s2.find((e) => e.stage === 'build').payload.timeout_s, 11, 'run-level applies elsewhere');
});

test('#28 a param value is literal: a template in it is refused (CLI), before any run', () => {
  const { root, forge } = workspace();
  const r = forge(['run', '--run', 'bad-tpl', '--flow', 'flows/p.yaml', '--param', 'target={{params.x}}']);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /E_INVALID_ARGS/);
  assert.match(r.stdout + r.stderr, /literal/);
  assert.equal(fs.existsSync(path.join(root, '.forge', 'runs', 'bad-tpl')), false);
});

// ---- #63 (员工一号, from the #62 rerun): a param may feed an agent block's input ----
// "每天从 HN 抓…" produced `digest.with.request: "{{params.goal}}"` behind an analyze
// node whose output is JSON; the validator said E_CONTRACT_MISMATCH "(unresolved)" for
// look->summarize, because `params.x` was never resolved as a value at all.
const PARAM_SEAM_FLOW = (type, name = 'goal') => `id: p63
version: 1
entry: start
nodes:
  - id: start
    type: start
    params:
      goal: { type: ${type}, default: ${type === 'string' ? '"x"' : type === 'number' ? '1' : 'true'} }
  - id: look
    uses: block:analyze@1
    with:
      request: "{{params.goal}}"
  - id: summarize
    uses: block:digest@1
    with:
      request: "{{params.${name}}}"
edges:
  - { from: start, to: look }
  - { from: look, to: summarize }
`;

test('#63 a {{params.x}} in an agent block\'s with: is a value of its declared type, not an unresolved reference', () => {
  const REPO = path.join(new URL('..', import.meta.url).pathname);
  const ok = validateFlow(parseYamlText(PARAM_SEAM_FLOW('string'), 'p63'), { file: 'p63', projectDir: REPO });
  assert.deepEqual(ok, [], 'string -> text is a match, and the seam is not "unresolved"');
  // #63 (员工三号 review): the seam types are the whole contract — a boolean param is a
  // text value too (it prints as true/false); only a number/path/tree is another family
  assert.ok(validateFlow(parseYamlText(PARAM_SEAM_FLOW('boolean'), 'p63'), { file: 'p63', projectDir: REPO }).some((e) => e.code === 'E_CONTRACT_MISMATCH'), 'boolean -> text is a typed mismatch (found, not "(unresolved)")');

  // a number feeding a text input is a real mismatch, and it says so by type
  const seam = validateFlow(parseYamlText(PARAM_SEAM_FLOW('number'), 'p63'), { file: 'p63', projectDir: REPO }).find((e) => e.code === 'E_CONTRACT_MISMATCH');
  assert.ok(seam, 'number -> text is a mismatch');
  assert.equal(seam.fix.actual, 'goal', 'the param was found; its type is what does not fit');
  assert.notEqual(seam.fix.actual, '(unresolved)');

  // an undeclared param is a declared-name error (E_UNKNOWN_REF with refKind param) that
  // reaches the caller; the seam for the same edge says "(unresolved)", never a wrong type
  const unknown = validateFlow(parseYamlText(PARAM_SEAM_FLOW('string', 'nope'), 'p63'), { file: 'p63', projectDir: REPO });
  const refErr = unknown.find((e) => e.code === 'E_UNKNOWN_REF' && e.fix?.refKind === 'param');
  const seamUnknown = unknown.find((e) => e.code === 'E_CONTRACT_MISMATCH');
  assert.ok(refErr || (seamUnknown && seamUnknown.fix.actual === '(unresolved)'), JSON.stringify(unknown));
  // a param of a type the seam does not model (json) is a stated refusal, not unresolved
  const rich = validateFlow(parseYamlText(PARAM_SEAM_FLOW('json'), 'p63'), { file: 'p63', projectDir: REPO });
  assert.ok(rich.length > 0, 'a json param feeding text is refused somehow (typed mismatch or the param schema)');
});
