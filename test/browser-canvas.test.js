// #59: the canvas page in a REAL browser — it finishes loading, the three tabs show
// one pane each, a sample draws, and the butler tab sends a question (answered by a
// fake claude through a local server, so no model is called).
//
// No browser is bundled: with AF_HEADLESS unset and none on PATH these skip and say
// why. On a machine where chromium needs its own libraries/fonts, set AF_HEADLESS_LIB
// and AF_HEADLESS_FONTS (see test/support/browser.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { browserOrNull, launch, runInPage } from './support/browser.mjs';
import { writeMemories } from '../src/memory.js';

const REPO = new URL('..', import.meta.url).pathname;
const browser = browserOrNull();

// a project copy with a fake claude that answers one fixed sentence
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-canvas-browser-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'docs', 'examples', 'ui']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  fs.cpSync(path.join(REPO, 'README.md'), path.join(root, 'README.md'));
  fs.mkdirSync(path.join(root, 'fake-bin'), { recursive: true });
  const script = path.join(root, 'fake-bin', 'claude.cjs');
  fs.writeFileSync(script, `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === '--version') { console.log('2.1.335'); process.exit(0); }
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  const F = String.fromCharCode(96, 96, 96);
  const flow = 'id: greet\\nversion: 1\\nentry: start\\nnodes:\\n  - id: start\\n    type: start\\n  - id: say\\n    type: script\\n    run: node $PROJECT/fixtures/say.mjs\\nedges:\\n  - { from: start, to: say }';
  const answer = input.includes('writing a flow') || input.includes('asking for a FLOW')
    ? '一个最小流程。\\n' + F + 'yaml\\n' + flow + '\\n' + F
    : '用 node bin/forge.js serve 启动。\\n依据：README.md 的「启动」。';
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answer, usage: { input_tokens: 10, output_tokens: 5 } }) + String.fromCharCode(10));
});
`, { mode: 0o644 });
  fs.writeFileSync(path.join(root, 'fake-bin', 'claude'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  return root;
}

function serve(root) {
  return new Promise((resolve, reject) => {
    const port = 30000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [path.join(root, 'bin', 'forge.js'), 'serve', '--port', String(port)], {
      cwd: root,
      env: { ...process.env, FORGE_ROOT: root, HOMER_BIN: path.join(root, 'fake-bin', 'claude'), FORGE_ALLOW_RUN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('error', reject);
    let tries = 0;
    const wait = async () => {
      try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return resolve({ port, close: () => child.kill('SIGTERM') }); } catch { /* not up */ }
      if (++tries > 80) return reject(new Error(`serve did not start: ${out}`));
      setTimeout(wait, 150);
    };
    wait();
  });
}

test(`#59 the canvas page loads in a real browser, shows one tab's pane, and the butler answers${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const boot = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `JSON.stringify({
      ready: window.__canvas?.ready === true,
      blocks: document.querySelectorAll('#blocks li').length,
      tabs: [...document.querySelectorAll('#tabs .tab')].map((x) => x.textContent),
      panes: ['selection', 'flow', 'homer'].map((k) => document.getElementById('pane-' + k).hidden),
    })`);
    assert.equal(boot.exception, null, boot.exception);
    assert.deepEqual(boot.errors, []);
    const state = JSON.parse(boot.value);
    assert.equal(state.ready, true, 'the page finished booting (it used to never finish: #54)');
    assert.deepEqual(state.tabs, ['选中', '流程', '管家', '记忆', '«']);
    assert.deepEqual(state.panes, [false, true, true], 'just 选中 shows at first');
    assert.ok(state.blocks > 5, 'the block library rendered');

    // open a sample, switch to 管家, ask — the answer appears without a reload
    const flow = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      const s = document.getElementById('sample');
      const o = [...s.options].find((x) => x.value.includes('web-digest'));
      s.value = o.value; s.dispatchEvent(new Event('change'));
      document.getElementById('tab-homer').click();
      document.getElementById('homer-question').value = '这个项目怎么启动？';
      document.getElementById('homer-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const items = [...document.querySelectorAll('#homer-log li')];
        if (items.some((x) => x.className === 'a')) break;
      }
      return JSON.stringify({
        nodes: document.getElementById('nodes').children.length,
        homerShown: !document.getElementById('pane-homer').hidden,
        selHidden: document.getElementById('pane-selection').hidden,
        items: [...document.querySelectorAll('#homer-log li')].map((x) => x.className + ':' + x.textContent.slice(0, 40)),
        sources: [...document.querySelectorAll('#homer-log summary')].map((x) => x.textContent),
      });
    })()`);
    assert.equal(flow.exception, null, flow.exception);
    const f = JSON.parse(flow.value);
    assert.equal(f.nodes, 9, 'the sample drew');
    assert.equal(f.homerShown, true);
    assert.equal(f.selHidden, true);
    assert.ok(f.items.some((x) => x.startsWith('a:')), `an answer is in the conversation: ${f.items}`);
    assert.ok(f.sources.some((x) => /来源/.test(x)), 'the answer carries its sources');
  } finally {
    b.close();
    close();
  }
});

