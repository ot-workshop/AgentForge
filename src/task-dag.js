// Task DAG scheduling for a `type: pipeline` node (#流水线, shangxinha 2026-12-20:
// 「有联系的流水线之间如何规划任务串行调度约束，无关联任务保持并行」).
//
//   - id: do-domains
//     type: pipeline
//     tasks: "{{planner.tasks}}"      # a list of {id?, domain|flow, task|params..., depends_on?}
//     tasks_max: 4                     # at most this many tasks at once (default 4, 1..16)
//
// One task = one child run. `domain` picks `flows/<domain>.yaml` (domain `frontend`
// → `flows/frontend.yaml`; `web-frontend` → `flows/web-frontend.yaml`); `flow` names
// the child flow directly. A task's place in the plan is its `depends_on` list
// (task ids or indexes), plus one deterministic rule: two tasks whose declared
// `writes` (files they modify) intersect are ordered — the earlier one in the list
// runs first. A task starts only when every task it depends on ended ok, at most
// `tasks_max` at a time; independent tasks run at the same time, dependent ones in
// order. A failing or blocked task blocks only what depends on it.
//
// Pure: no processes here. run.js starts the children (`runTaskDag`), pages read the
// parent's stage.end: outputs.sub_pipeline is {tasks: [...], ok, failed, blocked}.
import { structuredError } from './errors.js';

export const TASKS_DEFAULT_MAX = 4;
export const TASKS_MAX_LIMIT = 16;

// `tasks` / `tasks_max` on a pipeline node, as the validator judges it: {action, field}.
export function checkTasksNode(node) {
  const problems = [];
  const t = node?.tasks;
  if (t === undefined) {
    if (node?.tasks_max !== undefined) problems.push({ action: 'tasks_max only applies to a pipeline node with tasks', field: 'tasks_max' });
    return problems;
  }
  if (typeof t !== 'string' || !/^\{\{\s*[^}]+\s*\}\}$/.test(t.trim())) {
    problems.push({ action: 'tasks is a template naming a list: "{{planner.tasks}}" or "{{node.output}}"', field: 'tasks', got: t ?? null });
  }
  if (node?.pipeline !== undefined || node?.parallel !== undefined) problems.push({ action: 'a task-DAG pipeline node names `tasks:` instead of `pipeline:` / `parallel:`', field: 'tasks' });
  if (node?.tasks_max !== undefined && (!Number.isInteger(node.tasks_max) || node.tasks_max < 1 || node.tasks_max > TASKS_MAX_LIMIT)) {
    problems.push({ action: `tasks_max is an integer 1..${TASKS_MAX_LIMIT} (default ${TASKS_DEFAULT_MAX})`, field: 'tasks_max', got: node.tasks_max ?? null });
  }
  return problems;
}

export function tasksMaxOf(node) {
  const m = node?.tasks_max;
  return Number.isInteger(m) && m >= 1 ? Math.min(m, TASKS_MAX_LIMIT) : TASKS_DEFAULT_MAX;
}

const badTasks = (stage, action, extra = {}) => structuredError({
  code: 'E_TASKS_INPUT', severity: 'block', locatable: false,
  path: `runs#${stage}.tasks`, ids: [`stage:${stage}`], fix: { action, ...extra },
});

// The child flow a task runs: `flow:` as written, or `flows/<domain>.yaml` (a domain
// whose flow file exists as `flows/<domain>-*.yaml` alone, e.g. frontend →
// web-frontend, is matched; otherwise the exact name is used and the run reports
// E_SUBPIPELINE_NOT_FOUND for it).
export function flowOfTask(task, rootDir, fs, path) {
  if (typeof task?.flow === 'string' && task.flow.trim()) return task.flow.trim();
  const d = typeof task?.domain === 'string' ? task.domain.trim() : '';
  if (!d) return null;
  const exact = `flows/${d}.yaml`;
  if (fs.existsSync(path.join(rootDir, exact))) return exact;
  const dir = path.join(rootDir, 'flows');
  const hit = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith(`${d}-`) && f.endsWith('.yaml')).sort()[0] : null;
  return hit ? `flows/${hit}` : exact;
}

// The child flow's params for a task: a `params` object if given, else `{task}` plus
// whatever the task declares under `with`; a `domain` task also gets `domain` when
// its flow declares that param? No — the child's own param list judges (E_INVALID_ARGS).
export function taskParams(task) {
  if (task?.params && typeof task.params === 'object' && !Array.isArray(task.params)) return { ...task.params };
  const out = { ...(task?.with && typeof task.with === 'object' ? task.with : {}) };
  if (typeof task?.task === 'string' && out.task === undefined) out.task = task.task;
  if (typeof task?.request === 'string' && out.request === undefined) out.request = task.request;
  return out;
}

