// #55: an agent step records what its runtime said it used — token counts and, when
// the program reports one, the cost — as numbers only; the records page shows them
// per step and totals them per run. Nothing is estimated: a runtime that says nothing
// leaves no usage behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readEvents } from '../src/eventlog.js';
import { usageOf, parseExecutorEvents } from '../src/runtime/design.js';
import { usageLine, runUsageLine, usageTotals } from '../ui/records-live.js';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');

const claudeDoc = (usage, cost) => JSON.stringify({ type: 'result', is_error: false, result: 'wrote plan.md', ...(usage ? { usage } : {}), ...(cost !== undefined ? { total_cost_usd: cost } : {}) });

test('#55 usageOf reads claude\'s usage and cost, codex\'s turn usage, and nothing from opencode', () => {
  const c = usageOf([claudeDoc({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens_details: { reasoning_tokens: 3 } }, 0.0492)], 'claude-code');
  assert.deepEqual(c, { input_tokens: 100, output_tokens: 20, cache_read_tokens: 5, cache_creation_tokens: 0, reasoning_tokens: 3, total_cost_usd: 0.0492 });
  assert.deepEqual(usageOf([JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } })], 'codex'), { input_tokens: 10, output_tokens: 2 });
  assert.equal(usageOf([JSON.stringify({ type: 'text', part: { type: 'text', text: 'x' } })], 'opencode'), null);
  assert.equal(usageOf([claudeDoc(null)], 'claude-code'), null, 'a reply without usage leaves none behind');
  // a negative or non-finite number is not a usage
  assert.equal(usageOf([claudeDoc({ input_tokens: -1, output_tokens: 'x' })], 'claude-code'), null);
  // the parser carries it alongside the reply
  const p = parseExecutorEvents(claudeDoc({ input_tokens: 7, output_tokens: 3 }, 0.001), 'claude-code');
  assert.equal(p.text, 'wrote plan.md');
  assert.deepEqual(p.usage, { input_tokens: 7, output_tokens: 3, total_cost_usd: 0.001 });
});

test('#55 the records page words: one step, and the run total only when a step reported usage', () => {
  assert.equal(usageLine({ usage: { input_tokens: 29581, output_tokens: 1780, cache_read_tokens: 205440, total_cost_usd: 0.0492 }, duration_ms: 154214 }),
    '输入 29,581 · 输出 1,780 · 缓存读 205,440 · 费用 $0.0492 · 154,214 ms');
  assert.equal(usageLine({ duration_ms: 10 }), '', 'no usage, no line');
  assert.equal(usageLine(undefined), '');
  const end = (usage) => ({ type: 'stage.end', payload: { submit: { runtime: { usage } } } });
  const evs = [end({ input_tokens: 10, output_tokens: 1, total_cost_usd: 0.01 }), end({ input_tokens: 20, output_tokens: 2, total_cost_usd: 0.02 }), { type: 'stage.end', payload: { submit: { runtime: {} } } }];
  assert.deepEqual(usageTotals(evs), { steps: 2, input_tokens: 30, output_tokens: 3, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_cost_usd: 0.03, with_cost: 2 });
  assert.equal(runUsageLine(evs), '用量 输入 30 · 输出 3 · 费用 $0.0300（2 步报用量）');
  assert.equal(runUsageLine([]), '');
});

// End to end through a real-runtime node: the fake claude's document carries usage,
// and it lands in stage.end.submit.runtime.usage (numbers only, no reply text).
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-usage-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles', 'prompts', 'ui']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  return root;
}

test('#55 a real claude-code run records the usage on that step and the run line totals it', () => {
  const root = project();
  const fake = path.join(root, 'claude');
  const doc = claudeDoc({ input_tokens: 1234, output_tokens: 56, cache_read_input_tokens: 78 }, 0.0123);
  const docFile = path.join(root, 'claude-doc.json');
  fs.writeFileSync(docFile, doc + '\n');
  // the fixture project is a plain CommonJS package, so `claude` (no extension) is
  // a CommonJS script; its basename still names the program that ran
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'usage-fixture', private: true }, null, 2) + '\n');
  fs.writeFileSync(fake, `#!/usr/bin/env node
process.argv[2] === '--version' && (console.log('2.1.335 (Claude Code)'), process.exit(0));
const fs = require('fs');
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  fs.writeFileSync('plan.md', '# plan\\n');
  process.stdout.write(fs.readFileSync(${JSON.stringify(docFile)}, 'utf8'));
});
`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'flows', 'usage.yaml'), `id: usage
version: 1
entry: start
nodes:
  - id: start
    type: start
  - id: design
    uses: block:design@1
    runtime: { runner: claude-code }
    with: { request: write a plan }
edges:
  - from: start
    to: design
`);
  const r = spawnSync(process.execPath, [FORGE, 'run', '--run', 'u1', '--flow', 'flows/usage.yaml', '--runtime', 'design', '--runtime-bin', fake], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const evs = readEvents(path.join(root, '.forge', 'runs', 'u1', 'events.jsonl')).events;
  const end = evs.find((e) => e.type === 'stage.end' && e.stage === 'design');
  assert.deepEqual(end.payload.submit.runtime.usage, { input_tokens: 1234, output_tokens: 56, cache_read_tokens: 78, total_cost_usd: 0.0123 });
  assert.equal(end.payload.submit.runtime.name, 'claude');
  const text = JSON.stringify(end.payload);
  // the step's summary is the reply's first line (that is the product); what must not
  // be stored is the whole reply around it
  assert.ok(!text.includes('is_error'), 'the raw reply document is not stored');
  assert.ok(!text.includes('"result"'), 'the raw reply document is not stored');
  assert.equal(runUsageLine(evs), '用量 输入 1,234 · 输出 56 · 缓存读 78 · 费用 $0.0123（1 步报用量）');
});