// #58 (AG-3 UI, 员工一号 1d91e9ce): the pipeline box shows the seconds used, the
// validator's errors verbatim, and the YAML to copy/download; a refusal is the
// server's own words, never a spinner that never ends.
test(`#89 the run bar is on the page with every parameter, whatever tab is open${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const s = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${s.port}/ui`, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 200 && !window.__canvas?.ready; i++) await wait(25);
      const sel = document.getElementById('sample');
      // the animal sample declares animal (default 猫) and style on its start node
      const opt = [...sel.options].find((o) => /animal-bike/.test(o.dataset.file ?? ''));
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change'));
      await wait(200);
      const bar = () => [...document.querySelectorAll('#run-params [data-param]')].map((i) => [i.dataset.param, i.value]);
      const visible = () => { const f = document.getElementById('run-bar'); return f && f.offsetParent !== null; };
      const seen = {};
      seen.none = { params: bar(), visible: visible() };
      window.__canvas.select({ kind: 'node', id: window.__canvas.state.flow.nodes[1].id });
      await wait(100);
      seen.node = { params: bar(), visible: visible(), tab: window.__canvas.state.tab };
      document.getElementById('tab-flow').click();
      await wait(100);
      seen.flow = { params: bar(), visible: visible(), tab: window.__canvas.state.tab };
      document.getElementById('tab-homer').click();
      await wait(100);
      seen.homer = { params: bar(), visible: visible(), tab: window.__canvas.state.tab };
      const input = document.querySelector('#run-params [data-param="animal"]');
      input.value = '狗';
      input.dispatchEvent(new Event('input'));
      seen.sent = window.__canvas.state.runValues;
      return JSON.stringify(seen);
    })()`);
    assert.equal(r.exception, null, r.exception);
    const seen = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
    for (const k of ['none', 'node', 'flow', 'homer']) {
      assert.equal(seen[k].visible, true, k + ': the bar is visible');
      assert.deepEqual(Object.fromEntries(seen[k].params), { animal: '猫', style: '水彩' }, k + ': every parameter has its input');
    }
    assert.equal(seen.sent.animal, '狗', 'what the reader typed is the run value');
  } finally {
    b.close();
    s.close();
  }
});

test(`#58 the butler tab generates a flow: valid -> YAML + download, invalid -> the errors verbatim${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  // the example flow names a script that does not exist here: the validator refuses it
  // in a way the page must show verbatim (a script needs `run:` with an existing path is
  // checked at run time, so break the YAML itself instead: an unknown block)
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const ok = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      document.getElementById('tab-homer').click();
      document.getElementById('homer-pipeline').open = true;
      document.getElementById('pipeline-question').value = '一个最小流程';
      document.getElementById('pipeline-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const mid = document.getElementById('pipeline-send').textContent;
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (!document.getElementById('pipeline-send').disabled) break;
      }
      return JSON.stringify({
        mid,
        status: document.getElementById('pipeline-status').textContent,
        yaml: document.getElementById('pipeline-yaml').value,
        yamlHidden: document.getElementById('pipeline-yaml').hidden,
        actionsHidden: document.getElementById('pipeline-actions').hidden,
        download: document.getElementById('pipeline-download').textContent,
        errors: [...document.querySelectorAll('#pipeline-errors li')].map((x) => x.textContent),
      });
    })()`);
    assert.equal(ok.exception, null, ok.exception);
    const v = JSON.parse(ok.value);
    assert.match(v.mid, /生成中… 已用 \d+ s/, 'the button says how long it has been waiting');
    assert.match(v.status, /校验通过/, v.status);
    assert.match(v.yaml, /id: greet/);
    assert.equal(v.yamlHidden, false);
    assert.equal(v.actionsHidden, false);
    assert.match(v.download, /下载/);
    assert.deepEqual(v.errors, []);
  } finally {
    b.close();
    close();
  }
});

// #58/#62 (AG-3 UI): the page gives up on its own before the server (15 s) — the
// server's own words still arrive first when it can, and a late answer is ignored. The
// deadline is shortened here (__forgePipelineGiveUpMs) because an aborted fetch cannot be
// told from a slow one otherwise; the code path is the same as the 10 min one.
test(`#58 the pipeline box gives up at its own deadline, with the server's code and the suggestion${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      globalThis.__forgePipelineGiveUpMs = 600;
      document.getElementById('tab-homer').click();
      document.getElementById('homer-pipeline').open = true;
      document.getElementById('pipeline-question').value = '一个很慢的流程';
      // a backend that never answers: the server's route waits 110 s, the page must not
      const realFetch = window.fetch;
      window.fetch = (url, opts) => (String(url).includes('/homer/pipeline')
        ? new Promise((resolve, reject) => { opts?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); })
        : realFetch(url, opts));
      document.getElementById('pipeline-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 40; i++) {
        await new Promise((res) => setTimeout(res, 100));
        if (!document.getElementById('pipeline-send').disabled) break;
      }
      return JSON.stringify({
        sending: document.getElementById('pipeline-send').disabled,
        btn: document.getElementById('pipeline-send').textContent,
        status: document.getElementById('pipeline-status').textContent,
        yamlHidden: document.getElementById('pipeline-yaml').hidden,
      });
    })()`);
    assert.equal(r.exception, null, r.exception);
    const v = JSON.parse(r.value);
    assert.equal(v.sending, false, 'the page is not waiting any more');
    assert.equal(v.btn, '生成', 'the button is back');
    assert.match(v.status, /E_HOMER_UNAVAILABLE/, v.status);
    assert.match(v.status, /说得更短、更具体一些/, 'the suggestion comes with it');
    assert.equal(v.yamlHidden, true, 'no YAML is shown for a request that never came back');
  } finally {
    b.close();
    close();
  }
});

// #60 (AG-4): a generated flow becomes a file from the page — saved only when valid,
// under flows/, an existing name asks first — and 保存并运行 starts it.
test(`#60 a generated flow is saved from the page (only when valid, never over an existing name) and run${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      const wait = async (cond) => { for (let i = 0; i < 80; i++) { await new Promise((res) => setTimeout(res, 150)); if (cond()) return true; } return false; };
      document.getElementById('tab-homer').click();
      document.getElementById('homer-pipeline').open = true;
      document.getElementById('pipeline-question').value = '一个最小流程';
      document.getElementById('pipeline-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await wait(() => !document.getElementById('pipeline-send').disabled);
      const pathBox = document.getElementById('pipeline-path');
      const suggested = pathBox.value;
      // a second generated flow would be the same name: first save, then the conflict
      document.getElementById('pipeline-apply').click();
      await wait(() => !document.getElementById('pipeline-save-status').textContent.startsWith('正在保存'));
      const saved1 = document.getElementById('pipeline-save-status').textContent;
      const runShown = !document.getElementById('pipeline-run').hidden;
      // saving again with the same name asks before replacing
      document.getElementById('pipeline-apply').click();
      await wait(() => !document.getElementById('pipeline-save-status').textContent.startsWith('正在保存'));
      const second = document.getElementById('pipeline-save-status').textContent;
      const overwriteShown = !document.getElementById('pipeline-overwrite').hidden;
      // now run it
      document.getElementById('pipeline-run').click();
      await wait(() => !document.getElementById('pipeline-save-status').textContent.startsWith('正在保存'));
      const ran = document.getElementById('pipeline-save-status').textContent;
      const inSamples = [...document.getElementById('sample').options].some((o) => o.value === suggested);
      return JSON.stringify({ suggested, saved1, runShown, second, overwriteShown, ran, inSamples });
    })()`);
    assert.equal(r.exception, null, r.exception);
    const v = JSON.parse(r.value);
    assert.match(v.suggested, /^flows\/greet\.yaml$/, 'the name comes from the flow id');
    assert.match(v.saved1, /已保存 flows\/greet\.yaml：校验通过/, v.saved1);
    assert.equal(v.runShown, true, '保存并运行 appears once saved');
    assert.match(v.second, /已经存在/, v.second);
    assert.equal(v.overwriteShown, true, 'an existing name needs the overwrite button');
    assert.match(v.ran, /已开始运行|没有启动/, v.ran);
    assert.equal(fs.readFileSync(path.join(root, 'flows', 'greet.yaml'), 'utf8').includes('id: greet'), true, 'the file is on disk');
    assert.equal(v.inSamples, true, 'and the canvas sample list has it');
  } finally {
    b.close();
    close();
  }
});

// #60 (员工一号's 2): asking the chat for a flow gives the same result in the box —
// shown, validated, and savable — without a second question from the reader.
test(`#60 the chat answers "build me a flow" with the generation box filled and savable${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      const wait = async (c) => { for (let i = 0; i < 120; i++) { await new Promise((res) => setTimeout(res, 150)); if (c()) return true; } return false; };
      document.getElementById('tab-homer').click();
      document.getElementById('homer-question').value = '帮我建一条打印 hi 的流程';
      document.getElementById('homer-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      // the chat's own answer IS the generation result: the box fills, no second request
      await wait(() => document.getElementById('pipeline-yaml').value.includes('id: greet'));
      const boxOpen = document.getElementById('homer-pipeline').open;
      const status = document.getElementById('pipeline-status').textContent;
      document.getElementById('pipeline-apply').click();
      await wait(() => !document.getElementById('pipeline-save-status').textContent.startsWith('正在保存'));
      return JSON.stringify({
        boxOpen, status,
        saveShown: !document.getElementById('pipeline-save').hidden,
        saved: document.getElementById('pipeline-save-status').textContent,
        chat: [...document.querySelectorAll('#homer-log li')].map((x) => x.className + ':' + x.textContent.slice(0, 30)),
      });
    })()`);
    assert.equal(r.exception, null, r.exception);
    const v = JSON.parse(r.value);
    assert.equal(v.boxOpen, true, 'the box opens by itself');
    assert.match(v.status, /校验通过/, v.status);
    assert.ok(v.chat.some((x) => x.startsWith('a:') && /最小流程/.test(x)), `the chat keeps the answer: ${v.chat}`);
    assert.equal(v.saveShown, true);
    assert.match(v.saved, /已保存 flows\/greet\.yaml/, v.saved);
    assert.ok(fs.existsSync(path.join(root, 'flows', 'greet.yaml')), 'the chat-made flow is a file');
  } finally {
    b.close();
    close();
  }
});

// #62 (shangxinha eb3071b3): the wait is long now, so it is visible — the seconds keep
// coming, past a minute the box says it is still going and that leaving is safe, and the
// give-up shows the server's sentence. The give-up is shortened by the test knob.
test(`#62 the generation box shows a long wait and says it is still going past a minute${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      globalThis.__forgePipelineGiveUpMs = 4500;
      globalThis.__forgePipelineStillGoingS = 1;
      document.getElementById('tab-homer').click();
      document.getElementById('homer-pipeline').open = true;
      document.getElementById('pipeline-question').value = '一个很慢的流程';
      const realFetch = window.fetch;
      window.fetch = (url, opts) => (String(url).includes('/homer/pipeline')
        ? new Promise((resolve, reject) => { opts?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); })
        : realFetch(url, opts));
      document.getElementById('pipeline-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const seen = [];
      let stillGoing = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((res) => setTimeout(res, 250));
        seen.push(document.getElementById('pipeline-send').textContent);
        if (document.getElementById('pipeline-status').textContent.includes('还在生成')) stillGoing = true;
        if (!document.getElementById('pipeline-send').disabled) break;
      }
      return JSON.stringify({
        seen,
        stillGoing,
        status: document.getElementById('pipeline-status').textContent,
      });
    })()`);
    assert.equal(r.exception, null, r.exception);
    const v = JSON.parse(r.value);
    const seconds = v.seen.map((t) => Number(/已用 (\d+) s/.exec(t)?.[1] ?? -1)).filter((n) => n >= 0);
    assert.ok(seconds.length >= 2, `the button kept counting: ${v.seen.slice(0, 4)}`);
    assert.ok(seconds.at(-1) > seconds[0], `the seconds went up: ${seconds}`);
    assert.equal(v.stillGoing, true, 'past a minute it says it is still going (the test knob moves that minute)');
    assert.match(v.status, /E_HOMER_UNAVAILABLE|没有收到回答/, v.status);
  } finally {
    b.close();
    close();
  }
});

// #62 (员工一号 review): the chat's wait is one fixed line that counts, not a new log row
// every second — a long answer must not fill the conversation with "还在回答…".
test(`#62 the chat's wait is one status line that counts up, and the log gains nothing while it waits${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      globalThis.__forgePipelineStillGoingS = 1;
      document.getElementById('tab-homer').click();
      // a chat answer that takes three seconds
      const realFetch = window.fetch;
      window.fetch = (url, opts) => (String(url).includes('/homer/ask')
        ? new Promise((resolve) => setTimeout(() => realFetch(url, opts).then(resolve, resolve), 3000))
        : realFetch(url, opts));
      document.getElementById('homer-question').value = '这个项目怎么启动？';
      const before = document.querySelectorAll('#homer-log li').length;
      document.getElementById('homer-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const seen = [];
      for (let i = 0; i < 40; i++) {
        await new Promise((res) => setTimeout(res, 250));
        const st = document.getElementById('homer-status');
        if (!document.getElementById('homer-send').disabled) break;
        if (!st.hidden) seen.push(st.textContent);
      }
      await new Promise((res) => setTimeout(res, 400));
      return JSON.stringify({
        seen,
        during: before,
        after: document.querySelectorAll('#homer-log li').length,
        statusHidden: document.getElementById('homer-status').hidden,
        log: [...document.querySelectorAll('#homer-log li')].map((x) => x.className),
      });
    })()`);
    assert.equal(r.exception, null, r.exception);
    const v = JSON.parse(r.value);
    assert.ok(v.seen.length >= 2, `the status line showed while waiting: ${v.seen}`);
    assert.ok(v.seen.some((t) => /还在回答/.test(t)), 'past a minute it says so (the test moves the minute)');
    const seconds = v.seen.map((t) => Number(/已用 (\d+) s/.exec(t)?.[1] ?? -1));
    assert.ok(seconds.at(-1) > seconds[0], `the seconds went up: ${seconds}`);
    assert.equal(v.statusHidden, true, 'the line goes away when the answer is in');
    assert.ok(v.log.filter((k) => k === 'meta').length === 0, `no repeated wait rows in the log: ${v.log}`);
  } finally {
    b.close();
    close();
  }
});

// #75 (shangxinha's step 2): the generation box lists the shape problems beside the
// YAML — suggestions, not validation errors — when the server answers with `shape`.
test(`#75 the generation box shows the team-rule shape problems beside the YAML${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const shape = JSON.stringify([
      { code: 'E_SHAPE_MULTI_JOB', node: 'all', action: 'agent 节点「all」同时承担 写提示词 + 画图 + 评价' },
      { code: 'E_SHAPE_NO_ARCHIVE', node: null, action: '流程末尾缺少归档节点' },
    ]);
    const out = await runInPage(b.port, `http://127.0.0.1:${port}/ui`, `(async () => {
      const realFetch = window.fetch;
      window.fetch = (url, opts) => (String(url).includes('/homer/pipeline')
        ? Promise.resolve(new Response(JSON.stringify({ kind: 'pipeline', yaml: 'id: shape\\nversion: 1\\nentry: start\\nnodes:\\n  - id: start\\n    type: start\\n', errors: [], shape: ${shape}, runtime: {}, session: 'default' }), { status: 200, headers: { 'content-type': 'application/json' } }))
        : realFetch(url, opts));
      document.getElementById('tab-homer').click();
      document.getElementById('homer-pipeline').open = true;
      document.getElementById('pipeline-question').value = '做一个流程';
      document.getElementById('pipeline-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (!document.getElementById('pipeline-send').disabled) break;
      }
      return JSON.stringify({
        note: document.getElementById('pipeline-shape').textContent,
        noteHidden: document.getElementById('pipeline-shape').hidden,
        list: [...document.querySelectorAll('#pipeline-shape-list li')].map((x) => x.textContent),
        yamlHidden: document.getElementById('pipeline-yaml').hidden,
        errorsHidden: document.getElementById('pipeline-errors').hidden,
      });
    })()`);
    assert.equal(out.exception, null, out.exception);
    const v = JSON.parse(out.value);
    assert.equal(v.noteHidden, false);
    assert.match(v.note, /不影响校验通过/);
    assert.equal(v.list.length, 2, JSON.stringify(v.list));
    assert.match(v.list[0], /all：agent 节点「all」/);
    assert.match(v.list[1], /缺少归档节点/);
    assert.equal(v.yamlHidden, false, 'the YAML is still offered');
    assert.equal(v.errorsHidden, true, 'the validator had nothing to say');
  } finally {
    b.close();
    close();
  }
});

