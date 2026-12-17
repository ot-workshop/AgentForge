// #46: an agent node's structured outputs are asked for, and checked, field by field.
// The block's `outputs` (its `json` ones) become one JSON schema; a block's own
// `schema.json` extends it; the prompt's `$OUTPUT_SCHEMA` slot carries it after the
// fixed prefix; a product line or a Submit that does not fit it is refused with the
// paths of every wrong field.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { validate, unknownKeywords, problemsText, missingRequired } from '../src/runtime/schema.js';
import { structuredOutputContract, schemaPrompt, checkSubmit } from '../src/runtime/design.js';
import { fixedPrefix, buildRuntimePrompt } from '../src/runtime/prefix.js';
import { readEvents } from '../src/eventlog.js';

const ROOT = new URL('..', import.meta.url).pathname;

test('#46 the schema checker: every keyword we write, both ways, and the rest ignored', () => {
  const none = (s, v) => validate(s, v);
  const one = (s, v, i = 0) => validate(s, v)[i]?.path;
  // type
  assert.deepEqual(none({ type: 'string' }, 'a'), []);
  assert.equal(one({ type: 'string' }, 1), '(value)');
  assert.deepEqual(none({ type: ['string', 'null'] }, null), []);
  assert.deepEqual(none({ type: 'integer' }, 3), []);
  assert.equal(one({ type: 'integer' }, 3.5), '(value)');
  assert.deepEqual(none({ type: 'array' }, []), []);
  assert.deepEqual(none({ type: 'object' }, {}), []);
  // required / properties / additionalProperties
  const obj = { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string' }, b: { type: 'number' } } };
  assert.deepEqual(none(obj, { a: 'x' }), []);
  assert.equal(one(obj, {}), 'a');
  assert.equal(one(obj, { a: 'x', c: 1 }), 'c');
  assert.equal(one(obj, { a: 1 }), 'a');
  // enum / const
  assert.deepEqual(none({ enum: ['a', 1] }, 1), []);
  assert.equal(one({ enum: ['a', 1] }, 'b'), '(value)');
  assert.deepEqual(none({ const: { a: 1 } }, { a: 1 }), []);
  assert.equal(one({ const: { a: 1 } }, { a: 2 }), '(value)');
  // string lengths + pattern
  assert.deepEqual(none({ type: 'string', minLength: 2, maxLength: 3 }, 'ab'), []);
  assert.equal(one({ type: 'string', minLength: 2 }, 'a'), '(value)');
  assert.equal(one({ type: 'string', maxLength: 2 }, 'abc'), '(value)');
  assert.deepEqual(none({ type: 'string', pattern: '^[a-z]+$' }, 'ab'), []);
  assert.equal(one({ type: 'string', pattern: '^[a-z]+$' }, 'A'), '(value)');
  // numbers
  assert.deepEqual(none({ type: 'number', minimum: 1, maximum: 3 }, 2), []);
  assert.equal(one({ type: 'number', minimum: 1 }, 0), '(value)');
  assert.equal(one({ type: 'number', maximum: 1 }, 2), '(value)');
  // arrays
  const arr = { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } };
  assert.deepEqual(none(arr, ['a']), []);
  assert.equal(one(arr, []), '(value)');
  assert.equal(one(arr, ['a', 'b', 'c']), '(value)');
  assert.equal(one(arr, ['a', 1]), '[1]');
  // combinators
  assert.deepEqual(none({ anyOf: [{ type: 'string' }, { type: 'number' }] }, 1), []);
  assert.equal(one({ anyOf: [{ type: 'string' }] }, 1), '(value)');
  assert.deepEqual(none({ not: { type: 'string' } }, 1), []);
  assert.equal(one({ not: { type: 'string' } }, 'a'), '(value)');
  assert.deepEqual(none({ allOf: [{ type: 'string' }, { minLength: 2 }] }, 'ab'), []);
  assert.equal(one({ allOf: [{ type: 'string' }, { minLength: 2 }] }, 'a'), '(value)');
  // an unknown keyword is ignored, never a failure
  assert.deepEqual(none({ type: 'string', 'x-whatever': 1 }, 'a'), []);
  // every wrong field is named, at its path
  const many = validate({ type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } } }, { a: 1, b: 'x' });
  assert.deepEqual(many.map((p) => p.path).sort(), ['a', 'b']);
  assert.match(problemsText(many), /a: is integer, not string; b: is string, not number/);
  // a required json output with no object behind it is named by the caller's check
  assert.deepEqual(missingRequired({ required: ['plan'] }, {}).map((p) => p.path), ['plan']);
});

