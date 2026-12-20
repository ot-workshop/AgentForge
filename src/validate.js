// Flow / block validation (v2.4 §2.3, §2.9-adjacent, appendix A A3).
// One validator for humans (canvas) and agents: same engine, same errors.
import fs from 'node:fs';
import path from 'node:path';
import { structuredError } from './errors.js';
import { parseYaml } from './yamlish.js';
import { loadRole, responsibilityOf, mergePermissions } from './roles.js';
import { isPlainNode, checkPlainNode } from './plain.js';
import { checkPipelineNode } from './pipeline.js';
import { START_FIELDS, START_ID, START_TYPE, MAX_CONCURRENCY, flowConfigOf } from './flow-start.js';
import { checkNodeRetry } from './plain.js';
import { checkFanoutNode } from './fanout.js';
import { parseCron, TRIGGER_TYPES } from './triggers.js';
import { checkConnector, checkCallNode, connectorFile, connectorNames } from './connectors.js';
import { PARAM_NAME_RE, PARAM_TYPES, coerceDefault, templateRefs, stringLeaves } from './params.js';

// The executors the platform can start (#流水线:#26). `fake` is the test harness only.
export const EXECUTOR_NAMES = ['opencode', 'claude-code', 'codex', 'fake'];

// Edge-level `on` / `max_iterations` / `on_exhausted` are P0 since #流水线:#10;
// `loop_id` / `group` stay P0.5.
export const P0_UNSUPPORTED_FIELDS = ['loop_id', 'group'];
const MAX_NODES = 100;
const MAX_FANOUT = 8;
const MAX_DEPTH = 3;

const code = (c, extra) =>
  structuredError({
    code: c,
    severity: extra.severity ?? 'block',
    locatable: extra.locatable ?? true,
    path: extra.path,
    ids: extra.ids ?? [],
    fix: extra.fix ?? null,
  });

export function loadYamlFile(file) {
  try {
    return parseYaml(fs.readFileSync(file, 'utf8'), file);
  } catch (e) {
    throw {
      errors: [code('E_SCHEMA_INVALID', { locatable: false, path: file, fix: { action: 'fix-syntax', detail: e.message } })],
      exitCode: 1,
    };
  }
}

// #43 ②: `--strict-start` / `FORGE_STRICT_START=1` turns the transition period's
// `E_START_REQUIRED` warning into the block it will always be: a flow without a
// start node is refused with the same code, path and fix — only its severity moves.
// Every reader of a flow (validate, run, serve, the canvas route) goes through this
// so one switch means the same thing everywhere.
export function strictStartFrom(flag = false, env = process.env) {
  return flag === true || env?.FORGE_STRICT_START === '1';
}
export function applyStrictStart(errors, strict = false) {
  if (!strict) return errors;
  return (Array.isArray(errors) ? errors : []).map((e) => (e && e.code === 'E_START_REQUIRED' ? { ...e, severity: 'block' } : e));
}


// A flow may be a plain list of stage names (linear sample) or a FlowGraph.
//   projectDir -- the ONE project directory every file-reading rule uses
//                 (`blocks/`, `agents/`, `checks/`). When the caller gives it, it
//                 is used as-is; when it does not, it is resolved once from
//                 `file` (the flow's nearest ancestor holding blocks/). It is
//                 never re-derived per rule, so a caller cannot get a mix of
//                 "some rules judged the flow's project, others the cwd's".
// ---------------------------------------------------------------------------
// Graph helpers (#流水线:#10). Edges are identified by their index in `edges`;
// node ids are compared as strings. No object is ever used as a Map/Set key.
// ---------------------------------------------------------------------------

// Is this edge a "transporting" one for contract seams (cb43dbad 第 1 条)?
function transports(e) {
  if (!e.on || typeof e.on !== 'object') return true;
  return e.on.status === 'pass';
}

// Nodes that can reach `id` by following edges backwards.
function upstreamOf(id, edges) {
  const seen = new Set();
  const stack = edges.filter((x) => x.to === id).map((x) => x.from);
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const x of edges) if (x.to === cur && !seen.has(x.from)) stack.push(x.from);
  }
  return seen;
}

// Tarjan SCCs over node ids; edges only contribute from/to.
function stronglyConnected(ids, edges) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const out = [];
  const adj = new Map(ids.map((id) => [id, []]));
  for (const e of edges) if (adj.has(e.from)) adj.get(e.from).push(e.to);
  const visit = (v) => {
    idx.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), idx.get(w)));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      for (;;) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      out.push(comp);
    }
  };
  for (const id of ids) if (!idx.has(id)) visit(id);
  return out;
}

// Back edges, 员工一号 第 13 条 (aadab14f) + 第 15 条 (a9da62b8): per SCC, in
// file order. Repeatedly take the first remaining edge carrying a positive
// integer max_iterations; if there is none, take the first edge whose removal
// leaves its target able to reach its source. The taken edge is a back edge and
// leaves the list; a self-loop is always a back edge. Two loops that share one
// back edge are not judged here: one max_iterations cannot bound two loops, and
// the runtime's per-loopId counter stops them (第 15 条).
export function backEdgesOfScc(scc, loopEdges) {
  const list = [...loopEdges].sort((a, b) => a.index - b.index);
  const back = [];
  const reachesOver = (from, to, live) => {
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop();
      for (const x of live) {
        if (x.from !== cur) continue;
        if (x.to === to) return true;
        if (!seen.has(x.to)) {
          seen.add(x.to);
          stack.push(x.to);
        }
      }
    }
    return false;
  };
  for (;;) {
    const bounded = list.find((e) => Number.isInteger(e.raw.max_iterations) && e.raw.max_iterations > 0);
    let picked = bounded ?? null;
    if (!picked) {
      for (const e of list) {
        if (e.from === e.to) { picked = e; break; }
        const live = list.filter((x) => x !== e);
        if (reachesOver(e.to, e.from, live)) { picked = e; break; }
      }
    }
    if (!picked) break;
    list.splice(list.indexOf(picked), 1);
    back.push({ ...picked, liveAfter: [...list], liveWith: [...list, picked] });
  }
  return { back };
}