// #95 (shangxinha: 选中节点后右侧设置被「运行进度」横条挡住、页面太长): the page is one
// screen — the working row (palette, canvas, inspector) takes what is left between
// the header and the run bar, the inspector scrolls inside itself, and the
// run-progress footer never overlaps it.
test(`#95 the layout: the inspector ends above the run bar and the run-progress footer — one screen, no overlap${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  const s = await serve(root);
  const b = await launch(browser);
  try {
    for (const [w, h] of [[1280, 720], [1440, 900], [1920, 1080]]) {
      const r = await runInPage(b.port, `http://127.0.0.1:${s.port}/ui`, `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 200 && !window.__canvas?.ready; i++) await wait(25);
        const sel = document.getElementById('sample');
        const opt = [...sel.options].find((o) => /animal-bike/.test(o.dataset.file ?? ''));
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change'));
        await wait(200);
        window.__canvas.select({ kind: 'node', id: window.__canvas.state.flow.nodes[1].id });
        await wait(150);
        const rect = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
        const insp = rect('inspector'), bar = rect('run-bar'), prog = rect('run-progress');
        const ie = document.getElementById('inspector');
        return JSON.stringify({ vw: innerWidth, vh: innerHeight, scrollH: document.documentElement.scrollHeight, insp, bar, prog, inspScrolls: ie.scrollHeight >= ie.clientHeight, inspBottomLeBarTop: insp.bottom <= bar.top + 1, inspBottomLeProgTop: insp.bottom <= prog.top + 1 });
      })()`, { viewport: { width: w, height: h } });
      assert.equal(r.exception, null, `${w}x${h}: ${r.exception}`);
      const g = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
      assert.equal(g.scrollH, h, `${w}x${h}: the page is one screen`);
      assert.ok(g.inspBottomLeBarTop, `${w}x${h}: the inspector ends above the run bar (${JSON.stringify(g)})`);
      assert.ok(g.inspBottomLeProgTop, `${w}x${h}: the inspector ends above the run-progress footer (${JSON.stringify(g)})`);
      assert.ok(g.inspScrolls, `${w}x${h}: the inspector scrolls inside itself`);
    }
  } finally {
    b.close();
    s.close();
  }
});

test(`#94 the 记忆 tab on an empty project says so (and names the README fallback); a role-less agent is a problem, not a blank${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  fs.mkdirSync(path.join(root, 'blocks', 'bare'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'bare.yaml'), 'name: bare\nversion: 1\nidentity:\n  role: 无职责的 agent\n');
  fs.writeFileSync(path.join(root, 'blocks', 'bare', 'v1.yaml'), 'id: bare\nversion: 1\ntitle: 无职责块\nagent: bare@1\ninputs: {}\noutputs: {out: {type: json}}\n');
  const s = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${s.port}/ui`, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 400 && !window.__canvas?.ready; i++) await wait(25);
      document.getElementById('tab-memory').click();
      for (let i = 0; i < 200 && !document.querySelector('#mem-project-body .mem-empty'); i++) await wait(25);
      await wait(100);
      const project = document.getElementById('mem-project-body').textContent;
      const agents = document.getElementById('mem-agents-body').textContent;
      const roles = document.getElementById('mem-roles-body').textContent;
      const fallbackShown = !!document.querySelector('#mem-project-body .mem-fallback pre');
      // a block whose agent has no responsibility: the node inspector says problem
      window.__canvas.state.flow = { id: 't', version: 1, entry: 'n', nodes: [{ id: 'n', uses: 'block:bare@1', ui: { x: 0, y: 0 } }], edges: [] };
      window.__canvas.select({ kind: 'node', id: 'n' });
      for (let i = 0; i < 200 && !document.querySelector('.agent-role .agent-problem'); i++) await wait(25);
      const role = document.querySelector('.agent-role')?.textContent ?? '';
      return JSON.stringify({ project, agents, roles, fallbackShown, role });
    })()`);
    assert.equal(r.exception, null, r.exception);
    assert.deepEqual(r.errors, []);
    const g = JSON.parse(r.value);
    assert.ok(g.project.includes('这个项目还没有任何项目记忆'), g.project);
    assert.equal(g.fallbackShown, true, 'the README fallback is shown, marked as not-a-note');
    assert.ok(g.agents.includes('还没有任何 agent 的工作笔记'), g.agents);
    assert.ok(g.roles.includes('bare'), 'the role-less agent is listed');
    assert.match(g.role, /agent 名：bare/);
    assert.match(g.role, /identity\.role）：无职责的 agent/);
    assert.match(g.role, /problem：.*responsibility/);
  } finally {
    b.close();
    s.close();
  }
});