test('#46 the repository\'s hand-written block schemas use only known keywords (a typo fails the test)', () => {
  const dir = path.join(ROOT, 'blocks');
  for (const id of fs.readdirSync(dir)) {
    const f = path.join(dir, id, 'schema.json');
    if (!fs.existsSync(f)) continue;
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepEqual(unknownKeywords(doc, `blocks/${id}/schema.json`), [], id);
  }
});

test('#46 analyze: the plan schema is generated from the block and its schema.json, with its rules', () => {
  const c = structuredOutputContract({ stage: 'analyze', project_dir: ROOT, doc: { nodes: [{ id: 'analyze', uses: 'block:analyze@1' }] } });
  assert.ok(c, 'analyze declares a json output');
  assert.deepEqual(c.required, ['plan']);
  const plan = c.schema.properties.plan;
  assert.equal(plan.type, 'object');
  assert.equal(plan.additionalProperties, false);
  assert.deepEqual(plan.required, ['kind', 'allowed_host', 'fields']);
  assert.deepEqual(plan.properties.kind.enum, ['feed', 'list_page', 'needs_login', 'ok:feed', 'ok:list_page']);
  assert.equal(plan.properties.fields.items.enum.join(','), 'title,url,heat,time');
  assert.ok(!('items_path' in plan.properties), 'items_path is not read by any code, so it is not in the schema');
  // a URL's host equals allowed_host cannot be said in JSON schema: it is a rule line
  // written once in the discriminator's rule, because it decides how kind is filled in
  assert.ok(c.contract.some((x) => /host is allowed_host/.test(x)));
  assert.equal(c.discriminator.field, 'kind');
  const text = schemaPrompt(c);
  assert.match(text, /Its LAST line is exactly one JSON object with no prose/);
  assert.match(text, /came on stdin or as\nan argument/, 'the contract names stdin as where the instruction came from');
  assert.match(text, /putting it only in a file does not count/, 'a file-only product line does not count');
  assert.match(text, /"outputs": <an object that fits the schema below>/);
  assert.ok(text.includes(JSON.stringify(c.schema)), 'the exact schema is in the prompt text');
  assert.match(text, /rules: the field "kind" decides the others/);
  // the plan generator and the checker agree on a valid plan and reject a wrong host
  assert.deepEqual(validate(c.schema, { plan: { kind: 'ok:feed', allowed_host: 'news.example', feed_url: 'https://news.example/f', fields: ['title'] } }), []);
  assert.equal(validate(c.schema, { plan: { kind: 'feed', allowed_host: 'News Example', fields: [] } }).length > 0, true);
});

