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
      // #80: a REUSED file is the original run's registered product (its plan.md too):
      // the reuse record is what says so, not the name alone
      if (!byArchive && !e.payload.reused && /(^|\/)plan\.md$/.test(rel)) continue;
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
  const root = path.resolve(rootDir);
  const runDir = path.join(root, '.forge', 'runs', runId);
  // #80: a product may be named run-relative (`node/<stage>@<n>/…`, an archive node)
  // or project-relative (`.forge/runs/<run>/node/…`, a runtime's own artifact, and the
  // original run's for a reused step). Each candidate is tried under the run it
  // belongs to; the real path must stay inside THAT run.
  const runsRoot = path.join(root, '.forge', 'runs');
  const inside = (file, dir) => file.startsWith(dir + path.sep);
  const candidates = (p) => {
    const out = [];
    if (path.isAbsolute(p.path)) out.push(p.path);
    // #80: the run a reused step's file lives in — its own `from_run`, never another
    // run it happens to name
    if (p.from_run) out.push(path.join(runsRoot, String(p.from_run), p.path));
    out.push(path.join(runDir, p.path), path.join(root, p.path));
    return out;
  };
  const products = registeredProducts(events);
  if (!products.length) {
    return { error: structuredError({ code: 'E_BUNDLE_EMPTY', severity: 'block', locatable: false, path: `runs/${runId}/events.jsonl`, ids: [`run:${runId}`], fix: { action: 'this run registered no product: there is nothing to export (an archive node in the flow is what registers files other nodes wrote)' } }) };
  }
  const files = [];
  const skipped = [];
  let total = 0;
  const seenReal = new Set();
  for (const p of products) {
    // the first candidate that exists AND stays inside its run wins; a candidate that
    // leaves its run (a `..` path, or a symlink whose target is outside) is refused
    // rather than followed to somewhere else
    let real = null;
    let outside = false;
    for (const cand of candidates(p)) {
      // the run a reused file must belong to is its own `from_run`; every other run
      // (and `..`-driven escapes) is refused
      // (`--runtime-bin` pins and tests may point one node at another run's dir; a
      // REUSED step's file is the original run's, and `from_run` is not trusted: its
      // own run is the only other one a reused file may come from)
      const owner = p.from_run ? path.join(runsRoot, String(p.from_run)) : (inside(path.resolve(cand), runDir) ? runDir : runsRoot);
      if (!inside(path.resolve(cand), owner)) { outside = true; continue; }
      let r;
      try { r = fs.realpathSync(cand); } catch { continue; }
      if (!inside(r, owner)) { outside = true; continue; }
      real = r;
      break;
    }
    if (!real) { skipped.push({ path: p.path, why: outside ? 'outside this run' : 'missing' }); continue; }
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    const st = fs.statSync(real);
    if (!st.isFile()) { skipped.push({ path: p.path, why: 'not a file' }); continue; }
    if (total + st.size > BUNDLE_MAX_BYTES) {
      return { error: structuredError({ code: 'E_BUNDLE_TOO_LARGE', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: `the registered products are larger than the ${BUNDLE_MAX_BYTES / 1024 / 1024} MiB a bundle may hold; download the files one by one`, limit: BUNDLE_MAX_BYTES, over: p.path } }) };
    }
    if (p.from_run && !inside(real, path.join(runsRoot, String(p.from_run)))) { skipped.push({ path: p.path, why: 'outside this run' }); continue; }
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
