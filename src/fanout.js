// #96 B (员工一号's plan, docs/parallel-jobs.md): a node-level `fanout`.
//
//   - id: prompt
//     uses: block:prompt@1            # any node kind (agent / script / call / judge)
//     fanout:
//       over: "{{params.topics}}"     # a {{params.x}} or {{node.output}} that resolves to a JSON array
//       as: "item"                    # optional, default "item": the name each instance sees
//       max: 4                        # optional, default 2: at most this many instances run at once
//
// One **job** = the fan-out node and its instances: the node runs once per element
// of `over`, at most `max` at a time, each instance in its own node directory
// `<stage>~<i>@1` (i from 1, input order) and its own `<stage>~<i>@1.json` record.
// The instances append their stage.start/stage.end to the run's one event stream
// (under the instance name); the main node is one stage.end under its own id whose
// submit.outputs.items is `{items: [...]}` in input order and whose status is the
// job's: any instance failed → the node failed, with `fanout: {total, ok, failed}`.
// Nothing here starts a process; run.js calls these helpers, the pages read them.
import { structuredError } from './errors.js';

export const FANOUT_DEFAULT_MAX = 2;
export const FANOUT_MAX_LIMIT = 16;
export const FANOUT_AS_RE = /^[a-z][a-z0-9_]{0,31}$/;

// `fanout:` as the validator judges it: a list of {action, field} problems.
export function checkFanoutNode(node) {
  const problems = [];
  const f = node?.fanout;
  if (f === undefined) return problems;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return [{ action: 'fanout is {over, as?, max?}', field: 'fanout' }];
  if (typeof f.over !== 'string' || !f.over.trim() || !/^\{\{\s*[^}]+\s*\}\}$/.test(f.over.trim())) {
    problems.push({ action: 'fanout.over is a template naming a param or an upstream output: "{{params.topics}}" or "{{fetch.items}}"', field: 'fanout.over', got: f.over ?? null });
  }
  if (f.as !== undefined && (typeof f.as !== 'string' || !FANOUT_AS_RE.test(f.as))) {
    problems.push({ action: 'fanout.as is 1-32 chars: a-z 0-9 _ starting with a letter (default "item")', field: 'fanout.as', got: f.as ?? null });
  }
  if (f.max !== undefined && (!Number.isInteger(f.max) || f.max < 1 || f.max > FANOUT_MAX_LIMIT)) {
    problems.push({ action: `fanout.max is an integer 1..${FANOUT_MAX_LIMIT} (default ${FANOUT_DEFAULT_MAX})`, field: 'fanout.max', got: f.max ?? null });
  }
  for (const k of Object.keys(f)) if (!['over', 'as', 'max'].includes(k)) problems.push({ action: 'fanout has only over, as and max', field: `fanout.${k}` });
  return problems;
}

// The validated settings of a node's fanout, or null when the node has none.
export function fanoutOf(node) {
  const f = node?.fanout;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  if (typeof f.over !== 'string' || !f.over.trim()) return null;
  const max = Number.isInteger(f.max) && f.max >= 1 ? Math.min(f.max, FANOUT_MAX_LIMIT) : FANOUT_DEFAULT_MAX;
  const as = typeof f.as === 'string' && FANOUT_AS_RE.test(f.as) ? f.as : 'item';
  return { over: f.over.trim(), as, max };
}

// The instance's stage name: `<stage>~<i>`, i from 1 in input order.
export const instanceStage = (stage, i) => `${stage}~${i}`;

const badInput = (stage, action, extra = {}) => structuredError({
  code: 'E_FANOUT_INPUT',
  severity: 'block',
  locatable: false,
  path: `runs#${stage}.fanout.over`,
  ids: [`stage:${stage}`],
  fix: { action, ...extra },
});

// What `over` must be: a JSON array of items (each an object, or a value passed as
// the item). `raw` is the template's resolved value. An empty array is valid: the
// job has zero instances and produces `{items: []}`.
export function itemsOf(raw, stage) {
  if (Array.isArray(raw)) return { items: raw };
  return { items: null, error: badInput(stage, 'fanout.over must resolve to a JSON array (for example a param given as a JSON array, or an upstream node\'s json output)', { got: typeof raw === 'string' ? raw.slice(0, 80) : raw ?? null }) };
}

