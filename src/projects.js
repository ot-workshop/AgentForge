// #82 (shangxinha: 「我能切换到你们的测试项目看测试流水线，已部署的当正式项目」): a
// serve may know MORE THAN ONE project — the deployed one (read-only) and a working copy
// a person may edit. The table is explicit, never discovered (a stray directory under
// agentforge-live/ must not become a project by accident):
//
//   <rootDir>/projects.json
//   { "projects": [
//       { "name": "正式", "root": ".", "run": false, "write": false },
//       { "name": "测试", "root": "/home/raft/af-work", "run": true, "write": true }
//   ] }
//
// No file: exactly one project, the server's own root, run + write — today's behaviour,
// unchanged. `name` is the key a request uses; the root is resolved as given (an
// absolute path, or one relative to the file's directory) and must be a directory.
// #93 (shangxinha: 「我看不到权限差异的配置」): two switches per project, not one —
//   run   — may the canvas start a run in it (`POST /run`; `run.start` included)
//   write — may a flow/credential/schedule/butler request write into it
// Looking and downloading are always allowed. The old single `writable` is still read
// (run = write = writable), so an old table keeps its meaning.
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
      return { projects: [{ name: 'default', root: path.resolve(rootDir), run: true, write: true, self: true }] };
    }
    return { projects: [], error: bad('fix the project table: it cannot be read', e.code ?? e.message) };
  }
  let doc;
  try { doc = JSON.parse(raw); } catch (e) { return { projects: [], error: bad('fix the project table: it is not JSON', e.message) }; }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.projects)) return { projects: [], error: bad('the project table is {"projects": [{name, root, run, write}]}') };
  const base = path.dirname(file);
  const projects = [];
  const seen = new Set();
  for (const [i, p] of doc.projects.entries()) {
    if (!p || typeof p !== 'object') return { projects: [], error: bad(`projects[${i}] is an object {name, root, run, write}`) };
    if (typeof p.name !== 'string' || !NAME.test(p.name)) return { projects: [], error: bad(`projects[${i}].name is 1-64 letters, digits, _ - . or CJK`, p.name ?? null) };
    if (seen.has(p.name)) return { projects: [], error: bad(`projects[${i}].name "${p.name}" is used twice`) };
    if (typeof p.root !== 'string' || !p.root) return { projects: [], error: bad(`projects[${i}].root is the project directory`, p.root ?? null) };
    // #93: run / write are the two switches; the old `writable` still means both
    const switches = (() => {
      const legacy = typeof p.writable === 'boolean' ? { run: p.writable, write: p.writable } : null;
      const run = typeof p.run === 'boolean' ? p.run : legacy?.run;
      const write = typeof p.write === 'boolean' ? p.write : legacy?.write;
      if (typeof run !== 'boolean' || typeof write !== 'boolean') return null;
      // a project that may not write cannot meaningfully run the canvas either: the
      // run would start from a flow file it cannot save — allowed only deliberately
      return { run, write };
    })();
    if (!switches) return { projects: [], error: bad(`projects[${i}] is {name, root, run: bool, write: bool} (an old table's "writable" means both)`, p.writable ?? null) };
    let dir;
    try { dir = fs.realpathSync(path.resolve(base, p.root)); } catch { return { projects: [], error: bad(`projects[${i}].root "${p.root}" is not a directory`) }; }
    if (!fs.statSync(dir).isDirectory()) return { projects: [], error: bad(`projects[${i}].root "${p.root}" is not a directory`) };
    seen.add(p.name);
    projects.push({ name: p.name, root: dir, run: switches.run, write: switches.write, self: false });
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

// #93: the three switches in words, for a refusal and for the page
export function projectSwitches(project) {
  const mark = (b) => (b ? '✓' : '✗');
  return { view: true, run: Boolean(project?.run), write: Boolean(project?.write), text: `看 ${mark(true)} 跑 ${mark(project?.run)} 改 ${mark(project?.write)}` };
}

// A request the project's switches refuse: say which switch, and where it is changed.
export function projectRefusal(project, kind, what) {
  const sw = projectSwitches(project);
  const why = kind === 'run'
    ? `this project may not run (跑 ✗): ${what} is refused`
    : `this project may not be written to (改 ✗): ${what} is refused`;
  return structuredError({
    code: kind === 'run' ? 'E_PROJECT_RUN_DISABLED' : 'E_PROJECT_READ_ONLY',
    severity: 'block',
    locatable: false,
    path: `project:${project?.name ?? '?'}`,
    ids: [`project:${project?.name ?? '?'}`],
    fix: { action: `${why}; the project's 看/跑/改 are changed in the canvas (「项目权限」) or in projects.json`, project: project?.name ?? null, switches: { view: sw.view, run: sw.run, write: sw.write }, switchText: sw.text },
  });
}
