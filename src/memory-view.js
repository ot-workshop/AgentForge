// #94 (shangxinha: 「选中流水线以后，当前项目的记忆、流水线记忆，以及各个 agent 职责这些分层
// 记忆我都在界面上看不到」): what the 记忆 tab and the agent part of 选中节点 show.
//
// Two read-only views, built from files the project already holds (the same files the
// run's recall reads — nothing is written here):
//   memoryView(rootDir) — `.forge/memory/*.md`, grouped by layer:
//       project — L2 at scope project (decisions that belong to the whole project)
//       groups  — L2 at scope group (kept; usually empty today)
//       agents  — L1 notes, grouped by owner (the stage that wrote them)
//       other   — a note in any other bucket is still listed, never dropped
//     With no project memory the view names README.md as a FALLBACK — the background the
//     butler reads — and never calls it a note.
//   rolesView(rootDir)  — agents/*.yaml → `responsibility` → roles/<id>.yaml: each agent's
//     name, display identity, role pointer, and the role's mission/criteria/may/may_not.
//     A missing or broken role is a `problem` sentence on that agent, never a 500.
import fs from 'node:fs';
import path from 'node:path';
import { loadNotesUncached } from './memory.js';
import { loadRole, responsibilityOf } from './roles.js';
import { parseYaml } from './yamlish.js';

const README_MAX = 8000;

// One note as the page gets it: a project-relative `file`, never an absolute path,
// and only the fields the panel shows. The body is the note's text as stored (the
// write path already masked it).
function noteOut(n, rootDir) {
  const m = n.meta ?? {};
  return {
    id: n.id,
    file: path.relative(rootDir, n.file).split(path.sep).join('/'),
    layer: m.layer ?? null,
    scope: m.scope ?? null,
    owner: m.owner ?? null,
    stage: m.stage ?? null,
    run: m.run ?? null,
    iteration: m.iteration ?? null,
    at: m.at ?? null,
    updated: m.updated ?? null,
    use: Number(m.use) || 0,
    title: m.title ?? null,
    reason: m.reason ?? null,
    conflicts: Array.isArray(n.conflicts) ? [...n.conflicts] : [],
    supersedes: Array.isArray(m.supersedes) ? [...m.supersedes] : [],
    superseded_by: m.superseded_by ?? null,
    body: n.body,
  };
}

function readReadme(rootDir) {
  let text;
  try { text = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8'); } catch { return null; }
  if (!text.trim()) return null;
  return text.length > README_MAX ? text.slice(0, README_MAX) + `\n…（README.md 较长，只显示前 ${README_MAX} 个字符）` : text;
}

// Newest first inside a layer; a note with no time sorts last.
const byTime = (a, b) => String(b.updated ?? b.at ?? '').localeCompare(String(a.updated ?? a.at ?? '')) || a.id.localeCompare(b.id);

export function memoryView(rootDir) {
  const notes = loadNotesUncached(rootDir).map((n) => noteOut(n, rootDir));
  const project = notes.filter((n) => n.layer === 'L2' && n.scope === 'project').sort(byTime);
  const groups = notes.filter((n) => n.layer === 'L2' && n.scope === 'group').sort(byTime);
  const agentMap = new Map();
  for (const n of notes.filter((n) => n.layer === 'L1' && n.scope === 'agent').sort(byTime)) {
    const owner = n.owner ?? n.stage ?? '(未知)';
    if (!agentMap.has(owner)) agentMap.set(owner, []);
    agentMap.get(owner).push(n);
  }
  const agents = [...agentMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([owner, list]) => ({ owner, notes: list }));
  const placed = new Set([...project, ...groups, ...agents.flatMap((a) => a.notes)].map((n) => n.id));
  const other = notes.filter((n) => !placed.has(n.id)).sort(byTime);
  const out = { project, groups, agents, other };
  if (!project.length) {
    const body = readReadme(rootDir);
    out.fallback = body === null ? { source: 'README.md', missing: true, body: null } : { source: 'README.md', body };
  }
  return out;
}

function agentFiles(rootDir) {
  let names;
  try { names = fs.readdirSync(path.join(rootDir, 'agents')).filter((f) => /\.ya?ml$/.test(f)).sort(); } catch { return []; }
  return names.map((f) => f.replace(/\.ya?ml$/, ''));
}

// One agent's role view. `problem` is a plain sentence when the spec or its role is
// wrong; whatever the files do say is still in the other fields.
export function roleOfAgent(rootDir, id) {
  const file = `agents/${id}.yaml`;
  const out = { name: id, file, identity: null, responsibility: null, role: null };
  let spec;
  try {
    spec = parseYaml(fs.readFileSync(path.join(rootDir, file), 'utf8'), file);
  } catch (e) {
    out.problem = `${file} 读不出来：${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`;
    return out;
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    out.problem = `${file} 不是一份 agent 规范`;
    return out;
  }
  const ident = spec.identity && typeof spec.identity === 'object' && !Array.isArray(spec.identity) ? spec.identity : null;
  out.name = typeof spec.name === 'string' && spec.name ? spec.name : id;
  out.identity = ident ? { role: typeof ident.role === 'string' ? ident.role : null } : null;
  const ptr = responsibilityOf(spec);
  out.responsibility = ptr.status === 'ok' ? ptr.id : ptr.id ?? null;
  if (ptr.status === 'absent') {
    out.problem = `${file} 没有写 responsibility（这个 agent 还没有对应的职责）`;
    return out;
  }
  if (ptr.status === 'invalid') {
    out.problem = `${file} 的 responsibility 不合法：${ptr.reason}`;
    return out;
  }
  const loaded = loadRole(rootDir, ptr.id);
  if (loaded.missing) {
    out.problem = `找不到职责文件 roles/${ptr.id}.yaml（${file} 的 responsibility 指向它）`;
    return out;
  }
  if (loaded.invalid) {
    out.problem = `职责文件 roles/${ptr.id}.yaml 读不出来：${loaded.reason}`;
    return out;
  }
  const r = loaded.role;
  out.role = { id: r.id, file: `roles/${r.id}.yaml`, mission: r.mission, criteria: r.criteria, may: r.may, may_not: r.may_not };
  return out;
}

export function rolesView(rootDir) {
  return agentFiles(rootDir).map((id) => roleOfAgent(rootDir, id));
}
