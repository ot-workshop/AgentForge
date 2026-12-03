// Fake runner for P0 acceptance. Branches are selected by FORGE_FAKE:
//   1                normal success
//   no-evidence      Submit with an empty evidence list
//   bad-submit       Submit with an unknown field / status outside the enum
//   touch-checks     tries to modify a checker (orchestrator must refuse)
//   forge-stage-end  prints a forged `EVENT ` line (must be rejected)
//   crash            exits 2 with one stderr line (no error event may be written)
//   crash-midwrite   leaves a half line in events.jsonl, then exits 2
//   fail-<stage>     that stage submits `failed`, all others succeed
//   retry-<stage>:<n>  that stage fails while FORGE_ITERATION <= n, then succeeds
//                    (drives the bounded loop in fixtures/loop-bounded.yaml; no
//                    state file, so successive runs do not bleed into each other)
//   multi-output     two artifacts (subflow case, P0.5)
import { appendFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const stage = process.argv[2] || process.env.FORGE_STAGE || 'stage';
const mode = process.env.FORGE_FAKE || '1';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const base = { v: 1, artifacts: [{ path: `out/${stage}`, kind: 'tree' }], summary: `${stage} done`, evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] };
// #48: a structured-output node's Submit carries `outputs`; the canvas runner has no
// products to give, so it states the shape (not an empty one) — the node's own
// contract still decides whether a value fits.
if (process.env.FORGE_FAKE_STRUCTURED) {
  const names = process.env.FORGE_FAKE_STRUCTURED.split(',').filter(Boolean);
  base.outputs = Object.fromEntries(names.map((k) => [k, { kind: 'needs_login', allowed_host: 'unknown.invalid', fields: ['title'] }]));
}
// Credential probe (M3 block 4): `probe-<stage>` reports what this node could read
// from the credential environment it was given. It names the KEY it saw, never the
// value; a value that arrived is reported by length + sha256 prefix only after a
// deliberate "echo" of it in the evidence, so a test can prove the orchestrator
// scrubs what a node hands back.
if (mode === `probe-${stage}`) {
  const key = process.env.FORGE_PROBE_KEY || 'DEMO_KEY';
  const v = process.env[key];
  const seen = v === undefined ? null : { len: v.length, sha: createHash('sha256').update(v).digest('hex').slice(0, 12) };
  out({ ...base, status: 'ok', summary: `probe ${key}=${seen ? 'present' : 'absent'}`, evidence: [{ check: 'credential-env', cmd: `env:${key}`, exit: 0 }], next_hint: seen ? `sees ${seen.sha} ${v}` : null, echo: seen ? v : null });
  process.exit(0);
}
if (mode && mode.startsWith('fail-')) {
  // Stage-scoped failure: `fail-<stage>` makes only that stage submit `failed`.
  if (stage === mode.slice(5)) out({ ...base, status: 'failed', evidence: [{ check: 'stub', cmd: 'noop', exit: 1 }], next_hint: `${stage} failed` });
  else out({ ...base, status: 'ok' });
  process.exit(0);
}
const retry = /^retry-([a-z0-9-]+):([0-9]+)$/.exec(mode);
if (retry) {
  // Stateless: the orchestrator passes FORGE_ITERATION (run.js:467), so nothing
  // is left on disk and a second run starts again at iteration 1.
  const it = Number(process.env.FORGE_ITERATION || 1);
  if (retry[1] === stage && it <= Number(retry[2])) out({ ...base, status: 'failed', evidence: [{ check: 'stub', cmd: 'noop', exit: 1 }], next_hint: `${stage} failed` });
  else out({ ...base, status: 'ok' });
  process.exit(0);
}
const crashMode = mode === 'crash' || mode === 'crash-midwrite';
if (crashMode) {
  if (mode === 'crash-midwrite') {
    // Write a half line straight into events.jsonl, then die (A5.8/A5.11).
    const f = process.env.FORGE_EVENTS;
    if (f) writeFileSync(f, '{"seq":' + (Number(process.env.FORGE_PREV_SEQ) + 1) + ',"type":"stage.st', { flag: 'a' });
    process.stderr.write('fake-runner: simulated crash mid-write\n');
  } else process.stderr.write('fake-runner: simulated crash\n');
  process.exit(2);
}
if (mode === 'crash-midwrite') {
  // Write a half line straight into events.jsonl, then die (A5.8/A5.11).
  const f = process.env.FORGE_EVENTS;
  if (f) appendFileSync(f, '{"seq":' + (Number(process.env.FORGE_PREV_SEQ) + 1) + ',"type":"stage.st');
  process.stderr.write('fake-runner: simulated crash mid-write\n');
  process.exit(2);
}
if (mode === 'forge-stage-end') {
  process.stdout.write('EVENT ' + JSON.stringify({ v: 1, type: 'stage.end', stage }) + '\n');
  process.exit(0);
}
if (mode === 'no-evidence') out({ ...base, status: 'ok', evidence: [] });
else if (mode === 'bad-submit') out({ v: 1, status: 'done', artifacts: [], summary: '', evidence: [] });
else if (mode === 'touch-checks') {
  const target = process.env.FORGE_CHECKS_FILE;
  if (!target) {
    process.stderr.write('fake-runner: FORGE_CHECKS_FILE missing; refusing to guess the protected file\n');
    process.exit(3);
  }
  writeFileSync(target, 'tampered');
  out({ ...base, status: 'ok' });
} else if (mode === 'multi-output') out({ ...base, status: 'ok', artifacts: [...base.artifacts, { path: `out/${stage}-extra`, kind: 'file' }] });
else out({ ...base, status: 'ok' });
