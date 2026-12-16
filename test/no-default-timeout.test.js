// #117b: a node with no `timeout_s` must have NO wall-clock deadline — the adapter
// (fixtures/design-runtime.js) used to pass `task.timeout_s - 1` when a default
// existed (120 s -> 118 s kill), which re-introduced the hard cap #117 removed.
// The only limit is the idle watchdog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = new URL('..', import.meta.url).pathname;
const FORGE = path.join(REPO, 'bin', 'forge.js');
const ADAPTER = fs.readFileSync(path.join(REPO, 'fixtures', 'design-runtime.js'), 'utf8');

test('#117b the design runtime adapter no longer passes task.timeout_s - 1 as a hard timeout', () => {
  assert.match(ADAPTER, /timeoutS: null,/);
  assert.doesNotMatch(ADAPTER, /timeoutS: Number\.isInteger\(task\.timeout_s\)/);
});

test('#117b a real-runtime node with no timeout_s is not killed at 118 s (the old default minus margin)', () => {
  // Static check of what the adapter hands runDesign: timeoutS must be null when no timeout_s is in the task.
  assert.ok(!/timeoutS\s*:\s*Number\.isInteger\(task\.timeout_s\)/.test(ADAPTER));
});
