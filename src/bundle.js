// #73 (shangxinha's direction, 员工一号's rules): the registered products of one run as
// a single download — a small tar (no dependency) with a `manifest.txt` inside
// (relative path, bytes, sha256 per file). Only what the run's events register as a
// product (`stage.end.submit.artifacts[]`, e.g. an archive node's files); never the
// run's bookkeeping, never a symlink, and nothing when there is no product at all.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { structuredError } from './errors.js';

export const BUNDLE_MAX_BYTES = 50 * 1024 * 1024;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Every product the run's own events declare, once each, in event order:
//   [{ path, from, from_run?, archive? }]
// `from_run` is set for a reuse's file (still the original run's path). #73 (员工一号's
// review): the ONE answer to "does this run have a product to export" — the page and
// the bundle both call this, never their own check. What counts:
//   - a step that ran as an archive node (`stage.end.payload.archive: true`), whose
//     artifacts are files other nodes wrote;
//   - a step that declared a file artifact that is NOT only the runtime's own plan.md.
// A design-style step's `plan.md` alone is every old flow's product, and the bundle is
// not about it — such a run has nothing to export.
export function registeredProducts(events) {
  const out = [];
  const seen = new Set();
  for (const e of events ?? []) {
    if (e?.type !== 'stage.end') continue;
    const arts = Array.isArray(e.payload?.submit?.artifacts) ? e.payload.submit.artifacts : [];
    const byArchive = e.payload?.archive === true;
    for (const a of arts) {
      if (!a || typeof a.path !== 'string' || !a.path) continue;
      const rel = a.path.replace(/\\/g, '/');
      if (!byArchive && /(^|\/)plan\.md$/.test(rel)) continue;
      if (seen.has(rel)) continue;
      seen.add(rel);
      out.push({ path: rel, from: `${e.stage}@${e.iteration}`, ...(byArchive ? { archive: true } : {}), ...(e.payload.reused ? { from_run: e.payload.reused.from_run ?? null } : {}) });
    }
  }
  return out;
}

function tarHeader({ name, size }) {
  const h = Buffer.alloc(512, 0);
  // writes `s` (a string or a Buffer) into at most `len` bytes at `off`
  const put = (s, off, len) => { Buffer.from(s).copy(h, off, 0, len); };
  put(name, 0, 100);
  put('0000644', 100, 8); // mode
  put('0000000', 108, 8); // uid
  put('0000000', 116, 8); // gid
  put(size.toString(8).padStart(11, '0'), 124, 12);
  put(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0'), 136, 12);
  put('        ', 148, 8); // checksum placeholder
  put('0', 156, 1); // regular file
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

const pad512 = (n) => (n % 512 === 0 ? 0 : 512 - (n % 512));

// The bundle for one run: { tar: Buffer, files, skipped, bytes } or a refusal error.
//   - every registered product must be a regular file inside the run directory (real
//     path), read under the original run for a reused one (`from_run`);
//   - the tar holds `<path>` (as registered, run-relative) plus `manifest.txt`;
//   - over BUNDLE_MAX_BYTES it refuses with E_BUNDLE_TOO_LARGE.
export function buildBundle(rootDir, runId, events) {
  const runDir = path.join(path.resolve(rootDir), '.forge', 'runs', runId);
  const products = registeredProducts(events);
  if (!products.length) {
    return { error: structuredError({ code: 'E_BUNDLE_EMPTY', severity: 'block', locatable: false, path: `runs/${runId}/events.jsonl`, ids: [`run:${runId}`], fix: { action: 'this run registered no product: there is nothing to export (an archive node in the flow is what registers files other nodes wrote)' } }) };
  }
  const files = [];
  const skipped = [];
  let total = 0;
  for (const p of products) {
    // a path may be run-relative (`node/…`, an archive node's) or project-relative
    // (`.forge/runs/<run>/node/…`, a runtime's): try both, under this run's directory
    const abs = [path.resolve(runDir, p.path), path.resolve(rootDir, p.path)].find((c) => c.startsWith(runDir + path.sep)) ?? path.resolve(rootDir, p.path);
    let real;
    try { real = fs.realpathSync(abs); } catch { skipped.push({ path: p.path, why: 'missing' }); continue; }
    const st = fs.statSync(real);
    if (!st.isFile()) { skipped.push({ path: p.path, why: 'not a file' }); continue; }
    if (!real.startsWith(runDir + path.sep)) { skipped.push({ path: p.path, why: 'outside this run' }); continue; }
    if (total + st.size > BUNDLE_MAX_BYTES) {
      return { error: structuredError({ code: 'E_BUNDLE_TOO_LARGE', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: `the registered products are larger than the ${BUNDLE_MAX_BYTES / 1024 / 1024} MiB a bundle may hold; download the files one by one`, limit: BUNDLE_MAX_BYTES, over: p.path } }) };
    }
    const data = fs.readFileSync(real);
    total += data.length;
    files.push({ path: p.path, from: p.from, from_run: p.from_run ?? null, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), data });
  }
  if (!files.length) {
    return { error: structuredError({ code: 'E_BUNDLE_EMPTY', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: 'none of the registered products is a readable file any more (they were removed or replaced by a directory)', skipped } }) };
  }
  const manifest = files.map((f) => `${f.path}\t${f.size}\t${f.sha256}${f.from_run ? `\tfrom_run=${f.from_run}` : ''}`).join('\n') + '\n';
  const parts = [];
  for (const f of files) {
    parts.push(tarHeader({ name: f.path, size: f.data.length }), f.data, Buffer.alloc(pad512(f.data.length), 0));
  }
  const m = Buffer.from(manifest, 'utf8');
  parts.push(tarHeader({ name: 'manifest.txt', size: m.length }), m, Buffer.alloc(pad512(m.length), 0));
  parts.push(Buffer.alloc(1024, 0)); // two zero blocks end a tar
  return { tar: Buffer.concat(parts), files: files.map(({ data, ...f }) => f), skipped, bytes: total };
}

export function runEvents(runDir) {
  try { return fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

export function validRunId(id) {
  return RUN_ID.test(String(id ?? ''));
}