test('#50 digest: blocks/digest/schema.json fixes {title, items: [{title, url}]}; source/summary are optional', () => {
  const c = structuredOutputContract({ stage: 'digest', project_dir: ROOT, doc: { nodes: [{ id: 'digest', uses: 'block:digest@1' }] } });
  assert.deepEqual(c.required, ['digest']);
  const d = c.schema.properties.digest;
  assert.equal(d.type, 'object');
  assert.equal(d.additionalProperties, false);
  assert.deepEqual(d.required, ['title', 'items']);
  assert.deepEqual(Object.keys(d.properties).sort(), ['items', 'source', 'summary', 'title']);
  assert.deepEqual(d.properties.items.items.required, ['title', 'url']);
  assert.equal(d.properties.items.minItems, 1);
  assert.deepEqual(validate(c.schema, { digest: { title: 'today', items: [{ title: 'a', url: 'https://example.com/a' }] } }), []);
  assert.deepEqual(validate(c.schema, { digest: { title: 'today', items: [{ title: 'a', url: 'https://example.com/a' }], source: 'hn', summary: 's' } }), [], 'source/summary are accepted');
  const bad = validate(c.schema, { digest: { title: 'today', items: [{ title: 'a' }] } }, 'outputs');
  assert.deepEqual(bad.map((p) => p.path), ['outputs.digest.items[0].url']);
  assert.deepEqual(validate(c.schema, { digest: { items: [] } }, 'outputs').map((p) => p.path).sort(), ['outputs.digest.items', 'outputs.digest.title']);
});

test('#46 a json output with no schema.json of its own stays an unconstrained object (no made-up shape)', () => {
  // a block that types a json output but ships no schema.json (the web-digest sample
  // used to be this case before #50 gave digest its shape)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-noschema-'));
  fs.cpSync(path.join(ROOT, 'blocks'), path.join(root, 'blocks'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'agents'), path.join(root, 'agents'), { recursive: true });
  fs.rmSync(path.join(root, 'blocks', 'digest', 'schema.json'));
  const c = structuredOutputContract({ stage: 'digest', project_dir: root, doc: { nodes: [{ id: 'digest', uses: 'block:digest@1' }] } });
  assert.deepEqual(c.required, ['digest']);
  assert.deepEqual(c.schema.properties.digest, { type: 'object' });
});

test('#46 a block with no json output has no output contract (design stays as it was)', () => {
  assert.equal(structuredOutputContract({ stage: 'design', project_dir: ROOT, doc: { nodes: [{ id: 'design', uses: 'block:design@1' }] } }), null);
  assert.equal(schemaPrompt(null), null);
});

test('#46 the prompt carries the schema in $OUTPUT_SCHEMA, after the fixed prefix — the prefix is byte-identical', () => {
  const task = { stage: 'analyze', request: '采新闻', doc: { nodes: [{ id: 'analyze', uses: 'block:analyze@1' }] }, node_dir: '/n', run_id: 'r1', project_dir: ROOT, executor: 'opencode', memory: [] };
  const prompt = buildRuntimePrompt({ rootDir: ROOT, executor: 'opencode', task });
  const prefix = fixedPrefix(ROOT, 'opencode');
  assert.ok(prompt.startsWith(prefix), 'the fixed prefix is unchanged');
  const at = prompt.indexOf('outputs schema:');
  assert.ok(at > prefix.length, 'the schema is in the variable part');
  assert.ok(prompt.includes('"allowed_host"'), 'the schema names the plan\'s fields');
  for (const ex of ['opencode', 'codex', 'claude-code']) {
    const p = buildRuntimePrompt({ rootDir: ROOT, executor: ex, task });
    assert.ok(p.includes('outputs schema:') && p.includes('"kind"'), `${ex} gets the same schema`);
    assert.ok(p.startsWith(fixedPrefix(ROOT, ex)), `${ex}: the prefix is unchanged`);
    assert.match(p, /\(none\)/, `${ex}: a node with no outputs is told so`);
    assert.match(p, /putting it only in a file/, `${ex}: the contract says the line is in the answer, not only in a file`);
  }
});