// `on` itself: `from` is a value source, `status` a state, an optional `check`
// names a checker (员工一号 aa5f8e59).
function onError(file, e) {
  const on = e.on;
  const where = `${file}#${e.id ?? e.from + '->' + e.to}.on`;
  const ids = [e.from, e.to];
  if (typeof on !== 'object' || Array.isArray(on)) {
    return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, on: on ?? null, expected: '{from, status[, check]}' } });
  }
  // #121 (shangxinha: 「有没有更通用的解决办法」的第三层): `on: {after: fail}` — an
  // edge taken when the node ended in that state (a failed review may continue to
  // test). Only `after` is allowed; the old `{status: ...}` / `{always: true}` stay.
  if (typeof on.after === 'string' && on.after) {
    if (!['pass', 'fail', 'error'].includes(on.after) || Object.keys(on).some((k) => k !== 'after')) {
      return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, field: 'after', expected: '{after: pass | fail | error}', actual: on } });
    }
    if (on.from !== undefined && !/^(check\.(result|status)|input\.|\{\{)/.test(String(on.from))) {
      return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, field: 'from', expected: 'check.result | check.status | input.*', actual: String(on.from) } });
    }
    return null;
  }
  // #39: `on: {always: true}` (or `on: always`) is a fall-through edge: the walk
  // takes it only when no pass/fail/error edge matched.
  const always = on.always === true || on.status === 'always';
  if (!always && !['pass', 'fail', 'error'].includes(on.status)) {
    return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, field: 'status', expected: 'pass | fail | error | always', actual: on.status ?? null } });
  }
  if (always && (on.always === true ? Object.keys(on).some((k) => k !== 'always') : Object.keys(on).length > 1)) {
    return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, field: 'always', expected: '{always: true} (nothing else on this edge)', actual: on } });
  }
  if (on.from !== undefined && !/^(check\.(result|status)|input\.|\{\{)/.test(String(on.from))) {
    return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, field: 'from', expected: 'check.result | check.status | input.*', actual: String(on.from) } });
  }
  if (on.check !== undefined && (typeof on.check !== 'string' || !on.check.trim())) {
    return code('E_CONTRACT_MISMATCH', { path: where, ids, fix: { edge: e.id ?? null, field: 'check', expected: 'a checker name', actual: on.check } });
  }
  return null;
}

// An `on.check` must name one of the target stage's checkers (aa5f8e59).
function checkRefError(file, e, target) {
  if (e.on?.check === undefined) return null;
  const checks = (target?.checks ?? []).map((c) => c?.name ?? c);
  if (checks.includes(e.on.check)) return null;
  return code('E_CONTRACT_MISMATCH', {
    path: `${file}#${e.id ?? e.from + '->' + e.to}.on`,
    ids: [e.from, e.to],
    fix: { edge: e.id ?? null, field: 'check', expected: checks, actual: e.on.check },
  });
}

// Resolve a `{{node.output}}` value against the graph (null when it is not one).
// #48: a `{{node.output}}` in a `with:` is judged the way the run binds it: the
// output exists when the node that provides it — the named one downstream, or any
// upstream node of the taker (a back edge) — declares it on its block (an agent
// node's structured output) or on itself (a script / judge / pipeline). Which
// inputs the taking node declares does not decide it (#47 made `check` a script
// whose `analyze.plan` was then read as "nobody produces it").
function withRefResolvable(id, ids, edges, outputsOf, ref) {
  const [nodeId, ...rest] = String(ref).split('.');
  const out = rest.join('.');
  if (!nodeId || !out || nodeId === 'input') return null;
  const candidates = [nodeId, ...upstreamOf(id, edges)];
  const want = out.split('.')[0];
  for (const nid of candidates) {
    const n = ids.get(nid);
    const info = n && outputsOf(n);
    if (info?.outputs?.includes(want)) return { nodeId, out };
  }
  return null;
}

// `{{params.x}}` is a value a node may be fed with (#63): it has a declared type
// (string/number/boolean) and no node behind it. Only declared names come here — an
// undeclared one is E_UNKNOWN_REF, checked apart — so an unknown name stays a seam error.
function resolveRef(ids, blockOutputs, ref, declaredParams = null) {
  const parts = String(ref).split('.');
  const nodeId = parts[0];
  const out = parts.slice(1).join('.');
  if (nodeId === 'params' && out) {
    const spec = declaredParams && typeof declaredParams === 'object' ? declaredParams[out] : null;
    if (!spec || (spec.type !== 'string' && spec.type !== 'number' && spec.type !== 'boolean')) return null;
    return { nodeId, out, type: spec.type };
  }
  if (!ids.has(nodeId) || !out) return null;
  const info = blockOutputs(ids.get(nodeId)?.uses);
  if (!info || !info.outputs.includes(out)) return null;
  return { nodeId, out, type: info.outputTypes?.[out] ?? null };
}

function listRoleIds(projectRoot) {
  const dir = path.join(projectRoot, 'roles');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5)).sort();
}

