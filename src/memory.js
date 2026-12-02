// Project memory (#流水线:#35, v2.4 §3.3.3 + the person's 00ea8e8a decision).
//
// The truth is Markdown under `.forge/memory/`, one file per note:
//
//   .forge/memory/<id>.md          frontmatter + body, rewritten on each write
//
//   ---
//   layer: L1 | L2
//   scope: agent | group | project
//   owner: <stage or group or project>   who may read it
//   stage: <stage> iteration: <n> run: <run id> at: <iso> use: <times recalled>
//   ---
//
//   <the node's own text, masked and cut>
//
// L1 is the agent's own working note: only that stage reads it. L2 is a decision:
// it lands at the stage's group when the node's AgentSpec declares one, else at
// the project. `group` itself is still P0.5 in the flow validator, so today every
// L2 lands at project scope; the code already handles a group through the spec.
//
// Nothing here is a database and nothing is an event: a memory write is how a
// node's Submit is used, not what the event stream says (the event carries the
// masked Submit). A note is never world-readable: files are 0600, the directory
// 0700. Recall scores 0.7·BM25 + 0.2·recency (30-day half-life) + 0.1·use over
// every note (the scan is cached in `.index.json`, #27 — see `loadNotes`), top k.
//
// #27 ids and conflicts: the id is `<layer>-<scope>-<owner>-<subject slug>`, where
// the subject is the write's `title:`, else its `reason:`, else its content, and
// never the text itself. So the same decision written again is the same file (a
// changed text is recorded in `supersedes`), while a different conclusion under the
// same subject is a second file; two such files in one scope name each other in
// `conflicts`. Nothing overwrites a conflicting conclusion.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yamlish.js';

export const MEMORY_DIR = ['.forge', 'memory'];
export const LAYERS = ['L1', 'L2'];
export const MAX_CONTENT = 4000;
export const MAX_NOTES_PER_STAGE = 5;
export const RECALL_K = 5;
export const HALF_LIFE_DAYS = 30;

export function memoryDir(rootDir) {
  return path.join(rootDir, ...MEMORY_DIR);
}

