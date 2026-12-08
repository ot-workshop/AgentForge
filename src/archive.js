// #74 (shangxinha's call): an archive node (`type: archive`) REGISTERS files other
// nodes of this run wrote — it starts no process. `include` globs (`*`, `**`) are
// matched against every node directory this run has run so far
// (`.forge/runs/<run>/node/<stage>@<n>/…`); each hit becomes one of this stage's
// Submits' artifacts, and so one of the run's products (the records page lists them,
// `/records/artifact` opens them). A design-like node keeps its own contract (plan.md);
// the archive is how anything else it wrote is declared, instead of guessing.
//
//   - id: collect
//     type: archive
//     include: ["**/*.html", "design@1/cat-bike.html"]
import fs from 'node:fs';
import path from 'node:path';
import { structuredError } from './errors.js';

export const ARCHIVE_TYPES = ['archive'];
export const ARCHIVE_MAX_FILES = 100;
const IGNORED_FILES = new Set(['.DS_Store']);

// `include` -> a list of patterns, or the problems that make it unusable.
export function checkArchiveNode(node) {
  const problems = [];
  if (node?.uses !== undefined) problems.push({ action: 'an archive node has no `uses:`; it names `type: archive`', field: 'uses' });
  for (const k of ['run', 'with', 'inputs', 'outputs', 'test', 'agent']) if (node?.[k] !== undefined) problems.push({ action: `an archive node has no \`${k}\`: it only lists files another node wrote`, field: k });
  const raw = node?.include;
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list) || list.length === 0) {
    problems.push({ action: '`include` is a pattern or a list of patterns, e.g. "**/*.html" or ["**/*.html", "design@1/cat-bike.html"]', field: 'include' });
    return problems;
  }
  for (const p of list) {
    if (typeof p !== 'string' || !p.trim() || p.startsWith('/') || p.includes('\\') || p.includes('\0') || p.split('/').includes('..')) {
      problems.push({ action: `include entry ${JSON.stringify(p)} must be a relative glob inside a node directory (no "..", no absolute path)`, field: 'include' });
    }
  }
  return problems;
}

export function includePatterns(node) {
  const raw = node?.include;
  const list = typeof raw === 'string' ? [raw] : raw;
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p.trim()) : [];
}

