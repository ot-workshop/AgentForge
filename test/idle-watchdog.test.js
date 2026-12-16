// #117 (shangxinha: "时间可以不限制，但是必须监听agent节点确实在活动"): a node has
// no wall-clock deadline by default; a runtime that keeps showing activity (output,
// files it writes, its own CPU) runs as long as it needs, and only one that shows
// NO activity for idle_timeout_s is killed — with E_RUNTIME_IDLE, telling apart from
// a named hard timeout (E_RUNTIME_TIMEOUT).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDesign, DEFAULT_IDLE_TIMEOUT_S } from '../src/runtime/design.js';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-idle-')); }
const task = (extra = {}) => ({ v: 1, run_id: 'r', stage: 'design', iteration: 1, doc: null, request: 'x', ...extra });

test('#117 default: no wall-clock cap, idle watchdog default is 300 s', () => {
  assert.equal(DEFAULT_IDLE_TIMEOUT_S, 300);
});

test('#117 a silent runtime is killed by the idle watchdog (E_RUNTIME_IDLE)', async () => {
  const dir = tmp();
  const bin = path.join(dir, 'silent.cjs');
  fs.writeFileSync(bin, '#!/usr/bin/env node\nprocess.argv[2] === "--version" && (console.log("silent 1.0"), process.exit(0));\nprocess.stdin.resume();\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  const t0 = Date.now();
  await assert.rejects(() => runDesign({ binary: bin, task: task({ idle_timeout_s: 2 }), runDir: dir, timeoutS: null }), (e) => {
    assert.equal(e.code, 'E_RUNTIME_IDLE', JSON.stringify(e));
    assert.equal(e.fix.idle_timeout_s, 2);
    assert.equal(e.fix.timeout_s, null, 'no wall-clock cap was named');
    assert.match(e.fix.detail, /no activity for 2s/);
    return true;
  });
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0}ms`);
});

test('#117 an active runtime (writes files while working) is NOT killed and may run past the idle window', async () => {
  const dir = tmp();
  const bin = path.join(dir, 'active.cjs');
  // writes a file every 500 ms for 3 s (longer than the 1.5 s idle window) then finishes
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    'process.argv[2] === "--version" && (console.log("active 1.0"), process.exit(0));',
    "const fs = require('fs');",
    'let n = 0;',
    'const iv = setInterval(() => {',
    "  n += 1; fs.writeFileSync('progress-' + n + '.txt', 'x');",
    '  if (n >= 6) {',
    '    clearInterval(iv);',
    "    fs.writeFileSync('plan.md', '# plan\\n');",
    '    process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "done" } }) + "\\n");',
    '    process.exit(0);',
    '  }',
    '}, 500);',
    '',
  ].join('\n'), { mode: 0o755 });
  const r = await runDesign({ binary: bin, task: task({ idle_timeout_s: 1.5 }), runDir: dir, timeoutS: null });
  assert.equal(r.status, 'ok', 'activity reset the idle clock; the node was not killed');
  assert.ok(fs.existsSync(path.join(dir, 'plan.md')));
});

test('#117 an explicit timeout_s is still a hard ceiling (E_RUNTIME_TIMEOUT, not idle)', async () => {
  const dir = tmp();
  const bin = path.join(dir, 'work.cjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    'process.argv[2] === "--version" && (console.log("work 1.0"), process.exit(0));',
    "const fs = require('fs');",
    'let n = 0;',
    "setInterval(() => { n += 1; fs.writeFileSync('progress-' + n + '.txt', 'x'); }, 300);",
    '',
  ].join('\n'), { mode: 0o755 });
  await assert.rejects(() => runDesign({ binary: bin, task: task({ timeout_s: 1, idle_timeout_s: 30 }), runDir: dir, timeoutS: 1 }), (e) => {
    assert.equal(e.code, 'E_RUNTIME_TIMEOUT', JSON.stringify(e));
    return true;
  });
});

test('#117 validate: runtime.idle_timeout_s must be a positive integer (like timeout_s)', async () => {
  const { validateFlow } = await import('../src/validate.js');
  const mk = (idle) => ({ id: 'f', version: 1, entry: 'start', nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'script', run: 'node -e 1', runtime: idle === undefined ? {} : { idle_timeout_s: idle } }], edges: [{ from: 'start', to: 'a' }] });
  const ok = validateFlow(mk(60), { file: 'flows/f.yaml', projectDir: '/nonexistent', p0: false });
  assert.ok(!ok.some((e) => /idle_timeout_s/.test(JSON.stringify(e))), '60 is fine');
  for (const bad of [0, -1, 1.5, 'x']) {
    const errs = validateFlow(mk(bad), { file: 'flows/f.yaml', projectDir: '/nonexistent', p0: false });
    assert.ok(errs.some((e) => /idle_timeout_s/.test(String(e.path || e.fix?.path || JSON.stringify(e)))), `idle_timeout_s ${JSON.stringify(bad)} must be refused`);
  }
});

// #117c: the runtime spawns the real work in a CHILD process (claude/opencode do).
// A child that burns CPU while the parent is silent (no stdout, no file write yet —
// a model thinking for 300 s) is activity: before, only processes with
// pgid == child.pid were counted (the sleeping adapter), so it was killed as idle.
test('#117c a silent parent with a busy child process counts as active (no E_RUNTIME_IDLE)', async () => {
  const dir = tmp();
  const bin = path.join(dir, 'busy-child.cjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    'process.argv[2] === "--version" && (console.log("busy 1.0"), process.exit(0));',
    "const { spawn } = require('child_process');",
    "const fs = require('fs');",
    "const kid = spawn(process.execPath, ['-e', 'let x=0; setInterval(()=>{for(let i=0;i<3e6;i++)x+=i}, 10)'], { stdio: 'ignore' });",
    'setTimeout(() => {',
    "  fs.writeFileSync('plan.md', '# plan\\n');",
    '  process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "ok" } }) + "\\n");',
    "  kid.kill('SIGKILL');",
    '  process.exit(0);',
    '}, 4000);',
    '',
  ].join('\n'), { mode: 0o755 });
  const r = await runDesign({ binary: bin, task: task({ idle_timeout_s: 1.5 }), runDir: dir, timeoutS: null });
  assert.equal(r.status, 'ok', 'the busy child resets the idle clock');
});