test('#46 checkSubmit refuses a Submit whose outputs do not fit the schema, naming each field', () => {
  const c = structuredOutputContract({ stage: 'analyze', project_dir: ROOT, doc: { nodes: [{ id: 'analyze', uses: 'block:analyze@1' }] } });
  const ok = { v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [{ check: 'c', cmd: 'noop', exit: 0 }], outputs: { plan: { kind: 'ok:feed', allowed_host: 'news.example', feed_url: 'https://news.example/f', fields: ['title'] } } };
  assert.equal(checkSubmit(ok, { stage: 'analyze', contract: c }), null);
  const bad = checkSubmit({ ...ok, outputs: { plan: { kind: 'blog', allowed_host: 'news.example', fields: 'title' } } }, { stage: 'analyze', contract: c });
  assert.equal(bad.code, 'E_SCHEMA_INVALID');
  assert.match(bad.fix.action, /outputs\.plan\.kind/);
  assert.match(bad.fix.action, /outputs\.plan\.fields/);
  const missing = checkSubmit({ ...ok, outputs: {} }, { stage: 'analyze', contract: c });
  assert.match(missing.fix.action, /plan: is required/);
});

// #50: the digest's shape, end to end through a real-runtime node: a reply that
// misses items[].url fails with that path; one that fits passes.
test('#50 a real-runtime digest missing `items` or a title fails E_RUNTIME_NO_ARTIFACT naming the field (as well as a missing url)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-digest-fields-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  const flow = fs.readFileSync(path.join(ROOT, 'examples/web-digest/flows/web-digest.yaml'), 'utf8');
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  const nodes = flow.slice(0, flow.indexOf('\n  - id: digest')).replace(/  - id: (analyze|check|fetch|extract|dedup|enough)[\s\S]*$/, '');
  fs.writeFileSync(path.join(root, 'flows', 'digest.yaml'), `${nodes.trimEnd()}\n  - id: digest\n    uses: block:digest@1\n    with:\n      request: x\nedges:\n  - from: start\n    to: digest\n`);
  const writeBin = (name, product) => {
    const f = path.join(root, name);
    fs.writeFileSync(f, `#!/usr/bin/env node\nprocess.argv[2] === '--version' && (console.log('fake 1.0'), process.exit(0));\nconst fs = require('fs');\nlet input = '';\nprocess.stdin.on('data', (c) => (input += c));\nprocess.stdin.on('end', () => {\n  fs.writeFileSync('plan.md', '# report\\n');\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } }) + String.fromCharCode(10));\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify(${JSON.stringify(product)}) } }) + String.fromCharCode(10));\n});\n`, { mode: 0o755 });
    return f;
  };
  const go = (bin, id) => spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', id, '--flow', 'flows/digest.yaml', '--runtime', 'digest', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const cases = [
    ['noitems', { outputs: { digest: { title: 'today' } } }, ['outputs.digest.items']],
    ['notitle', { outputs: { digest: { title: 'today', items: [{ url: 'https://example.com/a' }] } } }, ['outputs.digest.items[0].title']],
    ['emptylist', { outputs: { digest: { title: 'today', items: [] } } }, ['outputs.digest.items']],
  ];
  for (const [id, product, paths] of cases) {
    const r = go(writeBin(`${id}.cjs`, product), id);
    assert.equal(r.status, 1, `${id}: ${r.stdout}${r.stderr}`);
    const end = readEvents(path.join(root, '.forge', 'runs', id, 'events.jsonl')).events.find((e) => e.type === 'stage.end');
    assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT', id);
    assert.deepEqual(end.payload.error.fix.problems.map((p) => p.path), paths, id);
  }
});