// The `with` values one instance runs with: the node's bound `with` plus the
// element under `as` (the element may be any JSON value; a string stays a string).
export function instanceWith(withValues, item, as = 'item') {
  return { ...(withValues && typeof withValues === 'object' ? withValues : {}), [as]: item };
}

// What a re-run of the same job still has to do, from the previous job's record
// (`items`, 0-based `okIndexes`, `results`): the previous job's succeeded items are
// filled in (when the items are the same), the rest run again. Returns the items
// still to run with their original indexes, and the cached results by index.
export function resumePlan(items, prior) {
  const out = { todo: [], cached: new Map() };
  if (!prior || !Array.isArray(prior.items) || !Array.isArray(prior.okIndexes)) {
    items.forEach((item, i) => out.todo.push({ index: i, item }));
    return out;
  }
  const same0 = items.length === prior.items.length && items.every((x, i) => JSON.stringify(x) === JSON.stringify(prior.items[i]));
  if (!same0) {
    items.forEach((item, i) => out.todo.push({ index: i, item }));
    return out;
  }
  const ok = new Set(prior.okIndexes);
  const results = prior.results && typeof prior.results === 'object' ? prior.results : {};
  items.forEach((item, i) => {
    if (ok.has(i) && Object.hasOwn(results, String(i))) out.cached.set(i, results[String(i)]);
    else out.todo.push({ index: i, item });
  });
  return out;
}

// How many `over` items were given by a param: a string that is a JSON array is
// parsed once; a declared json/array param may already be an array.
export function parseParamArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (!t.startsWith('[')) return value;
  try { const v = JSON.parse(t); return Array.isArray(v) ? v : value; } catch { return value; }
}

// The main node's Submit from the instance results, in input order:
//   results: [{ index (0-based), item, status, outputs?, summary?, error? }]
// The job is ok only when every instance is ok; outputs.items is `[outputs of each
// instance in input order]` (an array of whatever outputs the node declared).
export function aggregate({ stage, results, total = results.length, max = FANOUT_DEFAULT_MAX, durationMs = 0 }) {
  const list = [...results].sort((a, b) => a.index - b.index);
  const ok = list.filter((r) => r.status === 'ok');
  const failed = list.filter((r) => r.status !== 'ok');
  const items = list.map((r) => (r.status === 'ok' ? r.outputs ?? null : null));
  const firstErr = failed[0]?.error ?? null;
  const error = failed.length
    ? structuredError({
      code: 'E_FANOUT_ITEM_FAILED',
      severity: 'block',
      locatable: false,
      path: `runs#${stage}.fanout`,
      ids: [`stage:${stage}`],
      fix: { action: `${failed.length} of ${total} fanout instances failed (${failed.map((r) => `${stage}~${r.index + 1}`).join(', ')}); the successful instances are kept — rerun fills only the failed items when the node is cache: reuse`, failed: failed.map((r) => ({ instance: instanceStage(stage, r.index + 1), index: r.index, code: r.error?.code ?? null })), first: firstErr ? { code: firstErr.code ?? null, action: firstErr.fix?.action ?? null } : null },
    })
    : null;
  const submit = {
    v: 1,
    status: failed.length ? 'failed' : 'ok',
    artifacts: [],
    summary: `fanout ${stage}: ${ok.length}/${total} instances ok${failed.length ? `, ${failed.length} failed` : ''}`,
    evidence: [{ check: 'fanout', cmd: `fanout over ${total} items (max ${max} at once)`, exit: failed.length ? 1 : 0, total, ok: ok.length, failed: failed.length }],
    outputs: { items },
    runtime: { name: 'fanout', duration_ms: durationMs },
  };
  return {
    status: failed.length ? 'failed' : 'ok',
    error,
    submit,
    total,
    counts: { total, ok: ok.length, failed: failed.length },
    // what a later run's `cache: reuse` reads to fill only the failed items
    items: list.map((r) => r.item),
    okIndexes: ok.map((r) => r.index),
    results: Object.fromEntries(ok.map((r) => [String(r.index), r.outputs ?? null])),
  };
}

// A tiny work pool: run `worker(i)` for i in 0..n-1 with at most `max` at once.
// Results come back in index order. The first failure does not cancel the others
// (successful instances are kept); the pool just finishes what it started.
export async function pool(n, max, worker) {
  const out = new Array(n);
  let next = 0;
  const run = async () => {
    for (;;) {
      const i = next++;
      if (i >= n) return;
      out[i] = await worker(i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(max, n)) }, run));
  return out;
}