// A content hash, kept in `contentHash` / `supersedes` so a version is identified
// without its text being kept (FNV-1a 32-bit).
function hashOf(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
// A stable, safe file name (#27): layer, scope+owner and a slug of the note's
// SUBJECT, never its text. The same subject written on the same file is one decision
// and records the version it replaced in `supersedes`; a different conclusion under
// the same subject is a second file that names the first (a conflict is kept, not
// resolved). The slug is letters/digits of the subject folded to ASCII, then a
// SHA-256 prefix of its raw characters so two subjects never share one slug; a
// non-Latin subject keeps `note` before the hash, and the exact subject is in the
// frontmatter's `title:`. (A 32-bit hash was not enough: "deploy on Tuesday" and
// "deploy on Wednesday" collided, which would have merged two different answers.)
const subjectHash = (t) => crypto.createHash('sha256').update(String(t ?? '')).digest('hex').slice(0, 10);
function slugOf(title) {
  const t = String(title ?? '');
  const ascii = t.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return `${ascii || 'note'}-${subjectHash(t)}`;
}
function scopeSlug(scope, owner) {
  const ownerSlug = String(owner).replace(/[^a-z0-9-]+/gi, '-').slice(0, 24);
  return `${scope}-${ownerSlug}`;
}
function idFor({ layer, scope, owner, title }) {
  return `${layer.toLowerCase()}-${scopeSlug(scope, owner)}-${slugOf(title)}`;
}
// A write's subject: an explicit `title`, else its `reason`, else its content. The
// same text is the same subject (a repeated write without a title updates its note);
// a changed text is a different subject, so a rewrite gets its own file and records
// the version it replaces (below).
function subjectOfWrite(w, content) {
  return String(w.title ?? w.reason ?? content).replace(/[\r\n]+/g, ' ').slice(0, 1000);
}

// A re-write, not a different question. Without an explicit `title` the subject is
// the text, and a revised answer ("we deploy on Tuesday" -> "we deploy on Wednesday")
// is a different subject by definition; these two checks decide when a change is a
// new answer to the SAME question rather than a separate note:
//  - `sameQuestion`: the content words are the same apart from one (which is too short
//    to be an answer: "note 0 about topic 0" vs "note 1 about topic 1" is a list);
//  - `differentiatingWords`: the word that changed is a real word, at least three
//    letters ("Tuesday" -> "Wednesday" yes, "0" -> "1" no).
const SUBJECT_WORDS = /[^\p{L}\p{N}]+/u;
const subjectWords = (t) => new Set(String(t ?? '').toLowerCase().split(SUBJECT_WORDS).filter((x) => x.length > 1));
function sameQuestion(a, b) {
  const wa = subjectWords(a);
  const wb = subjectWords(b);
  if (!wa.size || wa.size !== wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared + 1 >= wa.size;
}
function differentiatingWords(a, b) {
  const all = (t) => new Set(String(t ?? '').toLowerCase().split(SUBJECT_WORDS).filter(Boolean));
  const wa = all(a);
  const wb = all(b);
  const gone = [...wa].filter((x) => !wb.has(x));
  const came = [...wb].filter((x) => !wa.has(x));
  if (!gone.length || !came.length) return NaN;
  return Math.min(...gone.map((x) => x.length), ...came.map((x) => x.length));
}

// The id of the note a rewrite replaces: a previous version (an older contentHash)
// of the same subject. A note records the versions it replaced, so the chain is
// readable from the newest note; a rewrite whose own hash is older than a version
// already recorded is re-superseded by the note that heads the chain. Nothing found
// means a first write, and anything ambiguous (two unrelated chains of a subject)
// replaces nothing: two conclusions never overwrite each other by guesswork.
function predecessor(dir, layer, scope, owner, title, hash) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const head = `${layer}-${scopeSlug(scope, owner)}-`;
  const want = slugOf(title);
  const chains = [];
  for (const name of names) {
    if (!name.endsWith('.md') || !name.startsWith(head)) continue;
    const meta = parseNote(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (!meta || meta.subject !== want) continue;
    const id = name.slice(0, -3);
    const hashes = new Set((Array.isArray(meta.supersedes) ? meta.supersedes : []).map((v) => String(v).slice(String(v).lastIndexOf('@') + 1)));
    hashes.add(meta.contentHash);
    chains.push({ id, hashes });
  }
  if (chains.length > 1) return null;
  if (chains.length && chains[0].hashes.has(hash)) return chains[0].id;
  return null;
}

// The note an untitled write revises: the one this stage wrote right before it (the
// same run) whose subject reads as the same question with a new answer. With no
// explicit title this is how a revised conclusion finds the answer it replaces.
function rewordedPredecessor(dir, layer, scope, owner, title, runId) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const head = `${layer}-${scopeSlug(scope, owner)}-`;
  let best = null;
  let bestAt = null;
  for (const name of names) {
    if (!name.endsWith('.md') || !name.startsWith(head)) continue;
    const meta = parseNote(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (!meta || meta.run !== runId || typeof meta.updated !== 'string') continue;
    if (!sameQuestion(meta.title, title) || !(differentiatingWords(meta.title, title) >= 3)) continue;
    if (!bestAt || meta.updated > bestAt) { best = name.slice(0, -3); bestAt = meta.updated; }
  }
  return best;
}
// A note this run recorded that has been superseded (#41): its id and the run that
// read it back move to `superseded_by` / `provenance`, so a reader can follow the
// trail and a hit decision never picks an old version. Nothing else changes: `at`,
// `use` and the text are the note's own.
export function markSuperseded({ rootDir, id, by, provenance = null }) {
  const file = path.join(memoryDir(rootDir), `${id}.md`);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) return false;
  const head = m[1]
    .split('\n')
    .filter((line) => !/^superseded_by:/.test(line) && !(provenance && /^provenance:/.test(line)))
    .join('\n');
  const added = [`superseded_by: ${metaValue(by)}`, ...(provenance ? [`provenance: ${metaValue(provenance)}`] : [])];
  const body = `---\n${head}\n${added.join('\n')}\n---${text.slice(m[0].length)}`;
  fs.writeFileSync(file, body, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on odd filesystems */ }
  return true;
}

// Frontmatter values: numbers and booleans bare, arrays and objects as JSON,
// everything else a JSON string (so a title with `:` or quotes still parses back
// exactly). A value is always on one line: JSON.stringify never emits a raw newline.
function metaValue(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return JSON.stringify(v);
  return JSON.stringify(String(v));
}

const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);