test('#50 a real-runtime digest whose item has no url fails E_RUNTIME_NO_ARTIFACT naming outputs.digest.items[0].url; one that fits passes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-digest-schema-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  const flow = fs.readFileSync(path.join(ROOT, 'examples/web-digest/flows/web-digest.yaml'), 'utf8');
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  const head = flow.slice(0, flow.indexOf('\n  - id: digest'));
  // digest on its own, reached from a start node
  const nodes = head.replace(/  - id: (analyze|check|fetch|extract|dedup|enough)[\s\S]*$/, '');
  fs.writeFileSync(path.join(root, 'flows', 'digest.yaml'), `${nodes.trimEnd()}\n  - id: digest\n    uses: block:digest@1\n    with:\n      request: x\nedges:\n  - from: start\n    to: digest\n`);
  const writeBin = (name, product) => {
    const f = path.join(root, name);
    fs.writeFileSync(f, `#!/usr/bin/env node\nprocess.argv[2] === '--version' && (console.log('fake 1.0'), process.exit(0));\nconst fs = require('fs');\nlet input = '';\nprocess.stdin.on('data', (c) => (input += c));\nprocess.stdin.on('end', () => {\n  fs.writeFileSync('plan.md', '# report\\n');\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } }) + String.fromCharCode(10));\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify(${JSON.stringify(product)}) } }) + String.fromCharCode(10));\n});\n`, { mode: 0o755 });
    return f;
  };
  const go = (bin, id) => spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', id, '--flow', 'flows/digest.yaml', '--runtime', 'digest', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const noUrl = writeBin('nourl.cjs', { outputs: { digest: { title: 'today', items: [{ title: 'a' }] } } });
  const r1 = go(noUrl, 'nourl');
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  const end = readEvents(path.join(root, '.forge', 'runs', 'nourl', 'events.jsonl')).events.find((e) => e.type === 'stage.end');
  assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT');
  assert.deepEqual(end.payload.error.fix.problems.map((p) => p.path), ['outputs.digest.items[0].url']);
  assert.match(end.payload.error.fix.action, /outputs\.digest\.items\[0\]\.url/);
  const ok = writeBin('ok.cjs', { outputs: { digest: { title: 'today', items: [{ title: 'a', url: 'https://example.com/a' }], source: 'hn' } } });
  const r2 = go(ok, 'ok');
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
});

test('#46 a real-runtime reply whose product line does not fit fails E_RUNTIME_NO_ARTIFACT naming the fields; one that fits passes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-schema-run-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  const flow = fs.readFileSync(path.join(ROOT, 'examples/web-digest/flows/web-digest.yaml'), 'utf8');
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  // only analyze is reached: the product line decides whether it passes
  const head = flow.slice(0, flow.indexOf('\n  - id: check'));
  fs.writeFileSync(path.join(root, 'flows', 'analyze.yaml'), `${head.trimEnd()}\nedges:\n  - from: start\n    to: analyze\n`);
  const writeBin = (name, product) => {
    const f = path.join(root, name);
    fs.writeFileSync(f, `#!/usr/bin/env node\nprocess.argv[2] === '--version' && (console.log('fake 1.0'), process.exit(0));\nconst fs = require('fs');\nlet input = '';\nprocess.stdin.on('data', (c) => (input += c));\nprocess.stdin.on('end', () => {\n  fs.writeFileSync('plan.md', '# p\\n');\n  const p = ${JSON.stringify(product)};\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } }) + String.fromCharCode(10));\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify(p) } }) + String.fromCharCode(10));\n});\n`, { mode: 0o755 });
    return f;
  };
  const go = (bin, id) => spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', id, '--flow', 'flows/analyze.yaml', '--runtime', 'analyze', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const badBin = writeBin('bad.cjs', { outputs: { plan: { kind: 'blog', allowed_host: 'news.example', fields: ['title'] } } });
  const r1 = go(badBin, 'bad');
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'bad', 'events.jsonl')).events;
  const end = evs.find((e) => e.type === 'stage.end');
  assert.equal(end.payload.error.code, 'E_RUNTIME_NO_ARTIFACT');
  assert.match(end.payload.error.fix.action, /outputs\.plan\.kind/);
  const okBin = writeBin('ok.cjs', { outputs: { plan: { kind: 'ok:feed', allowed_host: 'news.example', feed_url: 'https://news.example/f', fields: ['title'] } } });
  const r2 = go(okBin, 'ok');
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  const okEnd = readEvents(path.join(root, '.forge', 'runs', 'ok', 'events.jsonl')).events.find((e) => e.type === 'stage.end');
  assert.equal(okEnd.payload.status, 'ok');
  assert.deepEqual(okEnd.payload.submit.outputs.plan.kind, 'ok:feed');
});