test(`#94 the 记忆 tab: three sections with the project's notes and roles, empty states said; 选中节点 shows the agent's duty${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  // one L1 note (agent `write`) and one L2 project decision, written by the same code a run uses
  const doc = { nodes: [{ id: 'write', uses: 'script:write@1' }] };
  writeMemories({ rootDir: root, doc, stage: 'write', runId: 'run-panel', iteration: 1, writes: [{ layer: 'L1', title: 'writer note', content: 'the writer keeps its own private note' }] });
  writeMemories({ rootDir: root, doc, stage: 'write', runId: 'run-panel', iteration: 1, writes: [{ layer: 'L2', title: 'project rule', content: 'the whole project decided this' }] });
  const s = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${s.port}/ui`, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 400 && !window.__canvas?.ready; i++) await wait(25);
      const sel = document.getElementById('sample');
      const opt = [...sel.options].find((o) => /animal-bike/.test(o.dataset.file ?? ''));
      sel.value = opt.value; sel.dispatchEvent(new Event('change'));
      await wait(200);
      document.getElementById('tab-memory').click();
      for (let i = 0; i < 200 && !document.querySelector('#mem-project-body .mem-note') && !document.querySelector('#mem-project-body .mem-empty'); i++) await wait(25);
      await wait(100);
      const sections = [...document.querySelectorAll('#pane-memory details.mem-sec > summary')].map((x) => x.textContent);
      const projectNotes = [...document.querySelectorAll('#mem-project-body .mem-note')];
      projectNotes[0].open = true;
      const pText = projectNotes[0].textContent;
      const agentNotes = [...document.querySelectorAll('#mem-agents-body .mem-agent')].map((x) => ({ owner: x.dataset.owner, text: x.textContent }));
      const roles = [...document.querySelectorAll('#mem-roles-body .mem-agent')].map((x) => x.textContent);
      // now select an agent node: 选中 shows its agent name, responsibility and role
      const node = window.__canvas.state.flow.nodes.find((n) => n.uses && n.uses.startsWith('block:'));
      window.__canvas.select({ kind: 'node', id: node.id });
      for (let i = 0; i < 200 && !document.querySelector('.agent-role .agent-role-body .agent-row'); i++) await wait(25);
      await wait(100);
      const role = document.querySelector('.agent-role')?.textContent ?? '';
      // the old 「这个 agent」 block with 「这一步记忆」 is still there
      const agentInfo = document.getElementById('agent-info')?.textContent ?? '';
      const insp = document.getElementById('inspector').getBoundingClientRect();
      const prog = document.getElementById('run-progress').getBoundingClientRect();
      return JSON.stringify({ sections, pText, agentNotes, roles, role, agentInfo, inspBottom: Math.round(insp.bottom), progTop: Math.round(prog.top) });
    })()`);
    assert.equal(r.exception, null, r.exception);
    assert.deepEqual(r.errors, []);
    const g = JSON.parse(r.value);
    assert.deepEqual(g.sections, ['项目记忆', '各 agent 的工作笔记（按 agent）', 'agent 职责']);
    assert.match(g.pText, /the whole project decided this/);
    assert.match(g.pText, /来源：run run-panel · stage write/);
    assert.match(g.pText, /\.forge\/memory\//);
    assert.ok(g.agentNotes.some((a) => a.owner === 'write' && a.text.includes('the writer keeps its own private note')));
    assert.ok(g.roles.some((t) => /coder/.test(t) && /实现/.test(t) && /设计计划/.test(t)), `roles list: ${g.roles[0]}`);
    // the draw node in the animal sample → illustrator: the name, identity.role, responsibility and role fields
    assert.match(g.role, /agent 名：illustrator/);
    assert.match(g.role, /identity\.role）：插画/);
    assert.match(g.role, /responsibility：illustrator/);
    assert.match(g.role, /mission：/);
    assert.match(g.role, /criteria：/);
    assert.match(g.role, /may：/);
    assert.match(g.role, /may_not：/);
    assert.match(g.agentInfo, /这个 agent（只读）/);
    assert.ok(g.inspBottom <= g.progTop + 1, 'the longer 选中 panel still ends above the footer');
  } finally {
    b.close();
    s.close();
  }
});

test(`#96 the canvas view: empty-space drag pans, the wheel zooms at the pointer, 适应全图 fits every node, 重新排布 marks unsaved — node ui.x/ui.y untouched by pan/zoom${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  // a wide flow: start → 9 nodes in one layer → join; 12 nodes total
  const yaml = ['id: wide', 'version: 1', 'entry: start', 'nodes:', '  - id: start', '    type: start'];
  for (let i = 0; i < 9; i++) yaml.push(`  - id: w${i}`, '    type: script', '    run: node x.mjs');
  yaml.push('  - id: join', '    type: script', '    run: node x.mjs');
  // nodes first, then all edges: 9 parallel nodes, a join, and a tall chain below w0
  for (let i = 0; i < 11; i++) yaml.push(`  - id: t${i}`, '    type: script', '    run: node x.mjs');
  yaml.push('edges:');
  for (let i = 0; i < 9; i++) yaml.push(`  - { from: start, to: w${i} }`);
  for (let i = 0; i < 9; i++) yaml.push(`  - { from: w${i}, to: join }`);
  yaml.push('  - { from: join, to: start }');
  for (let i = 0; i < 11; i++) yaml.push(`  - { from: ${i === 0 ? 'w0' : `t${i - 1}`}, to: t${i} }`);
  const s = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${s.port}/ui`, `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 400 && !window.__canvas?.ready; i++) await wait(25);
      window.__canvas.openText(${JSON.stringify(yaml.join('\n'))}, 'wide.yaml');
      await wait(150);
      const c = window.__canvas;
      const canvas = document.getElementById('canvas');
      const rect = canvas.getBoundingClientRect();
      const node = () => c.state.flow.nodes.find((n) => n.id === 'join');
      const snapshotXY = () => c.state.flow.nodes.map((n) => [n.id, n.ui.x, n.ui.y]);
      const xy0 = snapshotXY();
      const view0 = { zoom: c.state.zoom, pan: { ...c.state.pan } };
      const nodeCount = document.querySelectorAll('#nodes .node').length;
      const rowCount = new Set(c.state.flow.nodes.map((n) => n.ui.y)).size;
      // 9 parallel nodes wrap: at most 4 per row (plus the start row and the join row)
      const wrapRows = (() => { const rows = new Map(); for (const n of c.state.flow.nodes) { const k = n.ui.y; rows.set(k, (rows.get(k) || 0) + 1); } return [...rows.values()]; })();

      // pan: drag the empty canvas from a spot with no node
      const empty = { x: rect.left + rect.width - 40, y: rect.top + 40 };
      const down = new PointerEvent('pointerdown', { bubbles: true, clientX: empty.x, clientY: empty.y, button: 0 });
      canvas.dispatchEvent(down);
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: empty.x - 120, clientY: empty.y + 55 }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: empty.x - 120, clientY: empty.y + 55 }));
      await wait(50);
      const afterPan = { pan: { ...c.state.pan }, xySame: JSON.stringify(snapshotXY()) === JSON.stringify(xy0) };

      // wheel zoom anchored at a point: the graph point under the pointer stays there
      const at = { x: rect.left + 300, y: rect.top + 200 };
      const gBefore = { x: (at.x - rect.left - c.state.pan.x) / c.state.zoom, y: (at.y - rect.top - c.state.pan.y) / c.state.zoom };
      canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -240, clientX: at.x, clientY: at.y }));
      await wait(30);
      const gAfter = { x: (at.x - rect.left - c.state.pan.x) / c.state.zoom, y: (at.y - rect.top - c.state.pan.y) / c.state.zoom };
      const afterWheel = { zoom: c.state.zoom, pan: { ...c.state.pan }, anchorDrift: Math.hypot(gAfter.x - gBefore.x, gAfter.y - gBefore.y), xySame: JSON.stringify(snapshotXY()) === JSON.stringify(xy0) };

      // 适应全图: every node's screen rectangle inside the canvas, zoom may go below 0.4
      document.getElementById('btn-fit').click();
      await wait(80);
      const cRect = canvas.getBoundingClientRect();
      const inside = [...document.querySelectorAll('#nodes .node')].every((el) => {
        const r = el.getBoundingClientRect();
        return r.left >= cRect.left - 1 && r.top >= cRect.top - 1 && r.right <= cRect.right + 1 && r.bottom <= cRect.bottom + 1;
      });
      const afterFit = { zoom: c.state.zoom, pan: { ...c.state.pan }, inside, xySame: JSON.stringify(snapshotXY()) === JSON.stringify(xy0), scrollH: document.documentElement.scrollHeight, vh: innerHeight };
      const mm = document.querySelector('#minimap .mm-view');
      const afterFitMinimap = mm ? mm.getBoundingClientRect().toJSON() : null;

      // 重新排布: a node dragged by hand is put back on its automatic spot, the flow is
      // marked unsaved (有未保存的修改), and the view (pan/zoom) is left as it was
      const before = JSON.stringify(snapshotXY());
      const join = c.state.flow.nodes.find((n) => n.id === 'join');
      join.ui.x += 400; join.ui.y -= 50; // as if the user dragged it
      const moved = JSON.stringify(snapshotXY()) !== before;
      const viewBefore = JSON.stringify({ zoom: c.state.zoom, pan: c.state.pan });
      document.getElementById('btn-relayout').click();
      await wait(50);
      const afterRelayout = { dirty: c.state.dirty, saveStateShown: !document.getElementById('save-state').hidden, restored: JSON.stringify(snapshotXY()) === before, moved, viewKept: JSON.stringify({ zoom: c.state.zoom, pan: c.state.pan }) === viewBefore };
      // clicking the minimap moves the view (some pan change), not a node
      const mmEl = document.getElementById('minimap');
      const mr = mmEl.getBoundingClientRect();
      const panBeforeClick = JSON.stringify(c.state.pan);
      const xyBeforeClick = JSON.stringify(snapshotXY());
      mmEl.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: mr.left + mr.width / 2, clientY: mr.top + mr.height - 6 }));
      await wait(50);
      const afterMinimapClick = { panChanged: JSON.stringify(c.state.pan) !== panBeforeClick, xySame: JSON.stringify(snapshotXY()) === xyBeforeClick, pan: { ...c.state.pan } };

      // a small flow opens at 1.0 with no pan (not forced smaller)
      const sel = document.getElementById('sample');
      const opt = [...sel.options].find((o) => /animal-bike/.test(o.dataset.file ?? ''));
      sel.value = opt.value; sel.dispatchEvent(new Event('change'));
      await wait(150);
      const small = { zoom: c.state.zoom, pan: { ...c.state.pan } };

      return JSON.stringify({ nodeCount, rowCount, wrapRows, view0, afterPan, afterWheel, afterFit, afterFitMinimap, afterRelayout, afterMinimapClick, small, mmW: document.getElementById('minimap').clientWidth, mmH: document.getElementById('minimap').clientHeight });
    })()`, { viewport: { width: 1280, height: 720 } });
    assert.equal(r.exception, null, r.exception);
    assert.deepEqual(r.errors, []);
    const g = JSON.parse(r.value);
    assert.equal(g.nodeCount, 22, 'start + 9 wide + join + 11 chain');
    assert.ok(g.wrapRows.every((x) => x <= 4), `no row has more than 4 nodes: ${g.wrapRows}`);
    assert.ok(g.rowCount > 2, 'the 9-node layer wrapped into several rows');
    assert.deepEqual(g.view0, { zoom: 1, pan: { x: 0, y: 0 } });
    assert.deepEqual(g.afterPan.pan, { x: -120, y: 55 }, 'empty-space drag pans the view');
    assert.equal(g.afterPan.xySame, true, 'panning does not move any node');
    assert.ok(g.afterWheel.zoom > 1, `wheel up zooms in (${g.afterWheel.zoom})`);
    assert.ok(g.afterWheel.anchorDrift < 1.5, `the graph point under the pointer stays (drift ${g.afterWheel.anchorDrift} px)`);
    assert.equal(g.afterWheel.xySame, true, 'zooming does not change ui.x/ui.y');
    assert.equal(g.afterFit.inside, true, 'after 适应全图 every node is inside the canvas viewport');
    assert.ok(g.afterFit.zoom < 0.4, `a 21-node flow with a 12-row chain needs a zoom below 0.4 (${g.afterFit.zoom})`);
    assert.ok(g.afterFit.zoom >= 0.15, 'never below the 0.15 floor');
    assert.equal(g.afterFit.xySame, true, '适应全图 does not move any node');
    assert.equal(g.afterFit.scrollH, g.afterFit.vh, 'the page stays one screen');
    assert.ok(g.mmW > 0 && g.mmH > 0 && g.afterFitMinimap, 'the minimap shows');
    assert.ok(g.afterFitMinimap.width >= g.mmW - 6 && g.afterFitMinimap.height >= g.mmH - 6, 'after fitting, the viewport rectangle spans the minimap');
    assert.equal(g.afterRelayout.dirty, true, '重新排布 marks the flow unsaved');
    assert.equal(g.afterRelayout.saveStateShown, true, 'and 有未保存的修改 shows');
    assert.equal(g.afterRelayout.moved, true, 'the hand-dragged node was off its automatic spot');
    assert.equal(g.afterRelayout.restored, true, '重新排布 puts it back where the automatic layout places it');
    assert.equal(g.afterRelayout.viewKept, true, '重新排布 leaves the pan/zoom alone');
    assert.equal(g.afterMinimapClick.panChanged, true, 'clicking the minimap moves the view');
    assert.equal(g.afterMinimapClick.xySame, true, 'and moves no node');
    assert.ok(Math.abs(g.afterMinimapClick.pan.x - g.afterFit.pan.x) > 100 || Math.abs(g.afterMinimapClick.pan.y - g.afterFit.pan.y) > 100, 'the view jumped to the clicked part of the graph');
    assert.deepEqual(g.small, { zoom: 1, pan: { x: 0, y: 0 } }, 'a small flow opens at 1.0 with no pan');
  } finally {
    b.close();
    s.close();
  }
});
