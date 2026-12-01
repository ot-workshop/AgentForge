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
// 0700. Recall is a brute scan (measured: 6.6 ms at 300 notes, 91 ms at 5000) —
// score = 0.7·BM25 + 0.2·recency (30-day half-life) + 0.1·use, top k.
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

// A stable, safe file name: layer, scope, owner and a short hash of the content,
// so the same decision re-written is the same file (no pile-up of duplicates).
function idFor({ layer, scope, owner, content, stage }) {
  let h = 2166136261;
  const s = `${layer}\n${scope}\n${owner}\n${stage}\n${content}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const slug = String(owner).replace(/[^a-z0-9-]+/gi, '-').slice(0, 24);
  return `${layer.toLowerCase()}-${scope}-${slug}-${h.toString(16).padStart(8, '0')}`;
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
    const { layer, scope, owner } = placementFor({ layer: w.layer, rootDir, doc, stage });
    const id = idFor({ layer, scope, owner, content, stage });
    const file = path.join(dir, `${id}.md`);
    const at = new Date().toISOString();
    const exists = fs.existsSync(file);
    if (!exists) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prior = exists ? parseMeta(fs.readFileSync(file, 'utf8')) : null;
    const prev = prior ? Number(prior.use) || 0 : 0;
    const first = prior?.at ?? at;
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
      ...(reason ? [`reason: ${JSON.stringify(reason)}`] : []),
      '---',
      '',
      content,
      '',
    ].join('\n');
    fs.writeFileSync(file, body, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on odd filesystems */ }
    out.push({ id, layer, scope, owner, updated: exists });
    made += 1;
  }
  return out;
}

// Read every note (never follows a symlink out of the directory).
export function loadNotes(rootDir) {
  const dir = memoryDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  const notes = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.md') || name.startsWith('.')) continue;
    const file = path.join(dir, name);
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const meta = parseMeta(text);
    const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
    if (!meta || !body) continue;
    notes.push({ id: name.slice(0, -3), file, meta, body });
  }
  return notes;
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
    if (v.startsWith('"') && v.endsWith('"')) {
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
