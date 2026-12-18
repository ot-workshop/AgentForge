// #流水线:#58 (AG-1): the butler answers from this checkout, read-only, and says when
// it cannot — a fake claude binary for the model, nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { homerContextDoc, contextIsCurrent, headings, runDigest, sourcesOf, sessionFileSafe, PAGES, pageAnchors, extractFlowYaml, examplePurpose, flowComment, pipelinePrompt } from '../src/homer.js';
import { wantsFlow } from '../src/serve.js';
import { parseScriptCommand } from '../src/plain.js';
import { parseYaml } from '../src/yamlish.js';
import { validateFlow } from '../src/validate.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

// A project copy with a fake claude on PATH: it records the prompt it got and prints
// one claude-shaped document whose `result` cites a real doc file.
function project({ answer = '见 docs/node-selection.md 的「判据」：灵活多变的交给 agent。', delay = 0, exit = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-homer-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'docs', 'examples', 'ui', 'tools']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'README.md'), fs.readFileSync(path.join(REPO, 'README.md'), 'utf8'));
  const bindir = path.join(root, 'fake-bin');
  fs.mkdirSync(bindir, { recursive: true });
  // a shell wrapper execs a CommonJS script: the butler runs the binary from its own
  // scratch dir (outside this package), so a bare `.cjs` is what keeps `require` valid
  const script = path.join(bindir, 'claude.cjs');
  fs.writeFileSync(script, `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('2.1.335 (Claude Code)'); process.exit(0); }
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(path.join(root, 'last-prompt.txt'))}, input);
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: ${JSON.stringify(answer)}, usage: { input_tokens: 120, output_tokens: 30 }, total_cost_usd: 0.001 }) + String.fromCharCode(10));
    process.exit(${exit});
  }, ${delay});
});
`, { mode: 0o644 });
  const bin = path.join(bindir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });  // #123: these tests run the fake runner (FORGE_FAKE): agents must say runner: fake
  for (const fn of ['architect', 'coder', 'reviewer']) {
    const ap = path.join(root, 'agents', fn + '.yaml');
    if (!fs.existsSync(ap)) continue;
    let a = fs.readFileSync(ap, 'utf8');
    a = /runtime:\s*\n\s+runner:/.test(a) ? a.replace(/runtime:\s*\n\s+runner: \S+/, 'runtime:\n  runner: fake') : a + '\nruntime:\n  runner: fake\n';
    fs.writeFileSync(ap, a);
  }

  return { root, bin, bindir };
}

// the real server; the butler's model is the fake binary (HOMER_BIN is read by
// askHomer at call time, so each project's fake is set right before its server)
async function serve(root, extra = {}) {
  process.env.HOMER_BIN = extra.bin ?? path.join(root, 'fake-bin', 'claude');
  const { createServer } = await import('../src/serve.js');
  const s = createServer({ rootDir: root, scheduler: false, ...(extra.server ?? {}) });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, port: s.address().port };
}
const get = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, body: await r.json() }; };
const post = async (port, p, body) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

