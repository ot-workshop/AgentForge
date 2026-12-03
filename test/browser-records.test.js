// #57/#58: the records page in a REAL browser — the graph and the picked step's
// detail side by side, the rerun command on a failed step, and the detail surviving
// the live redraw. Skips with its reason when no browser is configured (see
// test/support/browser.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { browserOrNull, launch, runInPage } from './support/browser.mjs';

const REPO = new URL('..', import.meta.url).pathname;
const browser = browserOrNull();

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-records-browser-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'roles', 'prompts', 'fixtures', 'package.json', 'docs', 'examples', 'ui']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  return root;
}

// one failed run: analyze ok, check failed
function writeRun(root) {
  const dir = path.join(root, '.forge', 'runs', 'probe-run');
  fs.mkdirSync(dir, { recursive: true });
  const ev = (seq, stage, type, payload) => ({ v: 1, seq, ts: new Date(Date.UTC(2026, 11, 3, 12, 0, seq)).toISOString(), run_id: 'probe-run', stage, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' }, type, payload });
  const list = [
    ev(1, null, 'run.start', { flow: 'x' }),
    ev(2, 'analyze', 'stage.start', { timeout_s: 300 }),
    ev(3, 'analyze', 'stage.end', { status: 'ok', submit: { v: 1, status: 'ok', artifacts: [], summary: 's', evidence: [], outputs: { plan: { kind: 'feed' } }, runtime: { name: 'claude', duration_ms: 1000, usage: { input_tokens: 100, output_tokens: 20, total_cost_usd: 0.01 } } } }),
    ev(4, 'check', 'stage.start', { timeout_s: null }),
    ev(5, 'check', 'stage.end', { status: 'failed', submit: { v: 1, status: 'failed', artifacts: [], summary: 's', evidence: [], runtime: { name: 'script', duration_ms: 81 } }, error: { code: 'E_JUDGE_FALSE', fix: { action: 'fix the rule' } } }),
    ev(6, null, 'run.end', { status: 'failed', code: 'E_JUDGE_FALSE', stage: 'check' }),
  ];
  let prev = null;
  const out = [];
  for (const e of list) {
    e.prev = prev;
    const h = 'sha256:' + createHash('sha256').update(JSON.stringify(e)).digest('hex');
    e.hash = h;
    prev = h;
    out.push(JSON.stringify(e));
  }
  fs.writeFileSync(path.join(dir, 'events.jsonl'), out.join('\n') + '\n');
}

function serve(root) {
  return new Promise((resolve, reject) => {
    const port = 30000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [path.join(root, 'bin', 'forge.js'), 'serve', '--port', String(port)], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'] });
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

test(`#57 the records page: the picked step opens beside the graph, a failed step shows its rerun command, a redraw keeps it${browser.bin ? '' : ` (skipped: ${browser.reason})`}`, { skip: browser.bin ? false : browser.reason }, async () => {
  const root = project();
  writeRun(root);
  const { port, close } = await serve(root);
  const b = await launch(browser);
  try {
    const r = await runInPage(b.port, `http://127.0.0.1:${port}/records#probe-run`, `(async () => {
      const square = (k) => [...document.querySelectorAll('#graph g.node')].find((g) => g.dataset.step === k);
      square('check@1').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const first = {
        head: document.querySelector('#node-detail .nd-head')?.textContent?.slice(0, 40),
        sections: [...document.querySelectorAll('#node-detail h4')].map((h) => h.textContent),
        rerun: document.querySelector('#node-detail .nd-rerun code')?.textContent ?? null,
        graphVisible: document.querySelectorAll('#graph g.node').length,
      };
      // #57: a live redraw of the step table must not take the detail away
      await new Promise((r) => setTimeout(r, 2600));
      const afterRedraw = document.querySelector('#node-detail .nd-head')?.textContent?.slice(0, 40) ?? null;
      square('analyze@1').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const okStep = {
        head: document.querySelector('#node-detail .nd-head')?.textContent?.slice(0, 40),
        rerun: document.querySelector('#node-detail .nd-rerun code')?.textContent ?? null,
        usageShown: /输入 100/.test(document.getElementById('node-detail').textContent),
      };
      return JSON.stringify({ first, afterRedraw, okStep });
    })()`, { settleMs: 1500 });
    assert.equal(r.exception, null, r.exception);
    assert.deepEqual(r.errors, []);
    const v = JSON.parse(r.value);
    assert.match(v.first.head ?? '', /check@1/, 'the failed step is open');
    assert.match(v.first.rerun ?? '', /forge rerun --run probe-run --from check/, 'the rerun command is shown');
    assert.equal(v.first.graphVisible, 2, 'the graph stays beside the detail');
    assert.match(v.afterRedraw ?? '', /check@1/, 'still open after a live redraw');
    assert.match(v.okStep.head ?? '', /analyze@1/, 'picking another square switches the detail');
    assert.equal(v.okStep.rerun, null, 'a successful step has no rerun command');
    assert.equal(v.okStep.usageShown, true, 'the usage the step recorded is shown');
  } finally {
    b.close();
    close();
  }
});
