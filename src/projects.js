// #82 (shangxinha: 「我能切换到你们的测试项目看测试流水线，已部署的当正式项目」): a
// serve may know MORE THAN ONE project — the deployed one (read-only) and a working copy
// a person may edit. The table is explicit, never discovered (a stray directory under
// agentforge-live/ must not become a project by accident):
//
//   <rootDir>/projects.json
//   { "projects": [
//       { "name": "正式", "root": ".", "writable": false },
//       { "name": "测试", "root": "/home/raft/af-work", "writable": true }
//   ] }
//
// No file: exactly one project, the server's own root, writable — today's behaviour,
// unchanged. `name` is the key a request uses; the root is resolved as given (an
// absolute path, or one relative to the file's directory) and must be a directory.
// A read-only project refuses every write route (edit/save a flow, start a run).
import fs from 'node:fs';
import path from 'node:path';
import { structuredError } from './errors.js';

export const PROJECTS_FILE = 'projects.json';
const NAME = /^[A-Za-z0-9_\-\u4e00-\u9fff][A-Za-z0-9_.\-\u4e00-\u9fff]{0,63}$/;

const bad = (action, detail) => structuredError({ code: 'E_PROJECTS_FILE', severity: 'block', locatable: false, path: PROJECTS_FILE, ids: [PROJECTS_FILE], fix: { action, ...(detail === undefined ? {} : { detail }) } });

// The project table for one server root: { projects, error? }. A table that cannot be
// read or does not hold up is an ERROR, never a silent fallback to "just the root" —
// a mistyped read-only flag must not quietly make a deployed project editable.
export function readProjects(rootDir) {
  const file = path.join(rootDir, PROJECTS_FILE);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { projects: [{ name: 'default', root: path.resolve(rootDir), writable: true, self: true }] };
    }
    return { projects: [], error: bad('fix the project table: it cannot be read', e.code ?? e.message) };
  }
  let doc;
  try { doc = JSON.parse(raw); } catch (e) { return { projects: [], error: bad('fix the project table: it is not JSON', e.message) }; }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.projects)) return { projects: [], error: bad('the project table is {"projects": [{name, root, writable}]}') };
  const base = path.dirname(file);
  const projects = [];
  const seen = new Set();
  for (const [i, p] of doc.projects.entries()) {
    if (!p || typeof p !== 'object') return { projects: [], error: bad(`projects[${i}] is an object {name, root, writable}`) };
    if (typeof p.name !== 'string' || !NAME.test(p.name)) return { projects: [], error: bad(`projects[${i}].name is 1-64 letters, digits, _ - . or CJK`, p.name ?? null) };
    if (seen.has(p.name)) return { projects: [], error: bad(`projects[${i}].name "${p.name}" is used twice`) };
    if (typeof p.root !== 'string' || !p.root) return { projects: [], error: bad(`projects[${i}].root is the project directory`, p.root ?? null) };
    if (typeof p.writable !== 'boolean') return { projects: [], error: bad(`projects[${i}].writable is true or false (a read-only project refuses edits and runs)`, p.writable ?? null) };
    let dir;
    try { dir = fs.realpathSync(path.resolve(base, p.root)); } catch { return { projects: [], error: bad(`projects[${i}].root "${p.root}" is not a directory`) }; }
    if (!fs.statSync(dir).isDirectory()) return { projects: [], error: bad(`projects[${i}].root "${p.root}" is not a directory`) };
    seen.add(p.name);
    projects.push({ name: p.name, root: dir, writable: p.writable, self: false });
  }
  if (!projects.length) return { projects: [], error: bad('the project table lists no project') };
  return { projects };
}

// The project a request names (`?project=<name>`): the named one, else the first (the
// deployed project is listed first). A name that is not there is refused, not ignored.
export function pickProject(projects, name) {
  if (name === null || name === undefined || name === '') return { project: projects[0] ?? null };
  const found = projects.find((p) => p.name === name);
  if (!found) {
    return {
      project: null,
      error: structuredError({
        code: 'E_UNKNOWN_PROJECT',
        severity: 'block',
        locatable: false,
        path: '?project',
        ids: [`project:${String(name)}`],
        fix: { action: 'name a project from the table', got: String(name), available: projects.map((p) => p.name) },
      }),
    };
  }
  return { project: found };
}

// A write in a read-only project: the deployed one is for looking and running only.
export function readOnlyRefusal(project, what) {
  return structuredError({
    code: 'E_PROJECT_READ_ONLY',
    severity: 'block',
    locatable: false,
    path: `project:${project?.name ?? '?'}`,
    ids: [`project:${project?.name ?? '?'}`],
    fix: { action: `this project is read-only: ${what} is refused; a change goes through its repository (test project → PR → deploy)`, project: project?.name ?? null },
  });
}