// #48 → #120 (shangxinha: 「有没有更通用的解决办法来规避类似的问题」): a node that wrote
// its product ON DISK (plan.md / a declared file) is NOT thrown away because the
// answer line is missing — the product is the product. A node that wrote NOTHING
// still fails with the #48 message. The prompt still says the line belongs to the answer.
test('#120 a reply that writes its product on disk but drops the product line PASSES (product-first); prompt still asks for the line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-schema-file-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  const flow = fs.readFileSync(path.join(ROOT, 'examples/web-digest/flows/web-digest.yaml'), 'utf8');
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  const head = flow.slice(0, flow.indexOf('\n  - id: check'));
  fs.writeFileSync(path.join(root, 'flows', 'analyze.yaml'), `${head.trimEnd()}\nedges:\n  - from: start\n    to: analyze\n`);
  // answers in prose on stdout, writes plan.md and report.md, never the JSON line
  const bin = path.join(root, 'file-only.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nprocess.argv[2] === '--version' && (console.log('fake 1.0'), process.exit(0));\nconst fs = require('fs');\nlet input = '';\nprocess.stdin.on('data', (c) => (input += c));\nprocess.stdin.on('end', () => {\n  fs.writeFileSync(process.env.FAKE_PROMPT_COPY, input); // the prompt the orchestrator sent\n  fs.writeFileSync('plan.md', '# 今日日报\\n- alpha\\n- beta\\n');\n  fs.writeFileSync('report.md', 'digest written to plan.md\\n');\n  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: '写好了，见 plan.md。' } }) + String.fromCharCode(10));\n});\n`, { mode: 0o755 });
  const promptCopy = path.join(root, 'prompt-sent.txt');
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', 'onlyfile', '--flow', 'flows/analyze.yaml', '--runtime', 'analyze', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root, FAKE_PROMPT_COPY: promptCopy }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const end = readEvents(path.join(root, '.forge', 'runs', 'onlyfile', 'events.jsonl')).events.find((e) => e.type === 'stage.end');
  assert.equal(end.payload.status, 'ok', 'plan.md was written: the node passes on its product even without the outputs line');
  assert.equal(end.payload.submit.outputs, undefined, 'nothing was stated on an answer line');
  // and the prompt the executor got still asks for the line
  const prompt = fs.readFileSync(promptCopy, 'utf8');
  assert.match(prompt, /putting it only in a file does not count/);
});

test('#120 a reply that writes NOTHING and drops the product line still fails naming the missing line (#48 kept)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-schema-none-'));
  for (const d of ['bin', 'src', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'tools', 'package.json']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true });
  }
  const flow = fs.readFileSync(path.join(ROOT, 'examples/web-digest/flows/web-digest.yaml'), 'utf8');
  fs.mkdirSync(path.join(root, 'flows'), { recursive: true });
  const head = flow.slice(0, flow.indexOf('\n  - id: check'));
  fs.writeFileSync(path.join(root, 'flows', 'analyze.yaml'), `${head.trimEnd()}\nedges:\n  - from: start\n    to: analyze\n`);
  const bin = path.join(root, 'empty.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nprocess.argv[2] === '--version' && (console.log('fake 1.0'), process.exit(0));\nprocess.stdin.resume();\nprocess.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text: 'done' } }) + String.fromCharCode(10)); });\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--run', 'nothing', '--flow', 'flows/analyze.yaml', '--runtime', 'analyze', '--runtime-bin', bin], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const end = readEvents(path.join(root, '.forge', 'runs', 'nothing', 'events.jsonl')).events.find((e) => e.type === 'stage.end');
  assert.equal(end.payload.status, 'failed', 'nothing written and no outputs line: the node did not deliver');
  assert.ok(end.payload.error, 'with an error');
});
