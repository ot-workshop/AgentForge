// #96 B: a fan-out node is a job on both pages — the canvas node folds its
// instances under it (3/4 完成, unfold to see each), and the records page lists a
// job row with a toggle for its instances; the geometry/state rules are pure
// (ui/canvas-live.js jobForNode, ui/records-live.js jobOf), checked here without a
// browser. A real-browser pass is in test/browser-canvas.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { jobForNode, jobProgressText, cellForNode } from '../ui/canvas-live.js';
import { jobOf, jobProgressText as jobOfText } from '../ui/records-live.js';

const ROOT = new URL('..', import.meta.url).pathname;
const cells = [
  { key: 'start@1', stage: 'start', iteration: 1, status: 'ok', lastSeq: 2 },
  { key: 'prompt@1', stage: 'prompt', iteration: 1, status: 'failed', lastSeq: 30 },
  { key: 'prompt~1@1', stage: 'prompt~1', iteration: 1, status: 'ok', lastSeq: 8 },
  { key: 'prompt~2@1', stage: 'prompt~2', iteration: 1, status: 'failed', lastSeq: 12 },
  { key: 'prompt~3@1', stage: 'prompt~3', iteration: 1, status: 'ok', lastSeq: 18 },
  { key: 'prompt~4@1', stage: 'prompt~4', iteration: 1, status: 'ok', lastSeq: 24 },
  { key: 'collect@1', stage: 'collect', iteration: 1, status: 'pending', lastSeq: 0 },
];

test('#96 B jobForNode: the instances of a fan-out node are its `<id>~<n>` cells; 3 of 4 完成 — and a plain node is not a job', () => {
  const job = jobForNode(cells, 'prompt');
  assert.equal(job.status, 'failed', 'the main cell status is the job status');
  assert.equal(job.total, 4);
  assert.equal(job.ok, 3);
  assert.equal(job.failed, 1);
  assert.equal(job.done, 4);
  assert.equal(jobProgressText(job), '4/4 完成');
  assert.deepEqual(job.cells.map((c) => [c.name, c.status]), [['prompt~1', 'ok'], ['prompt~2', 'failed'], ['prompt~3', 'ok'], ['prompt~4', 'ok']]);
  // 3 of 4 done while one is still running
  const partial = cells.map((c) => (c.stage === 'prompt~4' ? { ...c, status: 'running' } : c));
  assert.equal(jobProgressText(jobForNode(partial, 'prompt')), '3/4 完成');
  // a plain node has no instance cells: it is not a job
  assert.equal(jobForNode([{ key: 'solo@1', stage: 'solo', iteration: 1, status: 'running', lastSeq: 1 }], 'solo'), null);
  // a node with no cell in the run is no job
  assert.equal(jobForNode(cells, 'nothing'), null);
  // the main node stays the node's own cell
  assert.equal(cellForNode(cells, 'prompt').key, 'prompt@1');
});

test('#96 B jobOf (records page, cells only): same answer; an instance row is not a separate step of its own', () => {
  const job = jobOf(cells, 'prompt');
  assert.equal(job.total, 4);
  assert.equal(job.done, 4);
  assert.equal(job.ok, 3);
  assert.equal(job.failed, 1);
  assert.equal(jobOfText(job), '4/4 完成');
  assert.deepEqual(job.cells.map((c) => c.name), ['prompt~1', 'prompt~2', 'prompt~3', 'prompt~4']);
  assert.equal(jobOf(cells, 'start'), null, 'a plain node is not a fan-out job (no instances)');
});

test('#96 B the pages carry the job block and the toggle (source-level: the browser run is the behavioural check)', () => {
  const canvas = fs.readFileSync(path.join(ROOT, 'ui', 'canvas.js'), 'utf8');
  assert.match(canvas, /jobForNode\(state\.cells, n\.id\)/);
  assert.match(canvas, /job-summary/);
  assert.match(canvas, /job-instances/);
  assert.match(canvas, /job-fold/);
  const records = fs.readFileSync(path.join(ROOT, 'ui', 'records.js'), 'utf8');
  assert.match(records, /jobOf\(cells, c\.stage\)/);
  assert.match(records, /job-toggle/);
  assert.match(records, /job-instance/);
});