test('#58 the generated context lists this version\'s headings and --check tells a stale file', () => {
  const root = project().root;
  const want = homerContextDoc(root);
  assert.match(want, /## docs\/node-selection\.md/);
  assert.match(want, /判据/);
  assert.equal(contextIsCurrent(root), true, 'the committed prompts/homer-context.md is current');
  fs.writeFileSync(path.join(root, 'docs', 'node-selection.md'), `${fs.readFileSync(path.join(root, 'docs', 'node-selection.md'), 'utf8')}\n## 新的一节\n新内容\n`);
  assert.equal(contextIsCurrent(root), false, 'a docs change makes it stale until regenerated');
  const r = spawnSync(process.execPath, [path.join(root, 'tools', 'homer-prompt.mjs'), '--root', root, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  const w = spawnSync(process.execPath, [path.join(root, 'tools', 'homer-prompt.mjs'), '--root', root], { encoding: 'utf8' });
  assert.equal(w.status, 0, w.stderr);
  const c = spawnSync(process.execPath, [path.join(root, 'tools', 'homer-prompt.mjs'), '--root', root, '--check'], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
});

test('#58 /homer/context is this version\'s facts; /homer/ask answers with sources and usage; the conversation is kept', async () => {
  const { root } = project();
  const { s, port } = await serve(root);
  try {
    const ctx = await get(port, '/homer/context');
    assert.equal(ctx.status, 200);
    assert.deepEqual(ctx.body.runs, [], 'no runs yet');
    assert.ok(ctx.body.blocks.length > 5, 'the block list');
    assert.ok(ctx.body.examples.some((e) => e.name === 'web-digest'), 'the examples');
    assert.equal(ctx.body.promptCurrent, true);
    assert.equal(typeof ctx.body.port, 'number');

    const r = await post(port, '/homer/ask', { question: '什么时候该用 agent 节点？' });
    assert.equal(r.status, 200);
    assert.match(r.body.answer, /判据/);
    assert.deepEqual(r.body.sources, [{ file: 'docs/node-selection.md', heading: '判据：按顺序问自己四个问题' }], 'the source is the file and the heading the answer cites');
    assert.deepEqual(r.body.runtime.usage, { input_tokens: 120, output_tokens: 30, total_cost_usd: 0.001 });
    assert.equal(r.body.promptCurrent, true);
    // the model got the prompt with the question and the generated context
    const prompt = fs.readFileSync(path.join(root, 'last-prompt.txt'), 'utf8');
    assert.match(prompt, /什么时候该用 agent 节点/);
    assert.match(prompt, /本版能力与限制/);

    const chat = await get(port, `/homer/ask?session=${r.body.session}`);
    assert.equal(chat.status, 200);
    assert.deepEqual(chat.body.entries.map((e) => e.kind), ['question', 'answer']);
    const sessions = await get(port, '/homer/chat');
    assert.ok(sessions.body.sessions.some((x) => x.session === r.body.session));
  } finally {
    s.close();
  }
});

test('#58 a runtime that times out or fails is E_HOMER_UNAVAILABLE with the reason, never an answer', async () => {
  const slow = project({ delay: 3000 });
  const s1 = await serve(slow.root, { server: { homer: { ask: (args) => import('../src/homer.js').then((m) => m.askHomer({ ...args, timeoutMs: 200 })) } } });
  try {
    const r = await post(s1.port, '/homer/ask', { question: 'anyone?' });
    assert.equal(r.body.errors?.[0]?.code, 'E_HOMER_UNAVAILABLE');
    assert.match(r.body.errors[0].fix.detail, /no answer within/);
    assert.equal(r.body.answer, undefined);
    assert.equal((await get(s1.port, '/homer/chat')).body.sessions[0].session, r.body.session, 'the failure is in the conversation, with its own kind');
    assert.ok((await get(s1.port, `/homer/ask?session=${r.body.session}`)).body.entries.some((e) => e.kind === 'error'));
  } finally {
    s1.s.close();
  }
  const broken = project({ exit: 1 });
  const s2 = await serve(broken.root);
  try {
    const r = await post(s2.port, '/homer/ask', { question: 'anyone?' });
    assert.equal(r.body.errors?.[0]?.code, 'E_HOMER_UNAVAILABLE');
    assert.match(r.body.errors[0].fix.detail, /exit 1/);
  } finally {
    s2.s.close();
  }
});

test('#58 ask with a run id says which run; an unknown run is a 200-shaped refusal naming it', async () => {
  const { root } = project();
  const { s, port } = await serve(root);
  try {
    const bad = await post(port, '/homer/ask', { question: 'q', run: 'no-such-run' });
    assert.equal(bad.body.errors?.[0]?.code, 'E_INVALID_ARGS');
    assert.match(bad.body.errors[0].fix.action, /does not name a run/);
  } finally {
    s.close();
  }
});

test('#58 helpers: session ids are safe; sources only name things that exist; a run digest reads its steps', () => {
  assert.equal(sessionFileSafe('a-b.c_1'), 'a-b.c_1');
  assert.throws(() => sessionFileSafe('../x'));
  assert.equal(sessionFileSafe(''), 'default', 'an empty session means the default one');
  assert.ok(headings('# A\nfirst\n### C').some((h) => h.title === 'A'));
  const { root } = project();
  assert.deepEqual(sourcesOf(root, { answer: '见 docs/nope.md' }), [], 'a file that does not exist is not a source');
  assert.deepEqual(runDigest(root, 'x', { recordRun: () => null }), null);
  assert.deepEqual(sourcesOf(root, { answer: '机制见 docs/node-selection.md，判据是\n## 判据：按顺序问自己四个问题\n里的四条' }), [{ file: 'docs/node-selection.md', heading: '判据：按顺序问自己四个问题' }], 'the heading the answer leans on, not the first file mention');
});

test('#58 the context describes the pages a reader sees, and every page it names still exists', () => {
  const text = homerContextDoc(REPO);
  assert.match(text, /## 页面/);
  for (const page of Object.keys(PAGES)) assert.ok(text.includes(`### ${page}`), page);
  // #89: the run inputs moved from one tab to a bar under the canvas — the page's
  // own description names it there
  assert.match(text, /画布下面的运行条在任何标签下都在/);
  assert.match(text, /失败原因与修法/);
  for (const a of pageAnchors()) {
    if (a.file) {
      const html = fs.readFileSync(path.join(REPO, a.file), 'utf8');
      for (const id of a.ids) assert.ok(html.includes(`id="${id}"`), `${a.page}: ${a.file} has #${id}`);
      for (const x of a.extra ?? []) assert.ok(fs.readFileSync(path.join(REPO, x.file), 'utf8').includes(x.ids[0]), `${a.page}: ${x.file} renders #${x.ids[0]}`);
    }
  }
});

// ---- AG-2.1 (#58, 员工一号 69383fbf): the examples are in the butler's material -----
test('#58 AG-2.1 the generated context says what each example is for, from the example itself', () => {
  const text = homerContextDoc(REPO);
  assert.match(text, /## 示例（examples\/ 下的现成流水线）/);
  for (const m of text.matchAll(/### examples\/([\w-]+)\n- 用途：(.+)\n- 文件：(.+)/g)) {
    const [, name, purpose, files] = m;
    assert.ok(purpose.length > 10, `${name}: a purpose sentence`);
    for (const f of files.split('、')) assert.ok(fs.existsSync(path.join(REPO, f)), `${name}: ${f} exists`);
    // the purpose's opening is the example README's own words (markup folded)
    const readme = fs.readFileSync(path.join(REPO, 'examples', name, 'README.md'), 'utf8');
    const first = readme.split('\n').filter((l) => l.trim() && !/^#/.test(l))[0].trim().replace(/\*\*/g, '').replace(/`/g, '').replace(/^[-*+]\s+/, '').slice(0, 12);
    assert.ok(purpose.includes(first), `${name}: "${first}" is in "${purpose}"`);
  }
  assert.match(text, /### examples\/web-digest\n- 用途：[^\n]*采一个网站/);
  // no README -> the flow's leading comments
  const root = project().root;
  fs.rmSync(path.join(root, 'examples', 'daily-news', 'README.md'));
  const t2 = homerContextDoc(root);
  assert.match(t2, /### examples\/daily-news\n- 用途：每日新闻：抓取 → 去重/);
  assert.equal(contextIsCurrent(root), false, 'the generated file no longer matches');
});

test('#58 AG-2.1 helpers: a README title is the path (dropped), its paragraph is the use', () => {
  assert.equal(examplePurpose('# 每日新闻（`examples/daily-news/`）\n\n一网站：抓取 → 发布。\n', 'daily-news'), '一网站：抓取 → 发布。');
  assert.equal(examplePurpose('web-digest\n\n采一个网站。\n', 'web-digest'), '采一个网站。');
  assert.equal(examplePurpose('', 'x'), null);
  assert.equal(examplePurpose('\n\n', 'x'), null);
  assert.equal(examplePurpose('# 只标题\n', 'x'), null, 'a README with only a title says nothing');
  assert.equal(flowComment('# 第一行\n# 第二行\n\n# 后面不是\nid: x\n'), '第一行；第二行');
  assert.equal(flowComment('id: x\n'), null);
});
// ---- AG-3 (#58): a flow from a conversation ---------------------------------------
const F = '```';

test('#58 pipeline: the reply\'s YAML block is taken out; no block means no flow', () => {
  assert.equal(extractFlowYaml(`可以这样做：\n${F}yaml\nid: x\nversion: 1\nentry: a\nnodes:\n  - id: a\n    type: start\n${F}\n`), 'id: x\nversion: 1\nentry: a\nnodes:\n  - id: a\n    type: start');
  assert.equal(extractFlowYaml(`short\n${F}\nnodes:\n  - id: a\n${F}`), 'nodes:\n  - id: a', 'a bare fence with nodes counts');
  assert.equal(extractFlowYaml('x\n---\nnodes:\n  - id: a\n'), 'nodes:\n  - id: a', 'unfenced YAML from `nodes:` onward');
  assert.equal(extractFlowYaml('I cannot build this.'), null);
  assert.equal(extractFlowYaml(`${F}yaml\nid: x\n${F}`), null, 'a block without nodes is not a flow');
});

test('#58 pipeline: a valid flow comes back parsed and validated; nothing is written', async () => {
  const flowText = ['id: greet', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start', '  - id: say', '    type: script', '    run: echo hi', 'edges:', '  - { from: start, to: say }'].join('\n');
  const p = project({ answer: `一个最小流程。\n${F}yaml\n${flowText}\n${F}` });
  const before = fs.readdirSync(p.root).sort();
  const { s, port } = await serve(p.root);
  try {
    const r = await post(port, '/homer/pipeline', { question: '做一个打招呼的流程' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.errors, []);
    assert.equal(r.body.yaml, flowText);
    assert.equal(r.body.flow.id, 'greet');
    assert.equal(r.body.flow.nodes.length, 2, 'the flow is parsed');
    assert.ok(r.body.runtime.usage, 'the model usage is kept');
    assert.equal(r.body.session, 'default');
    // the model got the pipeline prompt, not the answering one
    const prompt = fs.readFileSync(path.join(p.root, 'last-prompt.txt'), 'utf8');
    assert.match(prompt, /writing a flow/);
    assert.match(prompt, /做一个打招呼的流程/);
    // the conversation keeps the question and the answer
    const chat = await get(port, '/homer/ask?session=default');
    assert.deepEqual(chat.body.entries.map((e) => e.kind), ['pipeline.question', 'pipeline.answer']);
    assert.equal(chat.body.entries[1].valid, true);
    // nothing in the project changed (the conversation lives under .forge, which serves.chat does not list)
    const added = fs.readdirSync(p.root).sort().filter((f) => !before.includes(f) && f !== 'last-prompt.txt');
    assert.deepEqual(added, ['.forge'], 'no flow file and no new top-level entry besides the conversation (last-prompt.txt is the fake model\'s own record)');
    assert.equal(fs.readdirSync(path.join(p.root, 'flows')).includes('greet.yaml'), false, 'flows/ is untouched');
  } finally {
    s.close();
  }
});

test('#58 pipeline: the same validator judges it; errors are reported, never repaired', async () => {
  const bad = ['id: broken', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start', '  - id: say', '    type: nope', 'edges:', '  - { from: start, to: say }'].join('\n');
  const p = project({ answer: `${F}yaml\n${bad}\n${F}` });
  const { s, port } = await serve(p.root);
  try {
    const r = await post(port, '/homer/pipeline', { question: '随便' });
    assert.equal(r.status, 200);
    assert.equal(r.body.yaml, bad);
    assert.equal(r.body.flow, null, 'an invalid flow is not handed out as a flow');
    assert.ok(r.body.errors.length > 0);
    for (const e of r.body.errors) assert.match(e.code, /^E_/);
    assert.ok(r.body.errors.some((e) => String(e.path).includes('say')), 'the error names the node');
    assert.equal((await get(port, '/homer/ask?session=default')).body.entries.find((e) => e.kind === 'pipeline.answer').valid, false);
  } finally {
    s.close();
  }
});

test('#58 pipeline: an answer with no YAML is E_HOMER_UNAVAILABLE 502; unparsable YAML is E_SCHEMA_INVALID with the text kept', async () => {
  const none = project({ answer: '这个版本做不到。' });
  const s1 = await serve(none.root);
  try {
    const r = await post(s1.port, '/homer/pipeline', { question: 'x' });
    assert.equal(r.status, 502);
    assert.equal(r.body.errors[0].code, 'E_HOMER_UNAVAILABLE');
    assert.equal(r.body.errors[0].path, 'POST /homer/pipeline');
    assert.match(r.body.errors[0].fix.detail, /no YAML flow/);
    assert.equal(r.body.flow, undefined);
  } finally {
    s1.s.close();
  }
  const broken = project({ answer: `${F}yaml\nnodes:\n  - id: a\n    type: [unclosed\n${F}` });
  const s2 = await serve(broken.root);
  try {
    const r = await post(s2.port, '/homer/pipeline', { question: 'x' });
    assert.equal(r.status, 200);
    assert.equal(r.body.errors[0].code, 'E_SCHEMA_INVALID');
    assert.ok(r.body.yaml.includes('unclosed'), 'the text the person would fix is still there');
  } finally {
    s2.s.close();
  }
});

test('#58 pipeline: the body needs a question; an unknown session is refused', async () => {
  const { root } = project();
  const { s, port } = await serve(root);
  try {
    for (const body of [{}, { question: '   ' }, { question: 3 }]) {
      const r = await post(port, '/homer/pipeline', body);
      assert.equal(r.status, 400);
      assert.equal(r.body.errors[0].code, 'E_INVALID_ARGS');
    }
    const r = await post(port, '/homer/pipeline', { question: 'x', session: '../etc' });
    assert.equal(r.status, 400);
    assert.equal(r.body.errors[0].path, 'POST /homer/pipeline session');
  } finally {
    s.close();
  }
});

// ---- 员工一号 1d91e9ce: the pipeline prompt carries a skeleton that only needs filling --
function skeletonOf(prompt) {
  const m = /```yaml\n([\s\S]*?)```/.exec(prompt);
  assert.ok(m, 'the pipeline prompt has a yaml skeleton');
  return m[1];
}

test('#58 the pipeline prompt\'s skeleton, filled in, passes the same validator; an invented block does not', () => {
  const root = REPO;
  const prompt = pipelinePrompt(root, { version: 'v', context: 'c', question: 'q' });
  assert.match(prompt, /Version: v/);
  assert.match(prompt, /What the person asks for[^\n]*\nq/);
  const filled = skeletonOf(prompt)
    .replace('<short-name>', 'demo')
    .replace('<what the person changes>', '看站点')
    .replace('<one from the list below>@<n>', 'analyze@1')
    .replace('<every input the block declares>', 'request')
    .replace('node $PROJECT/<an existing script, as in the examples>', 'node $PROJECT/examples/web-digest/scripts/extract.mjs')
    .replace('"{{step1.<its output>}}"', '"{{step1.plan}}"');
  const flow = parseYaml(filled, 'skel');
  assert.deepEqual(validateFlow(flow, { file: 'skel', p0: true, projectDir: root }), [], 'the filled skeleton is a valid flow');
  const bad = filled.replace('block:analyze@1', 'block:site-analyzer@1');
  assert.ok(validateFlow(parseYaml(bad, 'b'), { file: 'b', projectDir: root }).some((e) => e.code === 'E_UNKNOWN_REF'), 'a made-up block is refused');
  // every block named in the skeleton is one this checkout has
  for (const b of skeletonOf(prompt).matchAll(/block:([\w-]+@\d+)/g)) assert.ok(fs.existsSync(path.join(root, 'blocks', b[1].split('@')[0], `v${b[1].split('@')[1]}.yaml`)), `the skeleton's block ${b[1]} exists`);
});

// ---- AG-3 UI (#58, 员工一号 1d91e9ce): the page shows all three outcomes, statically ----
test('#58 the canvas page has the pipeline box: question, status, errors, YAML, copy and download', () => {
  const html = fs.readFileSync(path.join(REPO, 'ui', 'index.html'), 'utf8');
  for (const id of ['homer-pipeline', 'pipeline-form', 'pipeline-question', 'pipeline-send', 'pipeline-status', 'pipeline-errors', 'pipeline-yaml', 'pipeline-copy', 'pipeline-download']) {
    assert.ok(html.includes(`id="${id}"`), `ui/index.html has #${id}`);
  }
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  assert.match(js, /生成中… 已用/, 'the button shows the seconds used');
  assert.match(js, /说得更短、更具体一些/, 'a refusal carries the suggestion the server asks for');
  // #82: the request names the project, so the fetch goes through the page's
  // `withProject('/homer/pipeline')` (one project: the URL is unchanged)
  assert.match(js, /withProject\('\/homer\/pipeline'/, 'it calls the route this module owns');
  assert.equal(/flows\/.*writeFile|\/api\/save/.test(js), false, 'the page never writes a flow file');
});

// ---- 员工一号 1d91e9ce / 5fb9323e: a backend that never settles is bounded too ---------
test('#58 a /homer/pipeline backend that never settles, or throws, is answered at the route\'s own backstop', async () => {
  const { root } = project();
  for (const pipeline of [() => new Promise(() => {}), () => { throw new Error('boom'); }]) {
    const { s, port } = await serve(root, { server: { homer: { pipeline }, env: { ...process.env, HOMER_HTTP_MS: '500' } } });
    try {
      const t0 = Date.now();
      const r = await post(port, '/homer/pipeline', { question: 'x' });
      assert.equal(r.status, 502);
      assert.equal(r.body.errors[0].code, 'E_HOMER_UNAVAILABLE');
      assert.match(r.body.errors[0].fix.detail, /server limit/);
      assert.ok(Date.now() - t0 < 5000);
    } finally {
      s.close();
    }
  }
});

// ---- 员工一号 74e4fea2: the shell rule, word for word, and the prompt's wrong example -----
test('#58 the pipeline prompt shows what a script command may not be, and the validator agrees', () => {
  const prompt = pipelinePrompt(REPO, { version: 'v', context: 'c', question: 'q' });
  const wrong = prompt.split('\n').find((l) => l.includes('wrong:') && l.includes('`run: node -e "'));
  assert.ok(wrong, 'the prompt names the quoted command as wrong');
  const why = wrong.split('`').pop() ?? '';
  assert.match(why, /refuses?/i, 'and says why');
  // A flow's script command is one YAML line; src/plain.js refuses shell metacharacters,
  // sh/bash, and (since 74e4fea2) inline code — the prompt's wrong example is a real
  // refusal now, not only advice.
  const run = parseYaml('version: 1\nnodes:\n  - id: s\n    type: script\n    run: node $PROJECT/scripts/x.mjs\n', 'x').nodes[0].run;
  assert.equal(run, 'node $PROJECT/scripts/x.mjs');
  assert.equal(parseScriptCommand(run).problems.length, 0, 'the right example is accepted');
  const piped = parseYaml('version: 1\nnodes:\n  - id: s\n    type: script\n    run: node a.mjs | tee out.json\n', 'x').nodes[0].run;
  assert.ok(parseScriptCommand(piped).problems.length > 0, 'a pipe into the command is refused');
  assert.ok(parseScriptCommand('sh -c "node a.mjs"').problems.length > 0, 'a shell wrapper is refused');
  assert.ok(parseScriptCommand('node -e "console.log(1)"').problems.length > 0, 'the prompt\'s wrong example is refused (inline code)');
  assert.deepEqual(parseScriptCommand('node $PROJECT/scripts/x.mjs').problems, [], 'the right example passes');
  // and a flow with the prompt's wrong command fails at the flow level for a reason the person can read
  const flowBad = parseYaml('id: q\nversion: 1\nentry: s\nnodes:\n  - id: s\n    type: script\n    run: node -e "console.log(1)" > out.json\n', 'q');
  const errs = validateFlow(flowBad, { file: 'q', projectDir: REPO });
  assert.ok(errs.some((e) => e.fix?.field === 'run'), 'the quoted command with a redirect is refused by the flow validator');
  // the wrong example is not in the skeleton (a model may copy the skeleton verbatim)
  const skel = /```yaml\n([\s\S]*?)```/.exec(prompt)[1];
  assert.equal(skel.includes('-e'), false, 'the skeleton has no quoted command');
});

// ---- 员工一号's review of #102: the inline-code rule is node/python's, not every program's --
test('#58 the inline-code refusal stays inside node and python (docker run -e, find -exec pass)', () => {
  for (const bad of ['node -e "console.log(1)"', 'node --eval 1', 'node -c x', 'python -c "print(1)"', 'python3 --eval 2']) {
    assert.ok(parseScriptCommand(bad).problems.some((p) => /inline code/.test(p.action)), bad);
  }
  for (const ok of ['node --check a.mjs', 'node -v', 'docker run -e FOO=1 alpine', 'find . -name x -type f', 'node $PROJECT/scripts/x.mjs']) {
    assert.deepEqual(parseScriptCommand(ok).problems, [], ok);
  }
});

test('#62 the page gives up before the server: 10 min − 15 s vs the route 10 min + 10 s', () => {
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  const line = js.split('\n').find((l) => l.startsWith('const PIPELINE_GIVE_UP_MS'));
  assert.ok(line, 'the page has its own give-up time');
  const serveSrc = fs.readFileSync(path.join(REPO, 'src', 'serve.js'), 'utf8');
  const m = serveSrc.split('\n').find((l) => l.startsWith('const pipelineMs'));
  assert.ok(m, 'the route has its own backstop');
  // the value the line assigns (an expression such as 10 * 60_000 - 15_000): the
  // numbers and operators at its end, the last `=` and a trailing `)`/`;` trimmed
  const num = (t) => {
    const flat = String(t).replace(/_/g, '');
    const m2 = /([0-9()+\-*\s]+)[);\s]*$/.exec(flat);
    if (!m2) return NaN;
    const expr = m2[1].trim().replace(/\s*[)]+$/, '');
    return /^[0-9()+\-*\s]+$/.test(expr) ? Number(Function(`return ${expr}`)()) : NaN;
  };
  const page = num(line);
  const serve = num(m);
  assert.equal(page, 10 * 60_000 - 15_000, 'the page stops 15 s before the server');
  assert.equal(serve, 10 * 60_000 + 10_000, 'the route answers at 10 min + 10 s');
  assert.ok(page < serve, 'the server answers before the page gives up');
  assert.ok(js.includes('abort.abort()'), 'the fetch is aborted, not left running');
  assert.ok(js.includes('if (gaveUp()) return'), 'a late answer is ignored');
});
// ---- #流水线:#59 (员工一号 83fdc876): a node with outputs runs a program that writes them --
test('#59 a script node that writes <name>.json gives the next node its value, and echo without outputs only prints', async () => {
  const root = project().root;
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'echo-json.mjs'), "import fs from 'node:fs';\nconst inputs = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');\nfs.writeFileSync('result.json', JSON.stringify({ echoed: inputs.msg ?? null }));\n");
  const nodes = [
    '  - id: start', '    type: start', '    params:', '      msg: { type: string, default: "hi" }',
    '  - id: echo', '    type: script', '    run: node $PROJECT/scripts/echo-json.mjs', '    with:', '      msg: "{{params.msg}}"', '    outputs:', '      result: { type: json }',
    '  - id: show', '    type: script', '    run: node $PROJECT/scripts/echo-json.mjs', '    with:', '      msg: "{{echo.result}}"', '    outputs:', '      result: { type: json }',
  ].join('\n');
  const flow = `id: out59\nversion: 1\nentry: start\nnodes:\n${nodes}\nedges:\n  - { from: start, to: echo }\n  - { from: echo, to: show }\n`;
  fs.writeFileSync(path.join(root, 'flows', 'out59.yaml'), flow);
  const env = { ...process.env, FORGE_ROOT: root, FORGE_FAKE: '1' };
  const v = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'validate', path.join(root, 'flows', 'out59.yaml')], { cwd: root, env, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stderr);
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--flow', 'flows/out59.yaml', '--run', 'r59'], { cwd: root, env, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const ends = fs.readFileSync(path.join(root, '.forge', 'runs', 'r59', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'stage.end');
  const echo = ends.find((e) => e.stage === 'echo');
  const show = ends.find((e) => e.stage === 'show');
  assert.equal(echo.payload.status, 'ok');
  assert.deepEqual(echo.payload.submit.outputs.result, { echoed: 'hi' }, 'the script wrote result.json and the orchestrator read it');
  assert.deepEqual(show.payload.submit.outputs.result, { echoed: { echoed: 'hi' } }, 'the next node reads the value by {{echo.result}}');

  // the prompt's counter-example is about a node that DECLARES an output: echo writes no
  // file, so it validates and then fails at run time. (echo without `outputs` is fine:
  // the butler answered that shortest flow, and a script with no outputs may print.)
  const echoFlow = 'id: echo59\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      msg: { type: string, default: "hi" }\n  - id: echo\n    type: script\n    run: echo {{params.msg}}\n    outputs:\n      result: { type: json }\nedges:\n  - { from: start, to: echo }\n';
  fs.writeFileSync(path.join(root, 'flows', 'echo59.yaml'), echoFlow);
  const v2 = spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'validate', path.join(root, 'flows', 'echo59.yaml')], { cwd: root, env, encoding: 'utf8' });
  assert.equal(v2.status, 0, 'the validator accepts it (that is the trap the prompt warns about)');
  spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--flow', 'flows/echo59.yaml', '--run', 'r59echo'], { cwd: root, env, encoding: 'utf8', timeout: 120000 });
  const ends2 = fs.readFileSync(path.join(root, '.forge', 'runs', 'r59echo', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'stage.end');
  const failed = ends2.find((e) => e.stage === 'echo');
  assert.equal(failed.payload.status, 'failed', 'echo writes no result.json');
  assert.deepEqual(failed.payload.error.fix.missing, ['result'], 'and the failure names the output it is missing');
  // with no declared outputs, the same command is a fine end of the flow
  fs.writeFileSync(path.join(root, 'flows', 'echo-noout.yaml'), echoFlow.replace('    outputs:\n      result: { type: json }\n', ''));
  spawnSync(process.execPath, [path.join(root, 'bin', 'forge.js'), 'run', '--flow', 'flows/echo-noout.yaml', '--run', 'r59noout'], { cwd: root, env, encoding: 'utf8', timeout: 120000 });
  const ends3 = fs.readFileSync(path.join(root, '.forge', 'runs', 'r59noout', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'stage.end');
  assert.equal(ends3.find((e) => e.stage === 'echo').payload.status, 'ok', 'echo with no outputs passes');
});

test('#59 the butler prompts say a node with outputs must write <name>.json (with the echo counter-example)', () => {
  const homer = fs.readFileSync(path.join(REPO, 'prompts', 'homer.md'), 'utf8');
  assert.match(homer, /run: node\s+\$PROJECT\/scripts\/x\.mjs/);
  assert.match(homer, /<name>\.json/);
  const flat = homer.replace(/\s+/g, ' ');
  assert.ok(flat.includes('declares `outputs` passes the validator and then fails when it runs with `missing outputs: result` (run 20261204045034-7d5a'), 'the counter-example, with the run it was seen in');
  const pipe = pipelinePrompt(REPO, { version: 'v', context: 'c', question: 'q' });
  assert.match(pipe, /must run a program that writes each output as\s+`<name>\.json`/);
  assert.match(pipe, /echo \{\{params\.msg\}\}[\s\S]*missing outputs: result/);
  assert.match(pipe, /never use echo\/print for an output/);
});

// ---- AG-4 (#流水线:#60): a generated flow becomes a file — validated, under flows/, never over ----
const GOOD = ['id: saved-one', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start', '  - id: say', '    type: script', '    run: echo hi', 'edges:', '  - { from: start, to: say }'].join('\n');

test('#60 /save-flow writes a validating flow under flows/, refuses an invalid one, an existing one, and anything outside flows/', async () => {
  const { root } = project();
  const { s, port } = await serve(root);
  try {
    const save = (body) => fetch(`http://127.0.0.1:${port}/save-flow`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    // invalid: the validator's own errors, and no file
    const bad = await save({ flow: GOOD.replace('type: start', 'type: nope'), path: 'flows/gen.yaml' });
    assert.equal(bad.status, 422);
    assert.ok(bad.body.errors.some((e) => e.fix?.field === 'type'));
    assert.equal(fs.existsSync(path.join(root, 'flows', 'gen.yaml')), false, 'nothing is written for an invalid flow');
    // a path outside flows/ (the examples are not writable here)
    for (const p of ['examples/web-digest/flows/x.yaml', '../x.yaml', 'flows/../x.yaml', 'regions/a.yaml', '/tmp/x.yaml', 'a.yml']) {
      const r = await save({ flow: GOOD, path: p });
      assert.equal(r.status, 400, p);
    }
    // saved, with a trailing newline, exactly as sent otherwise
    const ok = await save({ flow: GOOD, path: 'flows/gen.yaml' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.saved, 'flows/gen.yaml');
    assert.equal(fs.readFileSync(path.join(root, 'flows', 'gen.yaml'), 'utf8'), `${GOOD}\n`);
    // a second save of the same name is refused until the reader says overwrite
    const again = await save({ flow: GOOD.replace('saved-one', 'saved-two'), path: 'flows/gen.yaml' });
    assert.equal(again.status, 409);
    assert.equal(again.body.errors[0].code, 'E_FILE_EXISTS');
    assert.ok(fs.readFileSync(path.join(root, 'flows', 'gen.yaml'), 'utf8').includes('saved-one'), 'the file is untouched');
    const over = await save({ flow: GOOD.replace('saved-one', 'saved-two'), path: 'flows/gen.yaml', overwrite: true });
    assert.equal(over.status, 200);
    assert.ok(fs.readFileSync(path.join(root, 'flows', 'gen.yaml'), 'utf8').includes('saved-two'));
    // YAML that does not parse is 422 with the text still in hand (the error says where)
    const broken = await save({ flow: 'nodes: [unclosed', path: 'flows/broken.yaml' });
    assert.equal(broken.status, 422);
    assert.equal(broken.body.errors[0].code, 'E_SCHEMA_INVALID');
    // the saved file is now a sample the canvas can open, and POST /run accepts its path
    const samples = await get(port, '/samples');
    assert.ok(samples.body.samples.some((x) => x.file === 'flows/gen.yaml'));
  } finally {
    s.close();
  }
});

test('#60 /save-flow needs the two fields; the page shows save, overwrite and run', async () => {
  const { root } = project();
  const { s, port } = await serve(root);
  try {
    for (const body of [{}, { flow: GOOD }, { flow: '', path: 'flows/a.yaml' }, { flow: 'x', path: '' }]) {
      const r = await fetch(`http://127.0.0.1:${port}/save-flow`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  } finally {
    s.close();
  }
  const html = fs.readFileSync(path.join(REPO, 'ui', 'index.html'), 'utf8');
  for (const id of ['pipeline-save', 'pipeline-path', 'pipeline-apply', 'pipeline-overwrite', 'pipeline-run', 'pipeline-save-status']) assert.ok(html.includes(`id="${id}"`), id);
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  assert.match(js, /withProject\('\/save-flow'/, 'the page calls the save route');
  assert.match(js, /withProject\('\/run'/, 'and runs the saved file through the existing run route');
  assert.match(js, /409|exists/, 'an existing name needs the overwrite button');
});

// ---- #58 (员工一号 员工一号 #60 的第 2 条): the chat can be asked for a flow ------------
test('#58 a chat question asking for a flow is answered with the generation box result (the chat prompt, then the flow rules)', async () => {
  const flowText = ['id: chat-one', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start', '  - id: say', '    type: script', '    run: echo hi', 'edges:', '  - { from: start, to: say }'].join('\n');
  const p = project({ answer: `给你一条。\n\`\`\`yaml\n${flowText}\n\`\`\`` });
  const { s, port } = await serve(p.root);
  try {
    const r = await post(port, '/homer/pipeline', { kind: 'question', question: '帮我建一条只打印 hi 的流程' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.kind, 'question');
    assert.equal(r.body.flow.id, 'chat-one');
    assert.equal(r.body.errors.length, 0);
    assert.match(r.body.answer, /给你一条/);
    const prompt = fs.readFileSync(path.join(p.root, 'last-prompt.txt'), 'utf8');
    assert.match(prompt, /帮我建一条只打印 hi 的流程/, 'the chat question');
    assert.match(prompt, /asking for a FLOW/, 'with the instruction to write one');
    assert.match(prompt, /You answer questions about THIS AgentForge checkout/, 'the chat prompt is the base');
    assert.match(prompt, /must run a program that writes each output/, 'and the flow rules come after');
    assert.ok(prompt.indexOf('You answer questions') < prompt.indexOf('You turn what a person asks for'), 'chat first, then the flow rules');
    // the conversation says it came through the chat
    const chat = await get(port, '/homer/ask?session=default');
    assert.equal(chat.body.entries[0].via, 'question');
  } finally {
    s.close();
  }
  // the kind is checked; anything else is 400
  const s2 = await serve(project().root);
  try {
    const bad = await post(s2.port, '/homer/pipeline', { kind: 'nope', question: 'x' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.errors[0].path, 'POST /homer/pipeline kind');
  } finally {
    s2.s.close();
  }
});

// ---- #61 (员工一号's 2): the chat recognises a flow request, narrowly ------------------
test('#61 chat questions that ask for a flow are recognised; ordinary questions are not', () => {
  for (const q of ['帮我建一条打印 hi 的流程', '生成一个抓 HN 的流水线', '写一条流程', '帮我做一套流水线', '建一条每天抓新闻的流水线']) assert.equal(wantsFlow(q), true, q);
  for (const q of ['这个流水线怎么跑', '失败时去哪里看', '写一条命令怎么跑', 'examples/web-digest 是做什么的', '流水线为什么会超时', '']) assert.equal(wantsFlow(q), false, q);
  // 员工一号 2026-12-04 review: the everyday phrasings 弄/搞/来个 are a request too ...
  for (const q of ['能帮我弄一个抓新闻的流程吗', '帮我弄个流程', '给我来个两步的流水线', '我想做一个网页摘要流程']) assert.equal(wantsFlow(q), true, q);
  // ... and a question about a flow is not one, whatever verb it opens with
  for (const q of ['为什么生成的流程超时', '生成的流程为什么超时', '生成的流程能不能每天自动跑', '帮我看看这个流程为什么失败', '清单里有哪些流程', '我想让流水线每天自动跑']) assert.equal(wantsFlow(q), false, q);
  // 员工三号 (reviewing 员工一号's catch-all): a 询问 inside the request describes what the
  // flow should DO, and "帮我建一个流程给我看看" is a request — so the filter looks at where
  // the 询问 word sits, not whether one exists
  for (const q of ['帮我建一个流程给我看看', '给我建一个怎么抓新闻的流程', '帮我设计一条流水线，说明一下它为什么这么设计', '帮我搞一个两步流水线好吗', '写一个流程，顺便说说它怎么跑', '能不能帮我建一条打印 hi 的流程', '可不可以写一条流程']) assert.equal(wantsFlow(q), true, q);
  // a missed guess only points at the box; a wrong guess would turn an answer into a generation
});

test('#61 /homer/ask on a flow request answers with the generation result and keeps the chat', async () => {
  const flowText = ['id: chat-two', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start', '  - id: say', '    type: script', '    run: echo hi', 'edges:', '  - { from: start, to: say }'].join('\n');
  const p = project({ answer: `给你一条。\n\`\`\`yaml\n${flowText}\n\`\`\`` });
  const { s, port } = await serve(p.root);
  try {
    const r = await post(port, '/homer/ask', { question: '帮我建一条打印 hi 的流程' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.kind, 'flow');
    assert.equal(r.body.flow.id, 'chat-two');
    assert.equal(r.body.errors.length, 0);
    const prompt = fs.readFileSync(path.join(p.root, 'last-prompt.txt'), 'utf8');
    assert.match(prompt, /asking for a FLOW/);
    // the conversation file: the chat's question, then the flow's answer — both marked
    // as the chat's, so the page (which renders them itself) does not show them twice
    const { readChat } = await import('../src/homer.js');
    const rows = readChat(p.root, 'default');
    assert.deepEqual(rows.map((e) => e.kind), ['question', 'answer'], 'one question, one answer');
    assert.equal(rows[0].via, 'chat');
    assert.ok(rows[1].yaml.includes('id: chat-two'));
    const shown = await get(port, '/homer/ask?session=default');
    assert.deepEqual(shown.body.entries, [], 'the reload fetch leaves the chat rows to the page');
    // an ordinary question is still answered the ordinary way (this project's fake claude
    // answers with the same prose either way; the routing is what changes: no flow rows)
    const before = readChat(p.root, 'default').length;
    const normal = await post(port, '/homer/ask', { question: '这个流水线怎么跑' });
    assert.equal(normal.body.kind, undefined);
    const after = readChat(p.root, 'default').slice(before);
    assert.deepEqual(after.map((e) => e.kind), ['question', 'answer'], 'the chat path, not the generation path');
    assert.equal(after.every((e) => e.via === undefined), true);
  } finally {
    s.close();
  }
});

// ---- #62 (shangxinha eb3071b3, 「慢就慢一点」): ten minutes, and the wait is visible ----
test('#62 the model call and the route wait ten minutes; the timeout says so in words', () => {
  const homer = fs.readFileSync(path.join(REPO, 'src', 'homer.js'), 'utf8');
  assert.match(homer, /const TIMEOUT_MS = 10 \* 60_000;/, 'the model call: ten minutes');
  assert.match(homer, /timeoutSentence\(timeoutMs\)/, 'the timeout text comes from the limit, not from words typed twice');
  const serve = fs.readFileSync(path.join(REPO, 'src', 'serve.js'), 'utf8');
  assert.match(serve, /timeoutSentence\(pipelineMs\(env\)\)/, 'and the route uses the same sentence');
  assert.match(serve, /HOMER_HTTP_MS\) > 0 \? Number\(env\.HOMER_HTTP_MS\) : 10 \* 60_000 \+ 10_000\)/, 'the route: a little after the model');
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  assert.match(js, /还在生成，复杂的问题可能要几分钟，可以先去别处，回来不刷新页就还在等/, 'the generation box says it is still going past a minute');
  assert.match(js, /还在回答，复杂的问题可能要几分钟/, 'and so does the chat');
  assert.match(js, /const status = el\('homer-status'\)/, 'the chat\'s wait is one status line, not one log row per second');
});

test('#62 a runtime that never answers gives the ten-minute sentence (with a test deadline)', async () => {
  const p = project({ delay: 900 });
  try {
    // the ask itself (with a test deadline) carries the sentence a person reads
    const one = await import('../src/homer.js').then((m) => m.askHomer({ rootDir: p.root, question: 'q', bin: p.bin, timeoutMs: 300 }));
    assert.equal(one.errors[0].code, 'E_HOMER_UNAVAILABLE');
    assert.equal(one.errors[0].fix.action, '等了 300 毫秒没有回答；这句话太长，可以拆小一点');
    assert.match(one.errors[0].fix.detail, /no answer within 0 s/);
  } finally {
    /* nothing to close */
  }
});

test('#62 the timeout sentence reads its number from the limit (no hard-coded ten minutes)', async () => {
  const { timeoutSentence } = await import('../src/homer.js');
  assert.equal(timeoutSentence(10 * 60_000), '等了 10 分钟没有回答；这句话太长，可以拆小一点');
  assert.equal(timeoutSentence(5 * 60_000), '等了 5 分钟没有回答；这句话太长，可以拆小一点');
  assert.equal(timeoutSentence(90_000), '等了 90 秒没有回答；这句话太长，可以拆小一点');
});

// ---- #63 (员工一号): the real block list and the judge's shapes go to the flow maker ----
test('#63 the generated context lists every block with its inputs/outputs, from the same scanBlocks; invented refs name the real ones', async () => {
  const { scanBlocks } = await import('../src/canvas-api.js');
  const text = homerContextDoc(REPO);
  const blocks = scanBlocks(REPO).blocks;
  assert.match(text, new RegExp(`## 块（agent 节点的 uses 只能从这里选；共 ${blocks.length} 个）`));
  for (const b of blocks) {
    assert.ok(text.includes(`\`${b.ref}\``), `${b.ref} is listed`);
    const line = text.split('\n').find((l) => l.startsWith(`- \`${b.ref}\``));
    for (const k of Object.keys(b.inputs ?? {})) assert.ok(line.includes(k), `${b.ref}: input ${k} named`);
    for (const k of Object.keys(b.outputs ?? {})) assert.ok(line.includes(k), `${b.ref}: output ${k} named`);
  }
  assert.match(text, /\`block:design@1\`.+输入：request:text\(必填\) \+?·*.*输出：plan:tree/);
  // judge shapes are literal
  for (const shape of ['count: { gte: 3 }', 'len: N', 'includes: "agent"']) assert.ok(text.includes(shape), shape);
  assert.equal(text.includes('len: { gte'), false, 'len takes one integer; the range form is refused by the validator');
  // 员工一号 review: the example's own steps are labelled as such — without that the
  // flow maker picks block:build@1 / block:verify@1 (real, but for code work) for a
  // web digest, because nothing says analyze/digest belong to the example
  const analyze = text.split('\n').find((l) => l.startsWith('- `block:analyze@1`'));
  assert.ok(analyze.includes('用于示例 web-digest'), analyze);
  assert.ok(text.split('\n').find((l) => l.startsWith('- `block:digest@1`')).includes('用于示例 web-digest'));
  assert.equal(text.split('\n').find((l) => l.startsWith('- `block:build@1`')).includes('用于示例'), false, 'a block/ block is not an example one');
  // a relative projectDir reads the same list (the refs must be found either way)
  const { blockInventory } = await import('../src/homer.js');
  assert.deepEqual(blockInventory(path.relative(process.cwd(), REPO)), blockInventory(REPO));
  // /homer/context carries the inputs/outputs too (the flow maker's other source)
  const ctx = (await import('../src/homer.js')).homerContext(REPO, {});
  const design = ctx.blocks.find((b) => b.ref === 'block:design@1');
  assert.deepEqual(design.inputs, { request: { type: 'text', required: true } });
  assert.deepEqual(design.outputs, { plan: { type: 'tree' } });
});

test('#63 an invented block ref is refused with the real refs in fix.available', async () => {
  const { validateFlow } = await import('../src/validate.js');
  const { parseYaml } = await import('../src/yamlish.js');
  const flow = parseYaml('id: x\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: a\n    uses: block:site-analyzer@1\n    with:\n      request: hi\nedges:\n  - { from: start, to: a }\n', 'x');
  const errs = validateFlow(flow, { file: 'x', projectDir: REPO });
  const e = errs.find((x) => x.code === 'E_UNKNOWN_REF' && x.fix?.refKind === 'block');
  assert.ok(e, 'E_UNKNOWN_REF for the block');
  assert.ok(e.fix.available.includes('block:analyze@1'), `fix.available has the real refs: ${e.fix.available}`);
  assert.ok(e.fix.available.includes('block:design@1'));
  // a malformed ref (not block:<id>@<n>) gets them too
  const flow2 = parseYaml('id: x\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: a\n    uses: analyze\nedges:\n  - { from: start, to: a }\n', 'x');
  const e2 = validateFlow(flow2, { file: 'x', projectDir: REPO }).find((x) => x.code === 'E_UNKNOWN_REF');
  assert.ok(e2.fix.available.includes('block:analyze@1'));
});

test('#63 the generation prompt points at the block list and the judge shapes (not "see the examples")', () => {
  const prompt = pipelinePrompt(REPO, { version: 'v', context: '', question: 'q' });
  assert.match(prompt, /Copy the ref EXACTLY from the "块" list/);
  assert.match(prompt, /Every input the list marks \(必填\) must be a key in/);
  assert.match(prompt, /count: \{ gte: 3 \}/);
  assert.match(prompt, /len: 30/);
  assert.match(prompt, /never a range/);
  assert.equal(prompt.includes('len: { gte'), false, 'the prompt must not teach a form the validator refuses');
  assert.match(prompt, /includes: "text"/);
});

// ---- #63 (员工三号, reviewing pr107-final): every reader of the block list gets the example marker ----
test('#63 the block inventory marks the example a block is used by, and a relative projectDir reads the same list', async () => {
  const { blockInventory, blocksByExample } = await import('../src/homer.js');
  const abs = blockInventory(REPO).join('\n');
  // the same list from a relative path (tests pass '.') and from the absolute one
  const prev = process.cwd();
  process.chdir(REPO);
  try {
    assert.equal(blockInventory('.').join('\n'), abs, 'a relative projectDir reads the same inventory');
    assert.equal(JSON.stringify([...blocksByExample('.')]), JSON.stringify([...blocksByExample(REPO)]));
  } finally {
    process.chdir(prev);
  }
  assert.match(abs, /`block:analyze@1`[^\n]*用于示例 web-digest/);
  assert.match(abs, /`block:digest@1`[^\n]*用于示例 web-digest/);
  assert.doesNotMatch(abs.split('\n').find((l) => l.startsWith('- `block:build@1`')), /用于示例/, 'a code-work block belongs to no example');
  // /homer/context says it the same way
  const ctx = (await import('../src/homer.js')).homerContext(REPO, {});
  assert.deepEqual(ctx.blocks.find((b) => b.ref === 'block:analyze@1').usedBy, ['web-digest']);
  assert.deepEqual(ctx.blocks.find((b) => b.ref === 'block:build@1').usedBy, []);
});

// ---- #63 (8-sentence rerun): the judge shapes in the material must be forms the validator accepts ----
test('#63 every judge shape the material teaches actually validates (len: {gte} was taught and refused)', async () => {
  const { checkJudgeTest } = await import('../src/plain.js');
  const text = homerContextDoc(REPO);
  const prompt = pipelinePrompt(REPO, { version: 'v', context: '', question: 'q' });
  // a `test: {…}` written in YAML flow style → JSON (bare keys and bare words quoted)
  const toJson = (body) => {
    const q = body.replace(/([{,]\s*)([a-z_]+)\s*:/g, '$1"$2":').replace(/^\s*([a-z_]+)\s*:/, '"$1":');
    return `{${q.replace(/(:|-|\[|,)\s*([a-z_][\w.]*)\s*(?=[,}\]])/g, '$1 "$2"').replace(/'/g, '"')}}`;
  };
  const shapes = new Set();
  for (const src of [text, prompt]) for (const m of String(src).matchAll(/test: (\{[^`\n]+?\})/g)) shapes.add(m[1]);
  const shown = [...shapes].filter((x) => !x.includes('<'));
  assert.ok(shown.length >= 1, `the material shows at least one concrete shape: ${[...shapes]}`);
  for (const shape of shown) {
    // the first `}` closes a nested object (count: { gte: 3 }); take the balanced span
    let depth = 0; let end = -1;
    for (let k = 0; k < shape.length; k++) { if (shape[k] === '{') depth++; else if (shape[k] === '}') { depth--; if (!depth) { end = k + 1; break; } } }
    const one = end > 0 ? shape.slice(0, end) : shape;
    const test = JSON.parse(toJson(one.slice(1, -1)));
    assert.deepEqual(checkJudgeTest(test), [], `the taught shape validates: ${one}`);
  }
  assert.equal(/len: \{/.test(text), false, 'no range form for len');
});

// ---- #63 (8-sentence rerun, r2): the prompt tells the model to feed each input by its declared type ----
test('#63 the generation prompt says a tree/file/json input cannot take a string param (E_CONTRACT_MISMATCH)', async () => {
  const prompt = pipelinePrompt(REPO, { version: 'v', context: '', question: 'q' });
  assert.match(prompt, /Pick what feeds each key by the type/);
  assert.match(prompt, /`json`\/`tree`\/`file` input takes exactly that kind of\s+output from an earlier step/);
  assert.match(prompt, /never a string param/);
  // the skeleton no longer shows a string param under every input (r2's failure)
  const skel = /```yaml\n([\s\S]*?)```/.exec(prompt)[1];
  assert.equal(skel.includes('"{{params.goal}}"'), false, 'the skeleton does not teach params.goal for every input');
  // r2's exact shape: params.goal feeding an analyze (text) step, then a digest step behind
  // it also binding params.goal — the seam is look->summarize, and the prompt now says why
  const { validateFlow } = await import('../src/validate.js');
  const { parseYaml } = await import('../src/yamlish.js');
  const flow = parseYaml('id: t\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      goal: { type: string, default: "x" }\n  - id: look\n    uses: block:analyze@1\n    with:\n      request: "{{params.goal}}"\n  - id: summarize\n    uses: block:digest@1\n    with:\n      request: "{{params.goal}}"\nedges:\n  - { from: start, to: look }\n  - { from: look, to: summarize }\n', 't');
  const errs = validateFlow(flow, { file: 't', projectDir: REPO });
  assert.deepEqual(errs, [], 'a string param at two text inputs is fine (the #109 fix) — r2 was not this');
  // a string param at a tree input behind a step: E_CONTRACT_MISMATCH, naming the param
  const tree = parseYaml('id: t2\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n    params:\n      goal: { type: string, default: "x" }\n  - id: plan0\n    uses: block:design@1\n    with:\n      request: "{{params.goal}}"\n  - id: b\n    uses: block:build@1\n    with:\n      plan: "{{params.goal}}"\nedges:\n  - { from: start, to: plan0 }\n  - { from: plan0, to: b }\n', 't2');
  const e2 = validateFlow(tree, { file: 't2', projectDir: REPO });
  assert.ok(e2.some((e) => e.code === 'E_CONTRACT_MISMATCH' && e.fix?.actual === 'goal'), `a tree input fed by a string param is refused by name: ${JSON.stringify(e2)}`);
});

// ---- #64 (员工一号): each example's steps, outputs and who binds them are in the material ----
test('#64 the material lists every example step with its outputs and its consumers, read from the example flow', async () => {
  const { exampleContracts } = await import('../src/homer.js');
  const { parseYaml } = await import('../src/yamlish.js');
  const text = homerContextDoc(REPO);
  assert.match(text, /## 示例的每一步（产出与去向；从示例的 flow 读出）/);
  for (const ex of exampleContracts(REPO)) {
    const doc = parseYaml(fs.readFileSync(path.join(REPO, ex.file), 'utf8'), ex.file);
    assert.ok(text.includes(`### examples/${ex.name}（${ex.file}）`), ex.name);
    const nodes = doc.nodes.filter((n) => n.type !== 'start');
    assert.deepEqual(ex.steps.map((s) => s.id), nodes.map((n) => n.id), `${ex.name}: every non-start step, in order`);
    for (const st of ex.steps) {
      const node = nodes.find((n) => n.id === st.id);
      // two examples may share a step id (fetch): take the one under this example's heading
      const head = text.slice(text.indexOf(`### examples/${ex.name}（`));
      const line = head.split('\n').find((l) => l.startsWith(`- ${st.id}（`));
      assert.ok(line, `${ex.name}: ${st.id} has a line`);
      // a plain step's outputs are exactly its `outputs:`; a block step's, exactly the block's
      if (!node.uses) assert.deepEqual(st.outputs, Object.entries(node.outputs ?? {}).map(([k, v]) => `${k}:${v.type}`), `${ex.name}: ${st.id} outputs`);
      for (const o of st.outputs) assert.ok(line.includes(o), `${ex.name}: ${st.id} line names ${o}`);
      // every consumer is a real node (or a real edge target) of that flow
      for (const c of st.consumedBy) {
        const id = c.replace(/（.*$/, '').split('.')[0];
        assert.ok(nodes.some((n) => n.id === id), `${ex.name}: consumer ${c} exists`);
      }
    }
  }
  // the last step is named as such (the tail a multi-step flow kept losing)
  assert.match(text, /publish（script）：[^\n]*最后一步，没人再读它的产出/);
  // web-digest's digest binds candidates from dedup (the real example of an extra key)
  assert.match(text, /dedup（script）：[^\n]*给 digest\.candidates/);
  // change an example's outputs and the material goes stale (the test says so through --check)
  const root = project().root;
  const f = path.join(root, 'examples', 'daily-news', 'flows', 'daily.yaml');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('    outputs:\n      items: { type: json }', '    outputs:\n      items: { type: json }\n      extra: { type: json }'));
  const fresh = homerContextDoc(root);
  assert.match(fresh, /fetch（script）：[^\n]*items:json、extra:json/, 'a new output shows up without editing the material');
  assert.equal(contextIsCurrent(root), false, 'the committed material is stale until regenerated');
});

// ---- #64 (员工一号): every edge shape the material teaches is run through the real validator ----
test('#64 the edge shapes the material teaches: judge edges carry on:, a back edge carries max_iterations, and the unguarded form is E_CYCLE', async () => {
  const { validateFlow } = await import('../src/validate.js');
  const { parseYaml } = await import('../src/yamlish.js');
  const prompt = pipelinePrompt(REPO, { version: 'v', context: '', question: 'q' });
  // the two shapes are one line each, `pass: \`- {…}\`` / `back edge: \`- {…}\``
  const edges = prompt.split('\n').filter((l) => /(pass|back edge):\s*`- \{ from: <judge>/.test(l)).map((l) => l.slice(l.indexOf('- {')));
  assert.ok(edges.length >= 2, `the material shows the two judge edge shapes: ${edges}`);
  // fill each into a minimal flow: start -> s (script) -> judge -> next; a back edge to s
  const flowFor = (raw) => {
    // the shapes are shown inside backticks: take from `- {` to the closing `}` only
    const start = raw.indexOf('- {');
    let depth = 0; let end = -1;
    for (let k = start; k < raw.length; k++) { if (raw[k] === '{') depth++; else if (raw[k] === '}') { depth--; if (!depth) { end = k; break; } } }
    const shape = raw.slice(start, end + 1);
    const e = shape
      .replace(/{ from: <judge>, to: <the next step>/, '{ from: enough, to: done')
      .replace(/{ from: <judge>, to: <the step to redo>/, '{ from: enough, to: s');
    return `id: e\nversion: 1\nentry: start\nnodes:\n  - id: start\n    type: start\n  - id: s\n    type: script\n    run: node $PROJECT/x.mjs\n    outputs:\n      items: { type: json }\n  - id: enough\n    type: judge\n    test:\n      from: s.items\n      count: { gte: 1 }\n  - id: done\n    type: script\n    run: node $PROJECT/y.mjs\nedges:\n  - { from: start, to: s }\n  - { from: s, to: enough }\n  ${e}\n`;
  };
  for (const [i, edge] of edges.entries()) {
    // the back-edge shape redoes `s`, so nothing reaches `done` — fill it with the pass shape
    let src = flowFor(edge);
    if (i > 0) {
      // the back-edge shape redoes `s`, so nothing reaches `done` — add the pass edge too,
      // into the same flow: the back edge is then the one the validator has to bound
      const back = src.split('\n').find((l) => l.startsWith('  - { from: enough, to: s'));
      src = src.replace(back, `${back}\n  - { from: enough, to: done, on: { status: pass } }`);
    }
    const errs = validateFlow(parseYaml(src, 'e'), { file: 'e', projectDir: REPO });
    assert.deepEqual(errs, [], `the taught edge validates: ${JSON.stringify(flowFor(edge).slice(-120))}\n${JSON.stringify(errs)}`);
  }
  assert.match(prompt, /an edge out of a judge must carry `on:`/);
  assert.match(prompt, /a back edge without a positive `max_iterations` is `E_CYCLE`/);
  // the unguarded form the 8th sentence wrote is refused, and as a cycle
  const plain = validateFlow(parseYaml(flowFor('- { from: enough, to: s }'), 'e'), { file: 'e', projectDir: REPO });
  assert.ok(plain.some((e) => e.code === 'E_CYCLE'), JSON.stringify(plain));
  // and a back edge without max_iterations is refused even with on:
  const unbounded = validateFlow(parseYaml(flowFor('- { from: enough, to: s, on: { status: fail } }'), 'e'), { file: 'e', projectDir: REPO });
  assert.ok(unbounded.some((e) => e.code === 'E_CYCLE'), JSON.stringify(unbounded));
});

// ---- #65 (shangxinha 37b5982d): the canvas edits reach the file only through the save ----
test('#65 the canvas has a save that goes through /save-flow (validated, no silent overwrite), and the catalog checkboxes are real checkboxes', () => {
  const html = fs.readFileSync(path.join(REPO, 'ui', 'index.html'), 'utf8');
  for (const id of ['btn-save', 'save-state', 'save-status']) assert.ok(html.includes(`id="${id}"`), `ui/index.html has #${id}`);
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  assert.match(js, /withProject\('\/save-flow'/, 'the canvas save calls the validated route');
  // 员工一号 review: a saved file is what the run loads, so the samples are read again
  const at = js.indexOf("withProject('/save-flow'");
  assert.ok(js.indexOf("withProject('/samples')", at) > at, 'after a save the sample list is read again');
  assert.match(js, /覆盖/, 'an existing name asks before replacing');
  assert.match(js, /有未保存的修改/, 'the unsaved mark is shown');
  // the panel's write-back: a catalog `checkbox` used to fall into a text input
  assert.match(js, /opts\.type === 'checkbox'/, 'a checkbox field is built as a checkbox');
  // runtime children are written under `runtime` (full_permissions lives there)
  assert.match(js, /\[name, child\.name\]/, 'a runtime group control writes node.runtime.<name>');
  // the flow signature counts a node's own fields: a changed runtime is a change
  const flowYaml = fs.readFileSync(path.join(REPO, 'ui', 'flow-yaml.js'), 'utf8');
  assert.match(flowYaml, /fields: nodeFields\(n\)/, 'semantics() includes each node\'s own fields');
});

// ---- #67 (shangxinha): the panel's fields by kind, no `ui`, runtime only when set ----
test('#67 the node panel has no ui; each kind shows its own fields first; runtime only once it is set; the judge rule is flat', async () => {
  const { formModel, testControls } = await import('../ui/canvas-form.js');
  const { exportFlow, parseFlow, semantics } = await import('../ui/flow-yaml.js');
  for (const kind of ['agent', 'script', 'judge', 'call']) {
    const names = formModel(kind).map((f) => f.name);
    assert.equal(names.includes('ui'), false, `${kind}: no ui`);
    if (kind === 'agent') assert.deepEqual(names.slice(1, 3), ['uses', 'with'], 'agent: uses then with (after the id)');
    if (kind === 'script') assert.deepEqual(names.slice(1, 6), ['type', 'run', 'with', 'inputs', 'outputs'], 'script: run/with/inputs/outputs');
    if (kind === 'judge') assert.deepEqual(names.slice(1, 3), ['type', 'test'], 'judge: test right after type');
    if (kind === 'call') assert.deepEqual(names.slice(1, 3), ['type', 'connector'], 'call: connector');
    // #67 review: `runtime` is an optional group — the catalog marks it, the panel
    // draws it at the end in its own group (unset says so) instead of as a default form
    const all = formModel(kind, { defaults: true });
    assert.equal(all.find((f) => f.name === 'runtime')?.optional, true, `${kind}: runtime is optional`);
    assert.equal(formModel(kind).some((f) => f.name === 'runtime'), false, `${kind}: not a default field`);
    assert.ok(all.filter((c) => c.name === 'runtime')[0].children.length >= 4, `${kind}: its group has the runtime controls`);
  }
  // the judge's rule is flat: from/count/len/includes/equals/number, each with a path
  const flat = testControls().map((c) => c.name);
  assert.deepEqual(flat, ['from', 'equals', 'len', 'includes', 'count', 'number']);
  // and a node's ui never reaches the exported YAML (old file → open → export)
  const src = 'id: x\nversion: 1\nentry: a\nnodes:\n  - id: a\n    type: start\n  - id: b\n    type: script\n    run: echo hi\n    ui: { x: 10, y: 20 }\nedges:\n  - { from: a, to: b }\n';
  const flow = parseFlow(src);
  const out = exportFlow(flow);
  assert.equal(/\bui:/.test(out), false, 'export has no ui:');
  assert.equal(flow.nodes[1].ui.x, 10, 'the old position is still read for layout');
  // dragging only moves memory: the meaning is the same with and without ui
  const moved = { ...flow, nodes: flow.nodes.map((n) => ({ ...n, ui: n.ui ? { x: 99, y: 99 } : n.ui })) };
  assert.equal(JSON.stringify(semantics(moved)), JSON.stringify(semantics(flow)), 'a moved node is not a change');
});

test('#67 the records page shows startup params, every step product and the final products — all from events', async () => {
  const { startParams, stageProducts, finalProducts } = await import('../ui/records-live.js');
  const events = [
    { seq: 1, type: 'run.start', payload: { params: { goal: '看站点', limit: 3 } } },
    { seq: 2, stage: 'a', iteration: 1, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: 'out/a', kind: 'tree' }], outputs: { plan: { ok: true } } } } },
    { seq: 3, stage: 'b', iteration: 1, type: 'stage.end', payload: { status: 'failed', submit: { artifacts: [], outputs: null } } },
    { seq: 4, stage: 'b', iteration: 2, type: 'stage.end', payload: { status: 'ok', submit: { artifacts: [{ path: 'b/result.json', kind: 'file', name: 'result', type: 'json' }], outputs: { result: { x: 1 } } } } },
    { seq: 5, type: 'run.end', payload: { status: 'ok' } },
  ];
  assert.deepEqual(startParams(events), [{ name: 'goal', value: '看站点' }, { name: 'limit', value: 3 }]);
  const rows = stageProducts(events);
  assert.deepEqual(rows.map((r) => [r.stage, r.path, r.kind, r.none ?? false]), [['a', 'out/a', 'tree', false], ['b', null, null, true], ['b', 'b/result.json', 'file', false]], 'one row per artifact, and #69: a step with none says so');
  assert.ok(rows.some((r) => r.iteration === 1 && r.stage === 'b' && r.none === true), 'the failed attempt still has a 「（无产物）」 row');
  const fin = finalProducts(events);
  assert.ok(fin.some((f) => f.path === 'b/result.json' && f.stage === 'b'), 'the final product is the last successful step’s');
  assert.deepEqual(finalProducts([]), [], 'nothing when there are no events');
  const html = fs.readFileSync(path.join(REPO, 'ui', 'records.html'), 'utf8');
  for (const id of ['facts-params', 'facts-products', 'facts-final', 'copy-params']) assert.ok(html.includes(`id="${id}"`), id);
});

// ---- #69 (员工一号's review of #67): the runtime selects and the no-product row ----
test('#69 an unset runtime select offers 「按 agent 规范 / 平台默认」 first, and picking it writes nothing', () => {
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  assert.match(js, /RUNTIME_DEFAULT_LABEL = '按 agent 规范 \/ 平台默认'/, 'the label is the phrase, not opencode');
  const opts = /export function runtimeSelectOptions\(c\) \{[\s\S]*?\n\}/.exec(js)?.[0];
  assert.ok(opts, 'the select options are a function a test can read');
  // the page puts `''` first for executor (the unset state) and every real option after
  assert.match(opts, /\{ value: '', label: c\.name === 'executor' \? RUNTIME_DEFAULT_LABEL : '（未设）' \}/);
  // an unset node has no runtime key to write: the group draws from `{}` and a change writes only that key
  assert.match(js, /const rt = n\.runtime && typeof n\.runtime === 'object' \? n\.runtime : \{\};/);
  assert.equal(/n\.runtime = \{ timeout_s: 120 \}/.test(js), false, 'no default runtime is invented any more');
});

// ---- #70 (shangxinha 2026-12-08): runtime detection and a node's own provider ----
test('#70 the canvas greys out an executor this machine does not have, and never puts a key back', () => {
  const js = fs.readFileSync(path.join(REPO, 'ui', 'canvas.js'), 'utf8');
  const fn = /export function executorOptions\(c\) \{[\s\S]*?\n\}/.exec(js)?.[0];
  assert.ok(fn, 'executorOptions is a function a test can read');
  // an undetected executor keeps its place in the list, disabled, and says why
  assert.match(fn, /undetected: true/);
  assert.match(fn, /本机未安装/);
  // the select disables those options and only them
  assert.match(js, /if \(o\.undetected\) opt\.disabled = true;/);
  // 「重新检测」 asks again with force; the page asks once otherwise
  assert.match(js, /loadRuntimeInfo\(\{ force: true \}\)/);
  // the provider form is write-only: a password input, emptied after a save
  assert.match(js, /key\.type = 'password'/);
  assert.match(js, /key\.value = '';/);
  // and the status line is the two states the task names
  assert.match(js, /'已配置'/, '已配置');
  assert.match(js, /elt\('button', '', '更换'\)/);
  assert.match(js, /elt\('button', 'danger', '清除'\)/);
  // #70 review: choosing opencode says, in the form, that its provider is not injected
  assert.match(js, /OPENCODE_PROVIDER_NOTE = 'opencode 暂不支持在这里配 provider：[^']*不会注入/);
  assert.match(js, /exSel\.addEventListener\('change', syncNote\)/);
  assert.match(js, /if \(st\.executor === 'opencode'\) body\.append/);
});

test('#70 the provider is stored per node, 0600, with only its status returned', () => {
  const js = fs.readFileSync(path.join(REPO, 'src', 'runtime', 'providers.mjs'), 'utf8');
  assert.match(js, /\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,63\}/, 'the node id becomes a file name and nothing else');
  assert.match(js, /mode: 0o600/);
  assert.match(js, /PROVIDER_AUTH = \['x-api-key', 'bearer'\]/);
  // the status answer names the key nowhere
  const status = /export function providerStatus\([\s\S]*?\n\}/.exec(js)?.[0];
  assert.ok(status && !/key/.test(status), 'providerStatus carries no key');
  const server = fs.readFileSync(path.join(REPO, 'src', 'serve.js'), 'utf8');
  assert.match(server, /url\.pathname === '\/runtime-info' \|\| url\.pathname === '\/node-provider'/);
  assert.match(server, /'\/runtime-info' \|\| url\.pathname === '\/node-provider'\s*\)\s*\{\s*return runtimeRoute/);
});

// #76 (员工一号): the contract of the generation route's `shape` — absent when the flow
// is shape-clean, an array (each entry naming its node) when it is not; the page reads
// "no key" and "a list" both without error.
test('#76 /homer/pipeline: no shape problems means no `shape` key; problems mean an array naming the node', async () => {
  // shape-clean: write a prompt (pure transform, cached) → draw → archive, a valid flow
  const clean = ['id: clean', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start',
    '    params:', '      goal: { type: string, default: "x" }',
    '  - id: prompt', '    uses: block:design@1', '    cache: reuse', '    with:', '      request: "写提示词：{{params.goal}}"',
    '  - id: draw', '    uses: block:design@1', '    with:', '      request: "画图：把刚才的提示词画成猫骑自行车"',
    '  - id: collect', '    type: archive', '    include: ["**/*.html"]', 'edges:', '  - { from: start, to: prompt }', '  - { from: prompt, to: draw }', '  - { from: draw, to: collect }'].join('\n');
  const p1 = project({ answer: `一个流程。\n${F}yaml\n${clean}\n${F}` });
  const s1 = await serve(p1.root);
  try {
    const r = await post(s1.port, '/homer/pipeline', { question: '写提示词再画图' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.errors, []);
    assert.ok(r.body.yaml);
    assert.equal('shape' in r.body, false, 'a clean flow has no shape key at all');
  } finally {
    s1.s.close();
  }
  // problems: one agent with three jobs, no archive
  const bad = ['id: bad', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start',
    '  - id: all', '    uses: block:design@1', '    with:', '      request: "写提示词并画图、再评价结果"',
    'edges:', '  - { from: start, to: all }'].join('\n');
  const p2 = project({ answer: `一个流程。\n${F}yaml\n${bad}\n${F}` });
  const s2 = await serve(p2.root);
  try {
    const r = await post(s2.port, '/homer/pipeline', { question: '做一条流程' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(Array.isArray(r.body.shape) && r.body.shape.length >= 2, JSON.stringify(r.body.shape));
    const multi = r.body.shape.find((x) => x.code === 'E_SHAPE_MULTI_JOB');
    assert.ok(multi && multi.node === 'all', JSON.stringify(r.body.shape));
    assert.ok(r.body.shape.some((x) => x.code === 'E_SHAPE_NO_ARCHIVE'));
    // suggestions never become validator errors, and the YAML is still offered
    assert.deepEqual(r.body.errors, []);
    assert.ok(r.body.yaml);
  } finally {
    s2.s.close();
  }
});
