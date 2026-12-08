// #73: opening a run's product from the records page.
//
//   GET /records/artifact?run=<id>&path=<path>[&download=1]
//
// Reads ONE file the run left behind: only inside `.forge/runs/<run>/`, never a bookkeeping
// file of the run itself (its event log, manifest, lock, context snapshots, the runtime
// trace), never another run, never `flows/` or `agents/`. The path is resolved and its real
// path checked twice, so `..`, an absolute path or a symlink cannot leave the run directory.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// What a run keeps for itself, relative to its own directory: a product is never one of
// these (员工一号's #73 review). Matched by the first path segment or the file's name.
const BOOKKEEPING_FILES = new Set(['events.jsonl', 'events.snapshot.jsonl', 'manifest.json', 'checks.lock', 'ABORT', '.forge-runtime-trace.json', '.forge-runtime-prompt.txt']);

const TYPES = {
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8', '.yml': 'text/yaml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
};

export function contentTypeOf(file) {
  return TYPES[path.extname(String(file ?? '')).toLowerCase()] ?? 'application/octet-stream';
}

// How a page should show a file, by its type: text in a <pre>, HTML in a sandboxed iframe,
// anything else (and an over-size text file) as a download.
export function previewKind(file, size = 0) {
  const type = contentTypeOf(file);
  if (size > MAX_PREVIEW_BYTES) return 'download';
  if (type.startsWith('text/html')) return 'html';
  if (type.startsWith('text/') || type === 'application/json; charset=utf-8' || type === 'image/svg+xml') return 'text';
  if (type.startsWith('image/') || type === 'application/pdf') return 'download';
  return 'download';
}

// Is `rel` (relative to the run directory, `/`-separated) a bookkeeping file of the run?
export function isBookkeeping(rel) {
  const parts = String(rel).split('/').filter(Boolean);
  if (!parts.length) return true;
  if (BOOKKEEPING_FILES.has(parts[parts.length - 1])) return true;
  // #73: the run's own bookkeeping lives at its root (`context/`, `reuse/`, the lock
  // directory); a product is whatever a node wrote under `node/<stage>@<n>/`, or anywhere
  // else inside the run directory that is not one of those.
  return parts.includes('context') || parts.includes('reuse') || parts.includes('.events.lock');
}

// Resolve the request to a file to read, or say why not:
//   { file, rel, size, type } | { status, code, action }
export function resolveArtifact(rootDir, runId, requested) {
  if (!RUN_ID.test(String(runId ?? ''))) return { status: 400, code: 'E_INVALID_ARGS', action: 'run is a run id (its directory name under .forge/runs/)' };
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0') || /[\r\n]/.test(requested)) return { status: 400, code: 'E_INVALID_ARGS', action: 'path names a file inside this run (relative to the run directory, or to the project)' };
  if (path.isAbsolute(requested)) return { status: 400, code: 'E_INVALID_ARGS', action: 'path must be relative (to the run directory or to the project), never absolute' };
  const runDir = path.join(rootDir, '.forge', 'runs', runId);
  if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) return { status: 404, code: 'E_UNKNOWN_RUN', action: 'no run directory with this id' };
  // Two shapes were seen from runs: a path relative to the project (`.forge/runs/<run>/…`)
  // and one relative to the run directory (`node/<stage>@1/plan.md`). Both resolve here.
  const candidates = [path.resolve(rootDir, requested), path.resolve(runDir, requested)];
  const realRun = fs.realpathSync(runDir);
  let chosen = null;
  for (const c of candidates) {
    let real;
    try { real = fs.realpathSync(c); } catch { continue; }
    if (!inside(real, realRun)) continue;
    chosen = real;
    break;
  }
  if (!chosen) return { status: 404, code: 'E_ARTIFACT_UNKNOWN', action: 'path is not a file inside this run (it may point outside, through a symlink, or nowhere)' };
  const rel = path.relative(realRun, chosen).split(path.sep).join('/');
  if (isBookkeeping(rel)) return { status: 404, code: 'E_ARTIFACT_UNKNOWN', action: 'this file is the run\u2019s own bookkeeping (event log, manifest, lock, context, trace), not a product' };
  const st = fs.statSync(chosen);
  if (!st.isFile()) return { status: 404, code: 'E_ARTIFACT_UNKNOWN', action: 'path names a directory, not a file' };
  return { file: chosen, rel, size: st.size, type: contentTypeOf(chosen) };
}

function inside(real, dir) {
  const d = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return real === dir || real.startsWith(d);
}