// The group a stage belongs to, from the AgentSpec named by its block. No group
// (or no readable spec) means project scope.
export function groupOf(rootDir, doc, stage) {
  const node = doc?.nodes?.find((n) => n.id === stage);
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(node?.uses ?? ''));
  if (!m) return null;
  try {
    const block = parseYaml(fs.readFileSync(path.join(rootDir, 'blocks', m[1], `v${m[2]}.yaml`), 'utf8'));
    const am = /^([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(block?.agent ?? ''));
    if (!am) return null;
    const spec = parseYaml(fs.readFileSync(path.join(rootDir, 'agents', `${am[1]}.yaml`), 'utf8'));
    return typeof spec?.group === 'string' && /^[a-z][a-z0-9-]*$/.test(spec.group) ? spec.group : null;
  } catch {
    return null;
  }
}

// Where one write lands. L1: the stage. L2: the stage's group, else the project.
export function placementFor({ layer, rootDir, doc, stage }) {
  if (layer === 'L1') return { layer, scope: 'agent', owner: stage };
  const g = groupOf(rootDir, doc, stage);
  return g ? { layer, scope: 'group', owner: g } : { layer, scope: 'project', owner: 'project' };
}

// Write the memory_writes of one stage's Submit. `clean` is the per-run redactor
// (#23) so a secret never becomes a note. Returns the notes written (id, layer,
// scope) — no content, so a caller can log them without leaking anything.
export function writeMemories({ rootDir, doc, stage, runId, iteration, writes, clean = (x) => x }) {
  const out = [];
  if (!Array.isArray(writes) || !writes.length) return out;
  const dir = memoryDir(rootDir);
  let made = 0;
  for (const w of writes) {
    if (made >= MAX_NOTES_PER_STAGE) break;
    if (!w || !LAYERS.includes(w.layer)) continue;
    const text = String(w.content ?? '').trim();
    if (!text) continue;
    const content = clean(text).slice(0, MAX_CONTENT);
    const reason = oneLine(clean(String(w.reason ?? '')));
    const title = oneLine(clean(subjectOfWrite(w, content)));
    const { layer, scope, owner } = placementFor({ layer: w.layer, rootDir, doc, stage });
    const pref = `${layer.toLowerCase()}-${scopeSlug(scope, owner)}-`;
    const hash = hashOf(content);
    const id = idFor({ layer, scope, owner, title });
    const file = path.join(dir, `${id}.md`);
    const at = new Date().toISOString();
    const exists = fs.existsSync(file);
    if (!exists) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const named = w.title !== undefined || w.reason !== undefined;
    let priorId = exists ? id : predecessor(dir, layer.toLowerCase(), scope, owner, title, hash);
    if (!priorId && !exists && !named) {
      const cand = rewordedPredecessor(dir, layer.toLowerCase(), scope, owner, title, runId);
      if (cand) {
        const meta = parseNote(fs.readFileSync(path.join(dir, `${cand}.md`), 'utf8'));
        if (meta && sameQuestion(meta.title, title) && differentiatingWords(meta.title, title) >= 3) priorId = cand;
      }
    }
    const prior = priorId ? parseNote(fs.readFileSync(path.join(dir, `${priorId}.md`), 'utf8')) : null;
    const prev = prior ? Number(prior.use) || 0 : 0;
    const first = prior?.at ?? at;
    const priorContentHash = prior?.contentHash ?? null;
    const sameText = priorContentHash === hash;
    // `supersedes`: the versions this note replaces, as `<file id>@<content hash>`, so
    // a reader can tell which text was replaced without the old text being kept:
    // every version recorded before, plus the one this write just superseded.
    const recorded = Array.isArray(prior?.supersedes) ? prior.supersedes : [];
    // #41: a write may name the note it came from (`supersedes_note`, e.g. the hit it
    // read back). It is recorded as one more superseded version.
    const supersedesNote = typeof w.supersedes_note === 'string' && /^[A-Za-z0-9._-]+$/.test(w.supersedes_note) ? w.supersedes_note : null;
    const supersedes = [...new Set([
      ...recorded,
      ...(prior && !sameText && priorContentHash ? [`${priorId}@${priorContentHash}`] : []),
      ...(supersedesNote && supersedesNote !== id ? [supersedesNote] : []),
    ])];
    const body = [
      '---',
      `layer: ${layer}`,
      `scope: ${scope}`,
      `owner: ${owner}`,
      `stage: ${stage}`,
      `iteration: ${iteration}`,
      `run: ${oneLine(runId)}`,
      `at: ${first}`,
      `updated: ${at}`,
      `use: ${prev}`,
      `title: ${metaValue(title)}`,
      `contentHash: ${hash}`,
      `subject: ${metaValue(id.slice(pref.length))}`,
      ...(Number.isInteger(w.generation) && w.generation > 0 ? [`generation: ${w.generation}`] : []),
      ...(w.provenance && typeof w.provenance === 'object' ? [`provenance: ${metaValue(w.provenance)}`] : []),
      ...(supersedes.length ? [`supersedes: ${metaValue(supersedes)}`] : []),
      ...(reason ? [`reason: ${metaValue(reason)}`] : []),
      '---',
      '',
      content,
      '',
    ].join('\n');
    fs.writeFileSync(file, body, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on odd filesystems */ }
    if (priorId && priorId !== id) {
      try { fs.unlinkSync(path.join(dir, `${priorId}.md`)); } catch { /* the new note still carries its history */ }
    }
    out.push({ id, layer, scope, owner, title, updated: exists || !!priorId, contentHash: hash, supersedes: priorId && priorId !== id ? priorId : null });
    made += 1;
  }
  return out;
}