// Normalise the resolved `tasks` value into a plan: {order: [id...], tasks: {id → task},
// deps: {id → [ids]}} or {error}. Ids default to `<domain>-<n>` / `task-<n>`; a task
// may name a dependency by id or by its 0-based index.
export function planTasks(raw, stage) {
  let list = raw;
  if (typeof list === 'string') {
    const t = list.trim();
    if (!t.startsWith('[')) return { error: badTasks(stage, 'tasks must resolve to a JSON array of task objects', { got: t.slice(0, 80) }) };
    try { list = JSON.parse(t); } catch { return { error: badTasks(stage, 'tasks must resolve to a JSON array of task objects', { got: t.slice(0, 80) }) }; }
  }
  if (typeof list === 'object' && list && !Array.isArray(list) && Array.isArray(list.tasks)) list = list.tasks;
  if (!Array.isArray(list)) return { error: badTasks(stage, 'tasks must resolve to a JSON array of task objects (for example a planner node\'s json output)', { got: list === undefined ? null : typeof list }) };
  const tasks = {};
  const order = [];
  const ids = [];
  const origIds = {}; // the task's own `id` as written → normalised id
  list.forEach((t, i) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return ids.push(null);
    // the id becomes the child run id suffix (`<parent>-<stage>-<id>`): lowercase,
    // dashes only, never a bare number (that shape is the turn/collision suffix).
    let id = typeof t.id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(t.id) && !/^\d+$/.test(t.id) ? t.id : null;
    if (!id) id = typeof t.domain === 'string' && t.domain ? `task-${t.domain.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()}` : null;
    if (!id || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) id = `task-${i + 1}`;
    let base = id; let n = 2;
    while (Object.hasOwn(tasks, id)) id = `${base}-${n++}`;
    ids.push(id);
    if (typeof t.id === 'string' && t.id && !Object.hasOwn(origIds, t.id)) origIds[t.id] = id;
    tasks[id] = { ...t, id };
    order.push(id);
  });
  if (!order.length) return { order, tasks, deps: {}, error: list.some((x) => !x || typeof x !== 'object' || Array.isArray(x)) ? badTasks(stage, 'every task is an object: {id?, domain|flow, task, depends_on?, writes?}') : null };
  if (list.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) return { error: badTasks(stage, 'every task is an object: {id?, domain|flow, task, depends_on?, writes?}') };
  const deps = Object.fromEntries(order.map((id) => [id, new Set()]));
  for (const id of order) {
    const t = tasks[id];
    const d = t.depends_on;
    if (d === undefined || d === null) continue;
    if (!Array.isArray(d)) return { error: badTasks(stage, `task ${id}: depends_on is a list of task ids (or indexes)`, { task: id }) };
    for (const x0 of d) {
      const x = typeof x0 === 'string' && Object.hasOwn(origIds, x0) ? origIds[x0] : x0;
      let ref = null;
      if (typeof x === 'number' && Number.isInteger(x) && ids[x]) ref = ids[x];
      else if (typeof x === 'string' && Object.hasOwn(tasks, x)) ref = x;
      else if (typeof x === 'string' && /^\d+$/.test(x) && ids[Number(x)]) ref = ids[Number(x)];
      if (!ref) return { error: badTasks(stage, `task ${id}: depends_on names "${x}", which is not a task id or index in this plan`, { task: id, depends_on: x }) };
      if (ref === id) return { error: badTasks(stage, `task ${id} depends on itself`, { task: id }) };
      deps[id].add(ref);
    }
  }
  // Deterministic rule: a later task that writes a file an earlier task also writes
  // depends on it (same-file writes never run at the same time, whoever declared them).
  const writerOf = new Map();
  for (const id of order) {
    const w = Array.isArray(tasks[id].writes) ? tasks[id].writes.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [];
    for (const f of w) {
      if (writerOf.has(f) && writerOf.get(f) !== id) deps[id].add(writerOf.get(f));
      writerOf.set(f, id);
    }
  }
  // A cycle is a plan error: the run reports E_TASKS_INPUT before any child starts.
  const cyc = findCycle(order, deps);
  if (cyc) return { error: badTasks(stage, `the task dependencies form a cycle: ${cyc.join(' → ')}`, { cycle: cyc }) };
  // A file written by tasks that are NOT ordered by dependencies would run
  // concurrently: order is already added above (the earlier writer first), so
  // this cannot happen; `checkTaskPlan` re-checks for the caller.
  return { order, tasks, deps: Object.fromEntries(order.map((id) => [id, [...deps[id]]])) };
}

function findCycle(order, deps) {
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    state.set(id, 1); stack.push(id);
    for (const d of (deps.get ? (deps.get(id) ?? []) : (deps[id] ?? []))) {
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!state.get(d)) { const r = visit(d); if (r) return r; }
    }
    stack.pop(); state.set(id, 2); return null;
  };
  for (const id of order) if (!state.get(id)) { const r = visit(id); if (r) return r; }
  return null;
}