export function validateFlow(flow, opts = {}) {
  const { file = '<flow>', p0 = true, projectDir = null, strictStart = false } = opts;
  // #43 ②: `strictStart` reports a missing start node as a block (see the start-node
  // rules below); it never changes any other rule.
  const strict = strictStart === true;
  if (flow == null) return [code('E_SCHEMA_INVALID', { locatable: false, path: file, fix: { action: 'fix-syntax', detail: 'empty document' } })];
  const errors = [];
  if (Array.isArray(flow)) {
    if (flow.length > MAX_NODES) errors.push(code('E_NODE_COUNT_EXCEEDED', { locatable: false, path: file, fix: { count: flow.length, max: MAX_NODES } }));
    return errors;
  }
  if (typeof flow !== 'object') return [code('E_SCHEMA_INVALID', { locatable: false, path: file, fix: { action: 'fix-syntax' } })];
  // P0 unsupported fields: exactly one error per field, pointing at it.
  const nodes = flow.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return [code('E_MISSING_ENTRY', { locatable: false, path: file, fix: { action: 'add-nodes' } })];
  }
  if (nodes.length > MAX_NODES) errors.push(code('E_NODE_COUNT_EXCEEDED', { locatable: false, path: file, fix: { count: nodes.length, max: MAX_NODES } }));
  const ids = new Map(nodes.map((n) => [n.id, n]));

  // Credential objects (M3 block 4): a node's `env` values are `cred://<name>`
  // references only — the same rule `forge run` enforces before any run dir
  // exists. A literal here would be a value a flow smuggles in.
  for (const n of nodes) {
    if (n.env === undefined || n.env === null) continue;
    const entries = Array.isArray(n.env)
      ? n.env.map((x) => { const t = String(x ?? ''); const eq = t.indexOf('='); return [eq > 0 ? t.slice(0, eq) : '', eq > 0 ? t.slice(eq + 1) : '']; })
      : typeof n.env === 'object' ? Object.entries(n.env) : [['', null]];
    for (const [k, v] of entries) {
      const ok = typeof v === 'string' && /^cred:\/\/[a-z0-9][a-z0-9_-]{0,63}$/.test(v) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k);
      if (!ok) errors.push(code('E_CREDENTIAL_REF_INVALID', { path: `${file}#${n.id}.env${k ? '.' + k : ''}`, ids: [n.id], fix: { action: 'env values are references only: `cred://<name>`', nodeId: n.id } }));
    }
  }
  const edges = flow.edges ?? [];
  const out = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) {
      errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#edges`, ids: [e.from, e.to].filter((x) => !ids.has(x)), fix: { ref: [e.from, e.to].find((x) => !ids.has(x)), refKind: 'node', available: [...ids.keys()] } }));
      continue;
    }
    out.get(e.from).push(e.to);
  }
  for (const [id, targets] of out) {
    if (targets.length > MAX_FANOUT) errors.push(code('E_FANOUT_EXCEEDED', { path: `${file}#${id}`, ids: [id], fix: { nodeId: id, fanout: targets.length, max: MAX_FANOUT } }));
  }
  if (flow.entry && !ids.has(flow.entry)) errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#entry`, fix: { ref: flow.entry, refKind: 'node', available: [...ids.keys()] } }));
  const entry = flow.entry ?? nodes[0].id;
  // #43 ②: the start node — the flow's configuration, not a stage. Rules, in one
  // place: at most one `type: start`, always `id: start`, nothing executable on it,
  // no incoming edge, exactly one outgoing edge, the entry is it (or, without an
  // `entry:`, it is the only source). `params`/`triggers` live on it; a flow still
  // carrying them at the top level (with or without a start) is told so.
  const starts = nodes.filter((n) => n?.type === START_TYPE);
  const startNode = starts[0] ?? null;
  if (starts.length > 1) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${starts[1].id}`, ids: starts.map((n) => n.id), fix: { action: 'duplicate-start', field: 'start' } }));
  if (nodes.some((n) => n?.id === START_ID && n?.type !== START_TYPE)) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${START_ID}`, ids: [START_ID], fix: { action: 'the node id `start` is the start node; give another node another id', field: 'start' } }));
  if (startNode) {
    if (startNode.id !== START_ID) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}`, ids: [startNode.id], fix: { action: 'the start node has id `start`', field: 'start' } }));
    // `extra` is the canvas's own carrier for keys it did not model (#32); it is
    // presentation bookkeeping, not a field the node executes.
    const executable = Object.keys(startNode).filter((k) => !START_FIELDS.includes(k) && k !== 'goal' && k !== 'extra');
    if (executable.length) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}`, ids: [startNode.id], fix: { action: 'start-not-executable: the start node carries only params/triggers/concurrency', field: 'start', fields: executable } }));
    if ('goal' in startNode) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}.goal`, ids: [startNode.id], fix: { action: 'a goal belongs to the person opening the run (--goal), not to the flow', field: 'start.goal' } }));
    if (startNode.concurrency !== undefined && (!Number.isInteger(startNode.concurrency) || startNode.concurrency < 1 || startNode.concurrency > MAX_CONCURRENCY)) {
      errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}.concurrency`, ids: [startNode.id], fix: { action: `concurrency is an integer 1..${MAX_CONCURRENCY}`, field: 'start.concurrency', got: startNode.concurrency } }));
    }
    const ins = edges.filter((e) => e.to === startNode.id);
    const outs = out.get(startNode.id) ?? [];
    if (ins.length) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}`, ids: [startNode.id], fix: { action: 'start-in-degree: nothing leads into the start node', field: 'start' } }));
    if (outs.length !== 1) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}`, ids: [startNode.id], fix: { action: 'start-out-degree: the start node has exactly one outgoing edge', field: 'start', out: outs } }));
    if (flow.entry && flow.entry !== startNode.id) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#entry`, fix: { action: 'entry names the start node', field: 'start', expected: startNode.id, got: flow.entry } }));
    if (!flow.entry) {
      const sources = nodes.filter((n) => !edges.some((e) => e.to === n.id));
      if (startNode && (sources.length !== 1 || sources[0].id !== startNode.id)) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#${startNode.id}`, ids: sources.map((n) => n.id), fix: { action: 'the start node is the flow\'s only source', field: 'start' } }));
    }
    if (flow.params !== undefined) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#params`, fix: { action: 'params-moved: the flow\'s params are declared on the start node now', field: 'params' } }));
    if (flow.triggers !== undefined) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#triggers`, fix: { action: 'triggers-moved: the flow\'s triggers are declared on the start node now', field: 'triggers' } }));
  } else if (flow.params !== undefined || flow.triggers !== undefined || flow.entry === START_ID || strict) {
    // `strict` (the caller's `--strict-start` switch, threaded through validateFlow's
    // options) refuses EVERY flow without a start node; the transition period warns
    // about the ones that used to carry a flow-level config, and keeps running.
    errors.push(code('E_START_REQUIRED', { severity: strict ? 'block' : 'warn', locatable: false, path: file, fix: { action: 'add a start node: `- id: start, type: start` carrying params/triggers/concurrency', field: 'start' } }));
  }
  // A stale `{{params.x}}` override on a start node is not a stage: its inputs are
  // the configuration, so a `with:` there is already refused as executable above.

  const forwardClosure = (from, skip) => {
    const seen = new Set();
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop();
      for (const e of edges) {
        if (e === skip || e.from !== cur) continue;
        if (!seen.has(e.to)) {
          seen.add(e.to);
          stack.push(e.to);
        }
      }
    }
    return seen;
  };

  // reachability
  const seen = new Set([entry]);
  const stack = [entry];
  while (stack.length) {
    const cur = stack.pop();
    for (const t of out.get(cur) ?? []) if (!seen.has(t)) { seen.add(t); stack.push(t); }
  }
  // #39: a `finally: true` node runs on the way out even with no outgoing edge; it
  // is reachable if any edge targets it (an `on: always` edge always is) or if it
  // is the run's only kind of exit. A node nothing can reach is still reported.
  const finallyIds = new Set(nodes.filter((n) => n?.finally === true).map((n) => n.id));
  for (const n of nodes) {
    if (seen.has(n.id) || finallyIds.has(n.id)) continue;
    errors.push(code('E_UNREACHABLE', { path: `${file}#${n.id}`, ids: [n.id], fix: { nodeId: n.id } }));
  }
  // exit
  if (!nodes.some((n) => (out.get(n.id) ?? []).length === 0)) errors.push(code('E_MISSING_EXIT', { locatable: false, path: file, fix: { action: 'add-terminal-node' } }));

  // Seams: every required input must be fed by an upstream output or by `with`.
  // Block outputs are looked up in blocks/<id>/v<n>.yaml next to the flow.
  const projectRoot = projectDir
    ? path.resolve(projectDir)
    : (() => {
        let dir = path.dirname(path.resolve(file));
        for (;;) {
          if (fs.existsSync(path.join(dir, 'blocks'))) return dir;
          const up = path.dirname(dir);
          if (up === dir) return path.dirname(path.resolve(file));
          dir = up;
        }
      })();
  // #29: plain nodes (script/judge) declare their outputs on the node; an agent
  // node's outputs come from its block. One lookup for both.
  const PLAIN_BY_ID = new Map();
  for (const n of nodes) {
    if (n?.type === 'pipeline') {
      // #36: one output is fixed by the node's shape.
      PLAIN_BY_ID.set(n.id, { sub_pipeline: 'json' });
      continue;
    }
    if (!isPlainNode(n)) continue;
    const out = n.outputs && typeof n.outputs === 'object' && !Array.isArray(n.outputs) ? n.outputs : {};
    PLAIN_BY_ID.set(n.id, Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v && typeof v.type === 'string' ? v.type : 'json'])));
  }
  const outputsOf = (n) => (isPlainNode(n) ? blockOutputs(n.id) : blockOutputs(n?.uses));
  const blocksRoot = path.join(projectRoot, 'blocks');
  const blockCache = new Map();
  const blockOutputs = (uses) => {
    const key = String(uses ?? '');
    if (blockCache.has(key)) return blockCache.get(key);
    let out = null;
    const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(key);
    if (!m && PLAIN_BY_ID.has(key)) {
      const po = PLAIN_BY_ID.get(key);
      out = { required: [], inputTypes: {}, outputs: Object.keys(po), outputTypes: po, checks: [] };
    } else if (m) {
      const f = path.join(blocksRoot, m[1], `v${m[2]}.yaml`);
      try {
        const b = parseYaml(fs.readFileSync(f, 'utf8'), f);
        out = {
          required: Object.entries(b.inputs ?? {}).filter(([, v]) => !v || v.required !== false).map(([k]) => k),
          inputTypes: Object.fromEntries(Object.entries(b.inputs ?? {}).map(([k, v]) => [k, v?.type ?? null])),
          outputs: Object.keys(b.outputs ?? {}),
          outputTypes: Object.fromEntries(Object.entries(b.outputs ?? {}).map(([k, v]) => [k, v?.type ?? null])),
          checks: b.checks ?? [],
        };
      } catch {
        out = null;
      }
    }
    blockCache.set(key, out);
    return out;
  };
  const blockInfoFor = (n) => {
    const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(n?.uses ?? '');
    if (!m) return null;
    const f = path.join(blocksRoot, m[1], `v${m[2]}.yaml`);
    if (!fs.existsSync(f)) return null;
    try {
      return parseYaml(fs.readFileSync(f, 'utf8'), f);
    } catch {
      return null;
    }
  };
  const upstreamOutputs = (id) => {
    const seenNodes = new Set();
    const stack = (edges?.filter((e) => e.to === id).map((e) => e.from)) ?? [];
    const outs = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (seenNodes.has(cur)) continue;
      seenNodes.add(cur);
      const node = ids.get(cur);
      const info = node && outputsOf(node);
      for (const o of info?.outputs ?? []) outs.add(o);
      for (const e of edges ?? []) if (e.to === cur) stack.push(e.from);
    }
    return outs;
  };
  const seamErrors = new Map(); // target node id -> first seam error
  for (const e of edges) {
    if (!transports(e)) continue;
    if (e.from !== e.to && upstreamOf(e.from, edges).has(e.to)) continue; // retry back edge
    const target = blockOutputs(ids.get(e.to)?.uses);
    const source = blockOutputs(ids.get(e.from)?.uses);
    if (!target || !source) continue;
    const produced = new Set(source.outputs);
    const withObj = (() => {
      const w = ids.get(e.to)?.with;
      return w && typeof w === 'object' ? w : null;
    })();
    for (const req of target.required) {
      if (withObj && Object.hasOwn(withObj, req)) {
        // A reference (`{{node.output}}`) is compared by type with that output;
        // a literal value means the target fills this input itself (718294d7).
        const ref = String(withObj[req]).match(/^\{\{\s*([^}]+?)\s*\}\}$/);
        if (!ref) continue;
        // #48: a reference that names its node but not one of its declared outputs
        // (`{{analyze.items_that_do_not_exist}}`) is still a shape a node cannot
        // produce — on its block or on itself, whichever the node declares.
        const named = [...ids.keys()].includes(ref[1].split('.')[0]) && ref[1].split('.').length > 1;
        const declaredParams = flowConfigOf(flow).params;
        const got = resolveRef(ids, blockOutputs, ref[1], declaredParams) ?? (named ? null : withRefResolvable(e.to, ids, edges, outputsOf, ref[1]));
        if (!got) {
          // 员工一号 845e5c84: a {{...}} value that names no output is a seam error,
          // not a silently filled input.
          if (!seamErrors.has(e.to)) {
            const [refNode, ...rest] = ref[1].split('.');
            seamErrors.set(e.to, code('E_CONTRACT_MISMATCH', {
              path: `${file}#${e.id ?? e.from + '->' + e.to}`,
              ids: [e.from, e.to],
              fix: { from: { nodeId: refNode, output: rest.join('.') || null }, to: { nodeId: e.to, input: req }, expected: req, actual: '(unresolved)' },
            }));
          }
          continue;
        }
        const want = target.inputTypes?.[req] ?? null;
        // #63 (员工一号): a param and a block output say the same thing under different
        // names — a string is `text` at a block input — so they are compared as families,
        // not as strings ("string" vs "text" refused a correct flow).
        const family = (t) => ({ string: 'text', text: 'text', number: 'number', boolean: 'boolean', json: 'json', tree: 'tree', file: 'file' })[t] ?? t;
        if (!want || !got.type || family(want) === family(got.type)) continue;
        if (!seamErrors.has(e.to)) {
          seamErrors.set(e.to, code('E_CONTRACT_MISMATCH', {
            path: `${file}#${e.id ?? e.from + '->' + e.to}`,
            ids: [e.from, e.to],
            fix: { from: { nodeId: got.nodeId, output: got.out }, to: { nodeId: e.to, input: req }, expected: req, actual: got.out },
          }));
        }
        continue;
      }
      if (produced.has(req)) continue;
      const fromElsewhere = edges.some((x) => x !== e && x.to === e.to && outputsOf(ids.get(x.from))?.outputs.includes(req));
      if (fromElsewhere) continue;
      // #29: a plain node takes its inputs from `with:` or `$FORGE_SCRIPT_INPUTS`;
      // it declares none that it does not fill itself.
      if (isPlainNode(ids.get(e.to))) continue;
      if (!seamErrors.has(e.to)) {
        seamErrors.set(e.to, code('E_CONTRACT_MISMATCH', {
          path: `${file}#${e.id ?? e.from + '->' + e.to}`,
          ids: [e.from, e.to],
          fix: { from: { nodeId: e.from, output: [...produced][0] ?? null }, to: { nodeId: e.to, input: req }, expected: req, actual: '(none)' },
        }));
      }
    }
  }
  // `on` itself (cb43dbad 第 1 条 / aa5f8e59): parseable, a known status, a value
  // source; an optional `check` must name one of the target's checkers.
  // 员工一号 845e5c84: a bad `on` on a node that already has a seam error stays
  // silent (one location per defect, cb43dbad 第 2 条). Intentional.
  for (const e of edges) {
    if (!e.on) continue;
    const bad = onError(file, e) ?? checkRefError(file, e, outputsOf(ids.get(e.to)));
    if (bad && !seamErrors.has(e.to)) seamErrors.set(e.to, bad);
  }
  for (const n of nodes) {
    const info = blockOutputs(n.uses);
    if (!info) continue;
    const fed = upstreamOutputs(n.id);
    const withObj = n.with && typeof n.with === 'object' ? n.with : null;
    for (const input of info.required) {
      if (fed.has(input) || (withObj && Object.hasOwn(withObj, input))) continue;
      // cb43dbad 第 2 条: one location per defect -- an unbound input on a node
      // whose seam error is already reported is not listed again.
      if (seamErrors.has(n.id)) continue;
      const candidates = [...fed].map((o) => ({ from: 'node', nodeId: [...ids.keys()].find((k) => outputsOf(ids.get(k))?.outputs.includes(o)), output: o }));
      errors.push(code('E_UNBOUND_INPUT', {
        path: `${file}#${n.id}.inputs.${input}`,
        ids: [n.id],
        fix: { input, slotOf: n.uses, reason: fed.size ? 'not_passed_by_with' : 'no_upstream_output', candidates },
      }));
    }
  }
  for (const [target, err] of seamErrors) {
    void target;
    errors.push(err);
  }
  // Gates: a human gate must name who approves.
  for (const n of nodes) {
    if (n.gate === 'human' || (typeof n.gate === 'string' && n.gate.startsWith('human'))) {
      errors.push(code('E_GATE_NO_APPROVER', { path: `${file}#${n.id}.gate`, ids: [n.id], fix: { gate: n.gate } }));
    }
  }
  // Cycles, 员工一号 第 13 条 (aadab14f): per SCC, back edges in file order
  // (bounded first). A SCC with a back edge lacking a positive integer
  // max_iterations is one E_CYCLE; ids is a closed walk from that back edge's
  // start over the edges still in the SCC's list.
  const indexed = edges.map((e, index) => ({ index, from: e.from, to: e.to, raw: e }));
  // Node position in the file: "first in file order" must not depend on SCC walk order.
  const nodePos = new Map(nodes.map((n, i) => [n.id, i]));
  const fileOrder = (id) => nodePos.get(id) ?? Infinity;
  const sccs = stronglyConnected(nodes.map((n) => n.id), edges);
  for (const scc of sccs) {
    const members = new Set(scc);
    const selfLoop = indexed.some((e) => e.from === e.to && members.has(e.from));
    if (scc.length < 2 && !selfLoop) continue;
    const loopEdges = indexed.filter((e) => members.has(e.from) && members.has(e.to));
    const { back } = backEdgesOfScc(scc, loopEdges);
    const bad = back.find((b) => !(Number.isInteger(b.raw.max_iterations) && b.raw.max_iterations > 0));
    if (!bad) continue;
    // ids: start at the back edge's source, follow the back edge to its target,
    // then walk over the edges still in the SCC's list (`liveAfter`) back to the
    // source. Every step is an edge of the file.
    const loopEdgesAfter = edges.map((e, index) => ({ index, from: e.from, to: e.to, raw: e })).filter((x) => members.has(x.from) && members.has(x.to));
    const walk = [bad.from, bad.to];
    let cur = bad.to;
    for (let guard = 0; guard < loopEdges.length + 2 && cur !== bad.from; guard++) {
      const next = loopEdgesAfter.find((x) => x.from === cur && x !== bad && !walk.slice(1, -1).some((n, i) => n === cur && walk[i + 2] === x.to));
      if (!next) break;
      walk.push(next.to);
      cur = next.to;
    }
    const closed = walk.length >= 3 && walk[walk.length - 1] === bad.from;
    const ids = closed ? walk : [bad.from, bad.to, bad.from];
    errors.push(code('E_CYCLE', { path: `${file}#${ids[0]}`, ids, fix: { cycle: ids } }));
  }
  // E_ILLEGAL_JUMP stays doc-only in P0 (ab6557a6 第 8 条 (a)): a "back edge that
  // leaves its SCC" cannot be told apart from a legal entry edge, so it is not
  // emitted; docs/error-codes.md carries the rule for P0.5.

  // Flow-level params (#流水线:#28): declarations are typed, a default must match
  // its type, and a template may only name a declared param.
  // #43 ②: the declarations live on the start node (or still at the top level in
  // the transition period); `flowConfigOf` is the one reader.
  const declaredParams = flowConfigOf(flow).params;
  if (declaredParams !== undefined && declaredParams !== null) {
    if (typeof declaredParams !== 'object' || Array.isArray(declaredParams)) {
      errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#params`, fix: { field: 'params', action: 'params is a map: name -> {type, default?, required?}' } }));
    } else {
      for (const [name, spec] of Object.entries(declaredParams)) {
        // #43 ②: the declarations sit on the start node; the path names where they are.
        const where = `${file}#${flowConfigOf(flow).start ? `${flowConfigOf(flow).start.id}.` : ''}params.${name}`;
        if (!PARAM_NAME_RE.test(name)) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: where, fix: { field: 'params', action: 'a param name is 1-64 chars: a-z 0-9 _ - , starting with a letter', got: name } }));
        }
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: where, fix: { field: 'params', action: 'a param declares {type: string|number|boolean, default?, required?}', got: spec ?? null } }));
          continue;
        }
        const type = spec.type ?? 'string';
        if (!PARAM_TYPES.includes(type)) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.type`, fix: { field: 'params.type', use: PARAM_TYPES, got: type } }));
        }
        if (spec.required !== undefined && typeof spec.required !== 'boolean') {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.required`, fix: { field: 'params.required', action: 'required is true or false' } }));
        }
        if (!coerceDefault(spec).ok) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.default`, fix: { field: 'params.default', action: `the default does not match type ${type}`, got: spec.default } }));
        }
      }
    }
  }
  const declaredNames = declaredParams && typeof declaredParams === 'object' && !Array.isArray(declaredParams) ? Object.keys(declaredParams) : [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    // Node-level timeout (#28): a positive integer, overriding the run-level one.
    const t = n.runtime && n.runtime.timeout_s;
    if (t !== undefined && (!Number.isInteger(t) || t <= 0)) {
      errors.push(code('E_INVALID_ARGS', { locatable: false, path: `${file}#${n.id}.runtime.timeout_s`, ids: [n.id], fix: { action: 'node.runtime.timeout_s is a positive integer number of seconds', got: t } }));
    }
    // #117: idle_timeout_s — how long a node may show no activity before it is killed.
    const it = n.runtime && n.runtime.idle_timeout_s;
    if (it !== undefined && (!Number.isInteger(it) || it <= 0)) {
      errors.push(code('E_INVALID_ARGS', { locatable: false, path: `${file}#${n.id}.runtime.idle_timeout_s`, ids: [n.id], fix: { action: 'node.runtime.idle_timeout_s is a positive integer number of seconds', got: it } }));
    }
    // Templates: `{{params.x}}` in `with` must name a declared param (flow-level
    // templates are checked below through the same rule).
    for (const leaf of stringLeaves(n.with)) {
      for (const name of templateRefs(leaf.value)) {
        if (!declaredNames.includes(name)) {
          errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${n.id}.with.${leaf.path}`, ids: [n.id], fix: { ref: `params.${name}`, refKind: 'param', available: declaredNames } }));
        }
      }
    }
  }
  // Any other `{{params.x}}` in the flow document (outside `nodes[].with[].env`,
  // where only `cred://` is allowed) must name a declared param too.
  for (const leaf of stringLeaves({ ...flow, nodes: undefined })) {
    for (const name of templateRefs(leaf.value)) {
      if (!declaredNames.includes(name)) {
        errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${leaf.path}`, ids: [], fix: { ref: `params.${name}`, refKind: 'param', available: declaredNames } }));
      }
    }
  }
  // E_LIMIT_UNBOUNDED is produced by the runtime only (ca9e717d): the validator
  // output never carries it.

  // Subflow nesting: depth = longest chain of stages that call a subflow.
  const subflowDepth = (id, trail = new Set()) => {
    if (trail.has(id)) return 0;
    trail.add(id);
    const info = blockInfoFor(ids.get(id));
    const isSub = !!info?.subflow;
    const below = edges.filter((e) => e.to === id);
    if (!below.length) return isSub ? 1 : 0;
    if (!isSub) return Math.max(...below.map((e) => subflowDepth(e.from, new Set(trail))));
    return 1 + Math.max(...below.map((e) => subflowDepth(e.from, new Set(trail))));
  };
  const depth = Math.max(0, ...nodes.map((n) => subflowDepth(n.id)));
  if (depth > MAX_DEPTH) errors.push(code('E_DEPTH_EXCEEDED', { locatable: false, path: file, ids: [], fix: { depth, max: MAX_DEPTH } }));
  // Permissions: a block's required tools must be allowed by its AgentSpec.
  const agentsDir = path.join(projectRoot, 'agents');
  for (const n of nodes) {
    const bf = blockInfoFor(n);
    const am = /^([a-z][a-z0-9-]*)@([0-9]+)$/.exec(bf?.agent ?? '');
    if (!am) continue;
    const af = path.join(agentsDir, `${am[1]}.yaml`);
    if (!fs.existsSync(af)) continue;
    let agent;
    try {
      agent = parseYaml(fs.readFileSync(af, 'utf8'), af);
    } catch {
      continue;
    }
    // Executor names (#26): the node's own name, else the AgentSpec's, must be one
    // the platform can start; `run` refuses this before any event too.
    const badExec = (v) => typeof v !== 'string' || !EXECUTOR_NAMES.includes(v);
    const ne = n.runtime && (n.runtime.executor ?? n.runtime.runner);
    if (ne !== undefined && badExec(ne)) {
      errors.push(code('E_UNKNOWN_EXECUTOR', { path: `${file}#${n.id}`, ids: [n.id], fix: { executor: ne ?? null, from: 'node.runtime', use: EXECUTOR_NAMES } }));
    } else if (ne === undefined) {
      const re = agent?.runtime?.executor ?? agent?.runtime?.runner;
      if (re !== undefined && badExec(re)) {
        errors.push(code('E_UNKNOWN_EXECUTOR', { path: `agents/${am[1]}.yaml`, ids: [n.id], fix: { executor: re, from: 'agent.runtime', agentSpec: `${am[1]}@${am[2]}`, use: EXECUTOR_NAMES } }));
      }
    }
    // Responsibilities (#25): the spec's `responsibility` must name an existing
    // roles/<id>.yaml; then the role's may/may_not merge with the agent's own.
    const ptr = responsibilityOf(agent);
    let role = null;
    if (ptr.status === 'invalid') {
      errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${n.id}`, ids: [n.id], fix: { ref: ptr.id, refKind: 'role', reason: ptr.reason, agentSpec: bf.agent } }));
    } else if (ptr.status === 'ok') {
      const loaded = loadRole(projectRoot, ptr.id);
      if (loaded.missing) {
        errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${n.id}`, ids: [n.id], fix: { ref: ptr.id, refKind: 'role', agentSpec: bf.agent, available: listRoleIds(projectRoot) } }));
      } else if (loaded.invalid) {
        errors.push(code('E_SCHEMA_INVALID', { path: `roles/${ptr.id}.yaml`, ids: [n.id], fix: { action: 'fix the role file', detail: loaded.reason } }));
      } else {
        role = loaded.role;
      }
    }
    const merged = mergePermissions(agent, role);
    const allowed = merged.may;
    const denied = merged.may_not;
    // Which side put a tool out of reach: the role's hard may_not (reported as a
    // role limit, #25), the agent's own lists, the role not listing it at all, or
    // simply "not allowed".
    const gapReason = (tool) => {
      if (role && (role.may_not ?? []).includes(tool)) return { by: 'role', role: role.id, suggestAddTo: 'role may_not is a hard limit: even may:[…] on the spec cannot reopen it' };
      if (denied.has(tool)) return { suggestAddTo: 'may_not 冲突' };
      if (role && !(role.may ?? []).includes(tool)) return { by: 'role', role: role.id, suggestAddTo: 'the role does not list it; an agent cannot add what the role does not allow' };
      return { suggestAddTo: 'tools.allow' };
    };
    // `tools.allow` allows a required tool regardless of the lists (the existing
    // rule); the role layer only narrows: a role's may_not removes it, and a tool
    // that has to come from the role must be listed by the role's may.
    const gapFor = (tool) => {
      if (denied.has(tool)) return gapReason(tool);
      if (role && !(role.may ?? []).includes(tool)) return gapReason(tool);
      return null;
    };
    for (const tool of bf.requires?.tools ?? []) {
      const gap = gapFor(tool);
      if (gap) errors.push(code('E_PERMISSION_GAP', { path: `${file}#${n.id}`, ids: [n.id], fix: { tool, requiredBy: bf.id, agentSpec: bf.agent, ...gap } }));
    }
    const need = String(bf.requires?.network === true ? 'network' : '');
    if (need) {
      const gap = gapFor(need);
      if (gap) errors.push(code('E_PERMISSION_GAP', { path: `${file}#${n.id}`, ids: [n.id], fix: { tool: need, requiredBy: bf.id, agentSpec: bf.agent, ...gap } }));
    }
  }
  // Checkers: every check must name a checker that exists under checks/.
  const checksDir = path.join(projectRoot, 'checks');
  const knownChecks = fs.existsSync(checksDir) ? fs.readdirSync(checksDir).map((f) => f.replace(/\.[^.]+$/, '')) : [];
  for (const n of nodes) {
    const bf = blockInfoFor(n);
    for (const c of bf?.checks ?? []) {
      const known = knownChecks.includes(c.name) || knownChecks.includes(path.basename(String(c.run).split(/\s+/).pop()).replace(/\.[^.]+$/, ''));
      if (knownChecks.length && !known) {
        errors.push(code('E_CHECKER_NOT_FOUND', { path: `${file}#${n.id}.checks.${c.name}`, ids: [n.id], fix: { check: c.name, searched: knownChecks } }));
      }
    }
  }
  // #39: flow-level `triggers` — the server may start this flow on its own. The
  // cron is read by src/triggers.js (5 fields, no names, no macros); params must be
  // declared by the flow, typed, and free of templates and cred:// references.
  const flowTriggers = flowConfigOf(flow).triggers;
  if (flowTriggers !== undefined) {
    if (!Array.isArray(flowTriggers)) {
      errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${file}#triggers`, fix: { field: 'triggers', action: 'triggers is a list of {type, cron?, params?}' } }));
    } else {
      flowTriggers.forEach((t, i) => {
        const where = `${file}#triggers.${i}`;
        if (!t || typeof t !== 'object' || Array.isArray(t)) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: where, fix: { field: 'triggers', action: 'each trigger is {type, cron?, params?}' } }));
          return;
        }
        for (const k of Object.keys(t)) if (!['type', 'cron', 'params'].includes(k)) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.${k}`, fix: { field: `triggers.${k}`, action: 'a trigger has type, and (for schedule) cron and params' } }));
        if (!TRIGGER_TYPES.includes(t.type)) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.type`, fix: { field: 'type', use: TRIGGER_TYPES, got: t.type ?? null } }));
        } else if (t.type === 'schedule') {
          const c = parseCron(t.cron);
          if (!c.ok) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.cron`, fix: { field: 'cron', action: c.reason, got: t.cron ?? null } }));
        } else if (t.cron !== undefined) {
          errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.cron`, fix: { field: 'cron', action: `only a schedule trigger has cron (type is ${t.type})` } }));
        }
        if (t.params !== undefined) {
          const decl = declaredParams && typeof declaredParams === 'object' && !Array.isArray(declaredParams) ? declaredParams : {};
          if (!t.params || typeof t.params !== 'object' || Array.isArray(t.params)) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.params`, fix: { field: 'params', action: 'trigger params is a map name -> value' } }));
          else for (const [k, v] of Object.entries(t.params)) {
            if (!Object.hasOwn(decl, k)) errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${where}.params.${k}`, ids: [], fix: { ref: k, refKind: 'param', available: Object.keys(decl) } }));
            if (typeof v === 'string' && (v.includes('{{') || v.includes('cred://'))) errors.push(code('E_SCHEMA_INVALID', { locatable: false, path: `${where}.params.${k}`, fix: { field: `triggers.params.${k}`, action: 'a trigger param is a literal value (no template, no credential reference)' } }));
          }
        }
      });
    }
  }
  // #30: every connector file this project ships must declare itself correctly.
  for (const name of connectorNames(projectRoot)) {
    const cf = connectorFile(projectRoot, name);
    let decl = null;
    try { decl = parseYaml(fs.readFileSync(cf, 'utf8'), cf); } catch { errors.push(code('E_SCHEMA_INVALID', { path: `connectors/${name}.yaml`, ids: [], fix: { action: 'a connector file is valid YAML', connector: name } })); continue; }
    for (const p of checkConnector(decl)) errors.push(code('E_SCHEMA_INVALID', { path: `connectors/${name}.yaml#${p.field}`, ids: [], fix: { ...p, connector: name } }));
  }
  // #39: `retry` is a node field like any other — the same rules on every kind.
  for (const n of nodes) {
    if (n?.retry !== undefined) for (const p of checkNodeRetry(n)) errors.push(code('E_SCHEMA_INVALID', { path: `${file}#${n.id}.${p.field}`, ids: [n.id], fix: p }));
    // #96 B: `fanout` is a node field like any other — on every kind but the start node
    if (n?.fanout !== undefined && n?.type !== START_TYPE) for (const p of checkFanoutNode(n)) errors.push(code('E_SCHEMA_INVALID', { path: `${file}#${n.id}.${p.field}`, ids: [n.id], fix: p }));
  }
  // #29: a plain node's own fields (script: run/inputs/outputs; judge: test), and
  // an agent node must still name a block that exists.
  for (const n of nodes) {
    if (n?.type === 'pipeline') {
      // #36: a sub-pipeline node names a child flow; the file itself is judged
      // below (the child flow is validated when the run reaches the node).
      for (const p of checkPipelineNode(n)) errors.push(code('E_SCHEMA_INVALID', { path: `${file}#${n.id}.${p.field}`, ids: [n.id], fix: p }));
      if (n.tasks === undefined && typeof n.pipeline === 'string' && !fs.existsSync(path.join(projectRoot, n.pipeline))) {
        errors.push(code('E_SUBPIPELINE_NOT_FOUND', { locatable: false, path: `${file}#${n.id}.pipeline`, ids: [n.id], fix: { action: 'the child flow must exist inside this project', pipeline: n.pipeline } }));
      }
      // #124: every flow in a parallel list must exist too
      if (Array.isArray(n.parallel)) for (const pf of n.parallel) {
        if (typeof pf === 'string' && !fs.existsSync(path.join(projectRoot, pf))) errors.push(code('E_SUBPIPELINE_NOT_FOUND', { locatable: false, path: `${file}#${n.id}.parallel`, ids: [n.id], fix: { action: 'the child flow must exist inside this project', pipeline: pf } }));
      }
      continue;
    }
    if (n?.type === 'call') {
      // #30: a call node names one of the project's connectors; the connector file
      // itself is checked once below, before the run could ever reach it.
      for (const p of checkCallNode(n)) errors.push(code('E_SCHEMA_INVALID', { path: `${file}#${n.id}.${p.field}`, ids: [n.id], fix: p }));
      if (typeof n.connector === 'string' && !connectorNames(projectRoot).includes(n.connector)) {
        errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${n.id}.connector`, ids: [n.id], fix: { ref: n.connector, refKind: 'connector', available: connectorNames(projectRoot) } }));
      }
      continue;
    }
    if (n?.type === START_TYPE) continue; // #43 ②: configuration, checked above
    if (isPlainNode(n) || n.type !== undefined) {
      for (const p of checkPlainNode(n)) errors.push(code('E_SCHEMA_INVALID', { path: `${file}#${n.id}.${p.field}`, ids: [n.id], fix: p }));
      continue;
    }
    // #63 (员工一号): the validator knows which blocks exist, so the refusal names them —
    // a model or a person can copy a real ref instead of guessing another one.
    const availableBlocks = () => {
      const out = [];
      if (!fs.existsSync(blocksRoot)) return out;
      for (const id of fs.readdirSync(blocksRoot).sort()) {
        const dir = path.join(blocksRoot, id);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const f of fs.readdirSync(dir).filter((x) => /^v\d+\.yaml$/.test(x)).sort()) out.push(`block:${id}@${f.slice(1, -5)}`);
      }
      return out;
    };
    const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(n.uses ?? '');
    if (!m) {
      errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${n.id}.uses`, ids: [n.id], fix: { ref: n.uses ?? null, refKind: 'block', available: availableBlocks() } }));
      continue;
    }
    const bf = path.join(blocksRoot, m[1], `v${m[2]}.yaml`);
    if (!fs.existsSync(bf)) {
      errors.push(code('E_UNKNOWN_REF', { locatable: false, path: `${file}#${n.id}.uses`, ids: [n.id], fix: { ref: n.uses, refKind: 'block', available: availableBlocks() } }));
    }
  }
  const unique = dedupe(errors);
  if (unique.length <= 1) return unique;
  // One fixture, one root cause: keep the most specific error only.
  const rank = (c) =>
    c === 'E_EVENT_CORRUPT' || c === 'E_CHAIN_HASH_MISMATCH'
      ? 5
      : c === 'E_UNBOUND_INPUT' || c === 'E_CONTRACT_MISMATCH'
        ? 4
      : c === 'E_CHECKER_NOT_FOUND' || c === 'E_PERMISSION_GAP'
        ? 3
        : c === 'E_FANOUT_EXCEEDED' || c === 'E_NODE_COUNT_EXCEEDED' || c === 'E_DEPTH_EXCEEDED'
          ? 2
          : c === 'E_CYCLE' || c === 'E_ILLEGAL_JUMP'
            ? 1
            : 0;
  const structural = new Set(['E_UNBOUND_INPUT', 'E_CONTRACT_MISMATCH', 'E_CHECKER_NOT_FOUND', 'E_PERMISSION_GAP']);
  if (unique.some((e) => e.code === 'E_SCHEMA_INVALID' || e.code.startsWith('E_P0_'))) return unique;
  if (unique.some((e) => structural.has(e.code))) {
    // A4.4/A12.4: an illegal jump outranks a cycle (the cycle is its symptom).
    const jumps = unique.filter((e) => e.code === 'E_ILLEGAL_JUMP');
    if (jumps.length) return [jumps[0]];
    const structuralOnly = unique.filter((e) => structural.has(e.code));
    return [structuralOnly.reduce((a, b) => (rank(b.code) > rank(a.code) ? b : a))];
  }
  // Most specific only: a jump outranks the cycle it closes.
  const jump = unique.find((e) => e.code === 'E_ILLEGAL_JUMP');
  if (jump) return [jump];
  return unique;
}