// Parse one note file: `{ id, file, meta, body }`, or null when it is not a note.
function readNote(dir, name) {
  if (!name.endsWith('.md') || name.startsWith('.')) return null;
  const file = path.join(dir, name);
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const meta = parseNote(text);
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  if (!meta || !body) return null;
  return { id: name.slice(0, -3), file, meta, body };
}

// #27: a cache of parsed notes sits beside them (`.index.json`, 0600) so a project
// with tens of thousands of notes does not re-read every file on every recall. It is
// NOT the truth and may be deleted at any time: an entry is reused only while its
// file's mtime and size still match, a miss re-reads that one file, an entry whose
// file is gone is dropped, and a cache of the wrong shape is ignored and rebuilt.
// The notes are the same, in the same order, with or without it.
const INDEX_VERSION = 1;
const indexPath = (dir) => path.join(dir, '.index.json');

function loadIndexNotes(dir) {
  let j;
  try { j = JSON.parse(fs.readFileSync(indexPath(dir), 'utf8')); } catch { return new Map(); }
  if (j?.v !== INDEX_VERSION || !j.notes || typeof j.notes !== 'object') return new Map();
  const out = new Map();
  for (const [name, e] of Object.entries(j.notes)) {
    if (!name.endsWith('.md') || name.startsWith('.')) continue;
    if (!e || typeof e.mtime !== 'number' || typeof e.size !== 'number' || typeof e.meta !== 'object' || !e.meta || typeof e.body !== 'string' || !e.body) continue;
    out.set(name, e);
  }
  return out;
}

function saveIndexNotes(dir, entries) {
  const names = Object.keys(entries).sort();
  const target = indexPath(dir);
  if (!names.length) {
    try { fs.unlinkSync(target); } catch { /* already gone */ }
    return;
  }
  const notes = {};
  for (const name of names) notes[name] = entries[name];
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ v: INDEX_VERSION, notes }), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
  }
}

// Every note, in file-name order. Never follows a symlink out of the directory.
export function loadNotes(rootDir) {
  const dir = memoryDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  const cached = loadIndexNotes(dir);
  const fresh = {};
  const notes = [];
  let changed = false;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.md') || name.startsWith('.')) continue;
    let st;
    try { st = fs.statSync(path.join(dir, name)); } catch { continue; }
    if (!st.isFile()) continue;
    const hit = cached.get(name);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) {
      fresh[name] = hit;
      notes.push({ id: name.slice(0, -3), file: path.join(dir, name), meta: hit.meta, body: hit.body });
      continue;
    }
    const note = readNote(dir, name);
    if (!note) { changed = true; continue; }
    fresh[name] = { mtime: st.mtimeMs, size: st.size, meta: note.meta, body: note.body };
    notes.push(note);
    changed = true;
  }
  for (const name of cached.keys()) if (!(name in fresh)) changed = true;
  if (changed) saveIndexNotes(dir, fresh);
  return markConflicts(notes);
}

// The same notes read straight from the files, neither reading nor writing the
// cache: what a rebuild must reproduce, and the truth.
export function loadNotesUncached(rootDir) {
  const dir = memoryDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  const notes = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const note = readNote(dir, name);
    if (note) notes.push(note);
  }
  return markConflicts(notes);
}

