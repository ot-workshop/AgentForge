// #流水线:#40: fingerprint + reuse choice are pure; the rules that matter are
// "only an explicit cache: reuse", "never a failed step", "never a verdict",
// "a changed credential is a different step", "newest actual producer wins".
import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint, reuseEnabled, chooseReuse, candidateOf, reusedPayload, reuseSummary, canon } from '../src/reuse.js';

const base = { kind: 'agent', content: 'sha256:block', executor: { executor: 'opencode', model: 'm' }, prompt: 'p1', contextSha256: 'c1', params: { a: 1, b: 'x' }, credentials: { OPENAI: 'sk-1' }, timeoutS: 30 };

test('#40 the same parts give the same fingerprint; each part changes it', () => {
  const fp = fingerprint(base);
  assert.equal(fp, fingerprint({ ...base }));
  assert.equal(fp, fingerprint({ ...base, params: { b: 'x', a: 1 } }), 'param order is not part of the identity');
  const differs = [
    { ...base, kind: 'script' },
    { ...base, content: 'sha256:other' },
    { ...base, executor: { executor: 'codex', model: 'm' } },
    { ...base, prompt: 'p2' },
    { ...base, contextSha256: 'c2' },
    { ...base, params: { a: 2, b: 'x' } },
    { ...base, credentials: { OPENAI: 'sk-2' } },
    { ...base, timeoutS: 60 },
  ];
  for (const p of differs) assert.notEqual(fingerprint(p), fp, JSON.stringify(p));
});

test('#40 the credential value is not in the fingerprint, only a hash of it', () => {
  const fp = fingerprint(base);
  assert.ok(!fp.includes('sk-1'));
});

test('#40 reuse is opt-in: only `cache: reuse`', () => {
  assert.equal(reuseEnabled({}), false);
  assert.equal(reuseEnabled({ cache: 'true' }), false);
  assert.equal(reuseEnabled({ cache: 'reuse' }), true);
});

test('#40 chooseReuse: same fingerprint, ok, not itself reused, newest first', () => {
  const fp = fingerprint(base);
  const cands = [
    { runId: 'r1', stage: 's', iteration: 1, seq: 3, at: '2026-01-01T00:00:00Z', status: 'ok', fingerprint: fp, submit: { s: 1 } },
    { runId: 'r2', stage: 's', iteration: 1, seq: 5, at: '2026-02-01T00:00:00Z', status: 'ok', fingerprint: fp, submit: { s: 2 } },
    { runId: 'r3', stage: 's', iteration: 1, seq: 9, at: '2026-03-01T00:00:00Z', status: 'ok', fingerprint: fp, submit: { s: 3 }, reused: { from_run: 'r1' } },
    { runId: 'r4', stage: 's', iteration: 1, seq: 1, at: '2026-04-01T00:00:00Z', status: 'failed', fingerprint: fp },
  ];
  const pick = chooseReuse({ fingerprint: fp, candidates: cands });
  assert.equal(pick.runId, 'r2', 'newest actual producer, not a reuse of a reuse, not the failed one');
  assert.equal(chooseReuse({ fingerprint: 'sha256:zzz', candidates: cands }), null);
  assert.equal(chooseReuse({ fingerprint: fp, candidates: [] }), null);
});

test('#40 candidateOf reads a stage.end and its reused payload names the source', () => {
  const ev = { seq: 7, ts: '2026-05-01T00:00:00Z', stage: 'build', iteration: 2, payload: { status: 'ok', submit: { out: 1 }, fingerprint: 'sha256:fp' } };
  const c = candidateOf({ runId: 'r9', event: ev });
  assert.deepEqual([c.runId, c.stage, c.iteration, c.seq, c.status, c.fingerprint], ['r9', 'build', 2, 7, 'ok', 'sha256:fp']);
  const p = reusedPayload({ candidate: c });
  assert.equal(p.status, 'ok');
  assert.deepEqual(p.reused, { from_run: 'r9', stage: 'build', iteration: 2, seq: 7, at: '2026-05-01T00:00:00Z' });
  assert.deepEqual(p.submit, { out: 1 });
  assert.deepEqual(reuseSummary([c, null]), { reusedSteps: 1 });
  assert.deepEqual(reuseSummary([]), {});
});

test('#40 canon is order-independent for objects and order-sensitive for arrays', () => {
  assert.equal(canon({ a: 1, b: 2 }), canon({ b: 2, a: 1 }));
  assert.notEqual(canon([1, 2]), canon([2, 1]));
});