// One glob -> a RegExp over a `/`-separated relative path. `**` crosses directories
// (`**/` may match none), `*` and `?` stay inside one segment, `{a,b}` is a choice.
export function globToRegExp(glob) {
  let re = '';
  const s = String(glob);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*') {
      if (s[i + 1] === '*') {
        i++;
        if (s[i + 1] === '/') { i++; re += '(?:[^/]+/)*'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = s.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      const alts = s.slice(i + 1, end).split(',').map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      re += `(?:${alts.join('|')})`;
      i = end;
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// Does file `rel` of node directory `key` (`<stage>@<n>`) match at least one pattern?
// A pattern is tried against what it names:
//   - relative to the run directory (`node/design@1/cat-bike.html`, `**/*.html`)
//   - with the node named without its iteration (`design/cat-bike.html`, `**/*.html`)
//   - the node directory and the node's bare id (`design@1/cat-bike.html`,
//     `design/cat-bike.html`), so one node's file can be named exactly
// so `**/*.html` sees every node's html and `design/cat-bike.html` only design's.
export function matches(rel, patterns, { key = null, stage = null } = {}) {
  const forms = [key ? `node/${key}/${rel}` : rel];
  if (stage) forms.push(`node/${stage}/${rel}`);
  if (key) forms.push(`${key}/${rel}`);
  if (stage) forms.push(`${stage}/${rel}`);
  for (const p of patterns) {
    const rx = globToRegExp(p);
    for (const f of forms) if (rx.test(f)) return true;
  }
  return false;
}

function walkFiles(dir, base = dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { walkFiles(full, base, out); continue; }
    if (!e.isFile()) continue; // directories are not products; a symlink is not followed
    if (IGNORED_FILES.has(e.name)) continue;
    out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// Which node directories of this run exist so far — `<stage>@<n>`, file order by stage.
export function nodeDirsOf(runDir) {
  const root = path.join(runDir, 'node');
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && /^[^@]+@\d+$/.test(e.name))
    .map((e) => {
      const m = /^(.*)@(\d+)$/.exec(e.name);
      return { dir: path.join(root, e.name), key: e.name, stage: m[1], iteration: Number(m[2]) };
    })
    .sort((a, b) => (a.stage < b.stage ? -1 : a.stage > b.stage ? 1 : a.iteration - b.iteration));
}

// Run the archive stage: read only, no process. Returns a Submit-shaped object (the
// walk, rerun and the records page treat it like any step) or a Submit with the
// structured error of a refusal.
export function collectArchive({ runDir, stage, iteration, node, runId, events = null }) {
  const started = Date.now();
  const patterns = includePatterns(node);
  const fail = (code, action, extra = {}) => ({
    status: 'failed',
    submit: { v: 1, status: 'failed', artifacts: [], summary: `archive ${stage}: ${action}`, evidence: [{ check: 'archive', cmd: `include ${JSON.stringify(node?.include ?? null)}`, exit: 1 }] },
    error: structuredError({ code, severity: 'block', locatable: false, path: `runs/${runId}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action, ...extra } }),
    duration: Date.now() - started,
  });
  if (!patterns.length) return fail('E_ARCHIVE_NO_INCLUDE', 'include is a pattern or a list of patterns, e.g. "**/*.html" or ["**/*.html", "design@1/cat-bike.html"]');
  const dirs = nodeDirsOf(runDir).filter((d) => d.key !== `${stage}@${iteration}`); // never its own directory
  // #74 (员工一号, option C): a step that was a reuse did not run here — its files are
  // still the ORIGINAL run's, referenced by path. Those are this run's products too:
  // the archive registers them as `{path, from_run}` (no copy, and /records/artifact's
  // boundary is not widened: the page opens them under the run named in the path).
  const refs = reuseRefs(runDir, events);
  const hits = [];
  const seen = new Set();
  for (const d of dirs) {
    for (const rel of walkFiles(d.dir)) {
      if (hits.length >= ARCHIVE_MAX_FILES) break;
      if (!matches(rel, patterns, { key: d.key, stage: d.stage })) continue;
      const abs = path.join(d.dir, rel);
      const normalized = path.relative(runDir, abs).split(path.sep).join('/');
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      hits.push({ path: normalized, kind: 'file', name: path.basename(rel), type: fileType(rel), stage: d.stage, iteration: d.iteration, bytes: (() => { try { return fs.statSync(abs).size; } catch { return null; } })() });
    }
    if (hits.length >= ARCHIVE_MAX_FILES) break;
  }
  if (hits.length > ARCHIVE_MAX_FILES) hits.length = ARCHIVE_MAX_FILES;
  // a reused step's files, by the original run's path (read only, never copied). The
  // pattern names it like any node ('design/cat-bike.html', '**/*.html'); the file
  // itself is checked where it lives — under `.forge/runs/<original run>/`.
  const gone = [];
  for (const r of refs) {
    for (const a of r.artifacts) {
      if (hits.length >= ARCHIVE_MAX_FILES) break;
      const rel = a.path.replace(/\\/g, '/');
      const name = path.posix.basename(rel);
      const forms = [rel, `${r.stage}/${name}`, `${r.stage}@${r.iteration}/${name}`];
      if (!patterns.some((p) => forms.some((f) => globToRegExp(p).test(f)))) continue;
      const abs = path.resolve(runDir, a.path);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { gone.push({ from_run: r.from_run, stage: r.stage, path: a.path }); continue; }
      if (seen.has(a.path)) continue;
      seen.add(a.path);
      hits.push({ path: a.path, kind: a.kind ?? 'file', name, type: fileType(name), stage: r.stage, iteration: r.iteration, from_run: r.from_run, bytes: (() => { try { return fs.statSync(abs).size; } catch { return null; } })() });
    }
  }
  if (gone.length) {
    return fail('E_ARCHIVE_REF_GONE', `a reused step names files of a run whose directory is gone: ${gone.map((g) => `${g.from_run} (${g.path})`).join(', ')} — nothing was skipped silently`, { gone });
  }
  if (!hits.length) {
    // #74 (员工一号): two different situations, two different sentences — a node that has
    // not run yet (the flow order is wrong) is not the same as an `include` that misses.
    if (!dirs.length && !refs.length) {
      return fail('E_ARCHIVE_NO_NODES', 'no node of this run has written a file yet (no node directory under node/): an archive node registers files a node that ALREADY RAN wrote, so place it after the node that writes them — a node later in the flow cannot be collected here', { searched: [] });
    }
    const asked = [...dirs.map((d) => d.key), ...refs.map((r) => `${r.stage} (reused from ${r.from_run})`)];
    return fail('E_ARCHIVE_EMPTY', `include matched no file: no file in ${asked.join(', ')} matches ${JSON.stringify(node?.include ?? null)} (directories are not products)`, { searched: asked, include: node?.include ?? null });
  }
  // the cap: the 101st hit is a refusal, not a silent cut
  const overflow = countMatches(dirs, patterns, stage, iteration);
  if (overflow > ARCHIVE_MAX_FILES) {
    return fail('E_ARCHIVE_TOO_MANY', `include matched ${overflow} files; an archive node registers at most ${ARCHIVE_MAX_FILES} — narrow it (a file type, a node id)`, { matched: overflow, limit: ARCHIVE_MAX_FILES });
  }
  const bytes = hits.reduce((n, h) => n + (h.bytes ?? 0), 0);
  return {
    status: 'ok',
    submit: {
      v: 1,
      status: 'ok',
      artifacts: hits.map(({ stage: s, iteration: it, ...a }) => ({ ...a, ...(a.from_run ? {} : { from: `${s}@${it}` }) })),
      summary: `archive ${stage}: ${hits.length} file${hits.length === 1 ? '' : 's'} (${bytes} bytes) from ${new Set(hits.map((h) => `${h.stage}@${h.iteration}`)).size} node director${hits.length === 1 ? 'y' : 'ies'}`,
      evidence: [{ check: 'archive', cmd: `include ${JSON.stringify(node?.include ?? null)}`, exit: 0, matched: hits.length, bytes }],
    },
    duration: Date.now() - started,
  };
}

// Every `reused` step of this run and the files it names, from the run's own events:
// `{ from_run, stage, iteration, artifacts: [{path, kind}] }`. Read only.
export function reuseRefs(runDir, events = null) {
  try { events = events ?? fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  const out = [];
  for (const e of events) {
    if (e.type !== 'stage.end' || !e.payload?.reused) continue;
    const arts = Array.isArray(e.payload.submit?.artifacts) ? e.payload.submit.artifacts.filter((a) => a && typeof a.path === 'string') : [];
    if (!arts.length) continue;
    out.push({ from_run: e.payload.reused.from_run ?? null, stage: e.stage, iteration: e.iteration, artifacts: arts.map((a) => ({ path: a.path, kind: a.kind ?? null })) });
  }
  return out;
}

function countMatches(dirs, patterns, stage, iteration) {
  const seen = new Set();
  for (const d of dirs) for (const rel of walkFiles(d.dir)) if (matches(rel, patterns, { key: d.key, stage: d.stage })) seen.add(`${d.key}/${rel}`);
  return seen.size;
}

function fileType(p) {
  const ext = path.extname(p).toLowerCase();
  if (['.html', '.htm'].includes(ext)) return 'html';
  if (ext === '.json') return 'json';
  if (['.md', '.markdown'].includes(ext)) return 'md';
  if (['.txt', '.csv', '.log'].includes(ext)) return 'text';
  return ext ? ext.slice(1) : 'file';
}
