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
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: '用 node bin/forge.js serve 启动。\\n依据：README.md 的「启动」。', usage: { input_tokens: 10, output_tokens: 5 } }) + String.fromCharCode(10));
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
    assert.deepEqual(state.tabs, ['选中', '流程', '管家', '«']);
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