// #27: two notes in the same scope whose subject is the same question but whose
// text differs are different conclusions about it. Both stay (nothing is resolved
// automatically); each names the other in `conflicts`, sorted and stable.
function markConflicts(notes) {
  const byKey = new Map();
  for (const n of notes) {
    const k = `${n.meta.layer}\n${n.meta.scope}\n${n.meta.owner}\n${n.meta.subject ?? ''}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(n);
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    // two files of one subject with the same text are one decision written twice
    if (group.every((n) => (n.meta.contentHash ?? hashOf(n.body)) === (group[0].meta.contentHash ?? hashOf(group[0].body)))) continue;
    const ids = group.map((n) => n.id).sort();
    for (const n of group) n.conflicts = ids.filter((x) => x !== n.id);
  }
  return notes;
}

// Frontmatter plus body of one note (`supersedes` is always an array; a `provenance`
// object, the run that read a superseded note back, is decoded once here).
function parseNote(text) {
  const meta = parseMeta(text);
  if (!meta) return null;
  if (meta.supersedes !== undefined && !Array.isArray(meta.supersedes)) meta.supersedes = [String(meta.supersedes)];
  if (typeof meta.provenance === 'string') {
    try { meta.provenance = JSON.parse(meta.provenance); } catch { /* keep the raw text */ }
  }
  return meta;
}

function parseMeta(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split('\n')) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const k = line.slice(0, at).trim();
    let v = line.slice(at + 1).trim();
    if (v.startsWith('"') || v.startsWith('[') || v === 'true' || v === 'false' || /^-?\d+$/.test(v)) {
      try { v = JSON.parse(v); } catch { /* keep the raw text */ }
    }
    out[k] = v;
  }
  return out;
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'it', 'for', 'on', 'with', 'this', 'that', 'be', 'as', 'at', 'by']);
const tokenize = (s) => String(s ?? '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((t) => t && t.length > 1 && !STOP.has(t));

// Score every note against a query and return the top k the reader may see.
// readable: (note) → boolean (L1 only for its own stage; L2 group only for that
// group; project always).
export function recall({ rootDir, stage, query, k = RECALL_K, now = Date.now(), readable = null, touch = false }) {
  const notes = loadNotes(rootDir).filter((n) => (readable ? readable(n, stage) : true));
  if (!notes.length) return [];
  const docs = notes.map((n) => ({ ...n, tokens: tokenize(`${n.body} ${n.meta.reason ?? ''}`) }));
  const N = docs.length;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  const q = [...new Set(tokenize(query))];
  const scored = docs.map((d) => {
    let s = 0;
    if (q.length) {
      const tf = new Map();
      for (const t of d.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of q) {
        const f = tf.get(t) ?? 0;
        if (!f) continue;
        s += (f / d.tokens.length) * Math.log(1 + N / (df.get(t) ?? 1));
      }
    }
    const at = Date.parse(d.meta.at ?? d.meta.updated ?? '') || 0;
    const age = at ? Math.max(0, (now - at) / 86400000) : HALF_LIFE_DAYS;
    const rec = Math.exp(-age / HALF_LIFE_DAYS);
    const use = Math.min(1, (Number(d.meta.use) || 0) / 50);
    return { ...d, score: 0.7 * s + 0.2 * rec + 0.1 * use };
  });
  scored.sort((a, b) => b.score - a.score || (a.meta.at ?? '').localeCompare(b.meta.at ?? ''));
  const top = scored.slice(0, Math.max(0, k));
  if (touch) for (const d of top) bumpUse(d.file);
  return top.map(({ id, meta, body, score }) => ({ id, score, layer: meta.layer, scope: meta.scope, owner: meta.owner, at: meta.at ?? null, body }));
}

// Raise a note's `use:` counter (it was injected into a node's context). Best
// effort: a note that cannot be rewritten keeps its old count.
function bumpUse(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = /^---\n([\s\S]*?)\n---/.exec(text);
    if (!m) return;
    const n = (Number(/\nuse: (\d+)/.exec(`${m[1]}\n`)?.[1]) || 0) + 1;
    const head = m[1].replace(/\nuse: \d+/, `\nuse: ${n}`);
    fs.writeFileSync(file, `---\n${head}\n---${text.slice(m[0].length)}`, { mode: 0o600 });
  } catch { /* the next recall just sees the old count */ }
}

// May a stage read this note?
export function readableBy(note, stage, stageGroup = null) {
  const scope = note?.meta?.scope;
  if (scope === 'agent') return note.meta.owner === stage;
  if (scope === 'group') return stageGroup !== null && note.meta.owner === stageGroup;
  return true; // project
}