function dedupe(errors) {
  const seen = new Set();
  return errors.filter((e) => {
    const k = e.code + '|' + e.path;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// P0 baseline check, separate from structure checks: using a P0.5 field is one
// answer with exactly one error, not something mixed into cycle/unbound errors.
export function validateP0(flow, { file = '<flow>' } = {}) {
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) return [];
  const errors = [];
  const scan = (obj, where, ids = []) => {
    if (!obj || typeof obj !== 'object') return;
    for (const field of P0_UNSUPPORTED_FIELDS) {
      if (field in obj) {
        errors.push(code('E_P0_UNSUPPORTED', { path: where ? `${file}#${where}.${field}` : `${file}#${field}`, ids, fix: { field, reason: 'field is P0.5' } }));
      }
    }
    if (obj.limits && typeof obj.limits === 'object') {
      for (const field of ['max_iterations', 'on_exhausted']) {
        if (field in obj.limits) {
          errors.push(code('E_P0_UNSUPPORTED', { path: `${file}#${where ? where + '.' : ''}limits.${field}`, ids, fix: { field, reason: 'field is P0.5' } }));
        }
      }
    }
  };
  scan(flow, '');
  for (const n of flow.nodes ?? []) scan(n, String(n?.id ?? ''), n?.id ? [n.id] : []);
  for (const e of flow.edges ?? []) scan(e, e?.id ? String(e.id) : '', e?.from && e?.to ? [e.from, e.to] : []);
  return errors;
}

export function findProjectRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.forge'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start);
    dir = up;
  }
}
