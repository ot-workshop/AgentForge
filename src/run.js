// Flow runner: a walk over the flow's edges (design → build → verify for the
// default chain). `on` edges branch, a bounded back edge writes `flow.goto`
// and re-enters its target with the loop's iteration. The fake runner stands
// in for a real agent until M2. Every state change is written by the
// orchestrator only.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as spawnRuntime } from 'node:child_process';
import { EventWriter, readEvents } from './eventlog.js';
import { acquireRunLock } from './lock.js';
import { awaitGroupGone, procLeftEvent } from './procgroup.js';
import { sha256Hex } from './chain.js';
import { structuredError } from './errors.js';
import { canonicalJson } from './canonical.js';
import { parseYaml } from './yamlish.js';
import { backEdgesOfScc, validateFlow, validateP0, EXECUTOR_NAMES, applyStrictStart, strictStartFrom } from './validate.js';
import { project } from './project.js';
import { stronglyConnectedIds } from './graph.js';
import { toolList, submitForEvent } from './tools.js';
import { flowEnvRefs, resolveNodeEnv, redactValues } from './credentials.js';
import { resolveParams, expandParams } from './params.js';
import { buildRuntimePrompt, dialectOf } from './runtime/prefix.js';
import { programName, claudeModelName, DEFAULT_IDLE_TIMEOUT_S } from './runtime/design.js';
import { writeMemories, recall, readableBy, groupOf, loadNotes, markSuperseded } from './memory.js';
import { memoryHit, hitSubmit, PLAN_OUTPUT, targetHosts } from './memory-hit.js';
import { isStartNode, startNodeOf, flowConfigOf, startSummary } from './flow-start.js';
import { acquireFlowLock } from './flow-locks.js';
import { structuredOutputContract } from './runtime/design.js';
import { validRunId, RUN_ID_RE, RUN_ID_HINT } from './run-id.js';
import { validate as validateSchema, missingRequired, problemsText as schemaProblemsText } from './runtime/schema.js';
import { reuseEnabled, fingerprint, chooseReuse, candidateOf, reusedPayload, reuseSummary } from './reuse.js';
import { isPlainNode, parseScriptCommand, fillCommand, evalJudge, scriptEnv, readScriptOutputs, scriptSubmit } from './plain.js';
import { connectionOf, runCallNode } from './connectors.js';
import { collectArchive } from './archive.js';
import { providerLaunch, readProvider, providerNodeIds, PROVIDER_EXECUTORS } from './runtime/providers.mjs';
import { fanoutOf, itemsOf, instanceStage, instanceWith, parseParamArray, resumePlan, aggregate, pool, checkFanoutNode } from './fanout.js';
import { checkTasksNode, tasksMaxOf, planTasks, flowOfTask, taskParams } from './task-dag.js';

const DEFAULT_STAGES = ['design', 'build', 'verify'];
const DEFAULT_STAGE_TIMEOUT_S = 120;
// Checker definitions live in the run dir and are read-only to the runner (A4.4).
// A fixed content makes "was it changed" a byte comparison that never depends on
// however the run dir was initialised before the stage.
const CHECKER_CONTENT = '{"checks":[],"sealed":true}\n';

// `run.start.payload.flow` and `manifest.flow.path` both hold this one value:
// the flow path relative to `rootDir` with `/` separators, so the same flow on
// another machine (or in a frozen sample) writes the same bytes. A flow outside
// `rootDir` has no such value: it is refused before the run dir is created.
export function recordFlowPath(flowPath, rootDir) {
  const abs = path.resolve(flowPath);
  const rel = path.relative(path.resolve(rootDir), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

// #28: the timeout a node runs with — its own `runtime.timeout_s`, else the
// run-level `--stage-timeout`, else the executor's default; the same number goes
// into `stage.start.payload.timeout_s`.
function effectiveTimeoutS(node, stageTimeoutS) {
  const own = node?.runtime?.timeout_s;
  if (Number.isInteger(own) && own > 0) return own;
  if (Number.isInteger(stageTimeoutS) && stageTimeoutS > 0) return stageTimeoutS;
  return null;
}

// `{{a.b}}` values in a plain node's `with:`: the reference's node must have
// produced that output earlier in this run (an unproduced one is E_UNBOUND_INPUT).
// Anything else is left as written; only a whole-string reference is substituted.
// #37: the same reference in an AGENT node's `with:` (an agent may take an earlier
// node's output by value, like a script does). Returns `{ value }`, or the
// E_UNBOUND_INPUT error without throwing, so the caller decides.
function bindOutputRef(value, { produced, stage }) {
  if (typeof value !== 'string') return { value };
  // Only a `<node>.<output>` reference; `{{input.request}}` is the task's own
  // request and is filled by the adapter, and any other text is left for the
  // runtime's prompt (it splices values in itself).
  const whole = /^\{\{\s*([A-Za-z0-9_-]+)\.([a-z][a-z0-9_-]*)\s*\}\}$/.exec(value);
  if (!whole || whole[1] === 'input') return { value };
  const m = whole;
  const [, node, out] = m;
  const key = [...produced.keys()].filter((k) => k.startsWith(`${node}@`)).sort((a, b) => Number(b.split('@')[1]) - Number(a.split('@')[1]))[0];
  if (!key || !produced.get(key).has(out)) {
    return { error: structuredError({ code: 'E_UNBOUND_INPUT', severity: 'block', locatable: false, path: `${stage}#with`, ids: [stage], fix: { input: out, from: node, reason: 'that node has not produced this output earlier in this run' } }) };
  }
  return { value: produced.get(key).get(out) };
}

function resolveValueTemplate(value, { produced, stage }) {
  if (typeof value !== 'string') return value;
  const m = /^\{\{\s*([A-Za-z0-9_-]+)\.([a-z][a-z0-9_-]*)\s*\}\}$/.exec(value);
  if (!m) return value;
  const [, node, out] = m;
  // #96 B: a `{{params.k}}` that survived `expandParams` (given as an array value)
  // is not a node reference — return it as it is
  if (node === 'params') return value;
  const key = [...produced.keys()].filter((k) => k.startsWith(`${node}@`)).sort((a, b) => Number(b.split('@')[1]) - Number(a.split('@')[1]))[0];
  if (!key || !produced.get(key).has(out)) {
    const err = structuredError({ code: 'E_UNBOUND_INPUT', severity: 'block', locatable: false, path: `${stage}#with`, ids: [stage], fix: { input: out, from: node, reason: 'that node has not produced this output earlier in this run' } });
    throw { plainInputError: err };
  }
  return produced.get(key).get(out);
}

// #37: the `with:` one agent node gets — a whole `{{node.output}}` is bound to the
// value (a value of any type), a reference inside a longer string is spliced in as
// text, `{{params.k}}` is expanded first, and `{{input.request}}` is left for the
// adapter. `{ error }` when a reference names an output nobody produced.
export function bindAgentWith(doc, stage, produced = new Map(), params = {}) {
  const nodeDef = (doc?.nodes ?? []).find((n) => n.id === stage) ?? {};
  const latest = (node) => produced.get([...produced.keys()].filter((x) => x.startsWith(`${node}@`)).sort((a, b) => Number(b.split('@')[1]) - Number(a.split('@')[1]))[0]);
  const out = {};
  for (const [k, raw] of Object.entries(nodeDef.with && typeof nodeDef.with === 'object' ? nodeDef.with : {})) {
    if (typeof raw !== 'string') { out[k] = raw; continue; }
    const v = expandParams(raw, params);
    const whole = /^\{\{\s*([A-Za-z0-9_-]+)\.([a-z][a-z0-9_-]*)\s*\}\}$/.exec(v);
    if (whole && whole[1] !== 'input') {
      const ref = latest(whole[1]);
      if (!ref || !ref.has(whole[2])) return { error: structuredError({ code: 'E_UNBOUND_INPUT', severity: 'block', locatable: false, path: `${stage}#with`, ids: [stage], fix: { input: whole[2], from: whole[1], reason: 'that node has not produced this output earlier in this run' } }) };
      out[k] = ref.get(whole[2]);
      continue;
    }
    out[k] = v.replace(/\{\{\s*([A-Za-z0-9_-]+)\.([a-z][a-z0-9_-]*)\s*\}\}/g, (m0, node, name) => {
      if (node === 'input') return m0;
      const ref = latest(node);
      if (!ref || !ref.has(name)) return m0;
      const val = ref.get(name);
      return typeof val === 'string' ? val : JSON.stringify(val);
    });
  }
  return { with: out };
}


// #96 B: the fan-out branch of a node. One **job** = the node and its instances: the
// node runs once per element of `fanout.over` (a JSON array), at most `fanout.max` at
// once, each instance in its own node dir `<stage>~<i>@1` and its own record; the
// main node is one stage.end whose `outputs.items` is `[instance outputs…]` in input
// order. Any instance failing fails the node, successes are kept, and a `cache: reuse`
// node on a later run fills only what failed. Nothing here starts a real runtime when
// `forceFake` is set (the canvas demo path) — the fake runner is a child process and
// the pool runs them concurrently.
async function runFanout({ stage, nodeDef, plain, isCall, fan, items, withValues, ctx, runParams, runDir, rootDir, flowPath, flowRecord, fake, doc, runtime, runtimeBin, runtimePinned, runtimePinnedWasFlag, agentBin, quota, runtimeCalls, stageTimeoutS, writer, creds, id, prevArtifacts, recalled, nodeWith, forceFake, prior, providerKeys, ctxValues }) {
  const started = Date.now();
  const plan = resumePlan(items, prior);
  const results = new Array(items.length);
  for (const [i, outputs] of plan.cached) results[i] = { index: i, item: items[i], status: 'ok', outputs, cached: true };
  const timeoutS = effectiveTimeoutS(nodeDef, stageTimeoutS) ?? DEFAULT_STAGE_TIMEOUT_S;
  const worker = async ({ index, item }) => {
    const inst = instanceStage(stage, index + 1);
    const itemWith = instanceWith(withValues, item, fan.as);
    const instNodeWith = instanceWith(nodeWith, item, fan.as);
    // credentials are the node's own (per node, not per item): already resolved
    const instCtx = { ...ctx, stage: inst, with: itemWith };
    const contextSha = writeContext(runDir, inst, 1, instCtx);
    writeWarnIfHalf(writer, runDir, id, inst);
    const instStart = (payload = {}) => writer.append({ run_id: id, stage: inst, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.start', payload: { inputs: [], contextSha256: contextSha, timeout_s: timeoutS, ...payload } });
    const instEnd = (payload) => writer.append({ run_id: id, stage: inst, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload });
    instStart({ fanout: { of: stage, index: index + 1, total: items.length, item } });
    if (plain || isCall) {
      let pres;
      if (plain) {
        const cmdDef = typeof nodeDef.run === 'string' ? { ...nodeDef, run: expandParams(nodeDef.run, runParams) } : nodeDef;
        pres = await runPlainNode({ node: cmdDef, kind: nodeDef.type, rootDir, runDir, stage: inst, iteration: 1, withValues: itemWith, values: ctxValues, stageTimeoutS: timeoutS, credentialEnv: creds.env });
        instEnd({ status: pres.status, submit: pres.submit, tools: [], ...(pres.error ? { error: pres.error } : {}), ...(pres.aborted ? { stoppedBy: { name: String(pres.aborted.name), at: pres.aborted.at ?? null }, reason: pres.aborted.reason ?? '' } : {}) });
        if (pres.aborted) return { index, item, status: 'failed', outputs: null, error: pres.error, aborted: true };
        return { index, item, status: pres.status, outputs: pres.submit?.outputs ?? null, error: pres.error ?? null };
      }
      const cres = await runCallNode({ node: nodeDef, rootDir, runDir, stage: inst, iteration: 1, inputs: { ...itemWith }, credentialEnv: creds.env, values: ctxValues, callValues: new Map(), stageTimeoutS: timeoutS, connection: connectionOf({ rootDir, flowEnv: process.env }) });
      instEnd({ status: cres.status, submit: cres.submit, tools: [], ...(cres.error ? { error: cres.error } : {}) });
      return { index, item, status: cres.status, outputs: cres.submit?.outputs ?? null, error: cres.error ?? null };
    }
    // agent node (or block-backed node): the shared agent turn, one per instance,
    // the runtime quota shared across the job (runtimeCalls is the run's counter)
    let agentTurn;
    try {
      agentTurn = await runAgentTurn({ rootDir, flowPath, flowRecord, fake, doc, runtime, runtimeBin, runtimePinned, runtimePinnedWasFlag, agentBin, quota, runtimeCalls, runParams, runId: id, runDir, stage: inst, iteration: 1, writer, creds, nodeDef, stageTimeoutS, prevArtifacts, recalled, nodeWith: instNodeWith, forceFake });
    } catch (e) {
      if (e && e.code === 'E_RUNTIME_NO_ARTIFACT' && !e.interrupted) agentTurn = { res: { status: 'failed', submit: null, submitError: e, procLeft: null, aborted: null }, checksWritten: false, credentialValues: Object.values(creds.env), procLeft: null, aborted: null };
      else throw e;
    }
    const res = agentTurn.res;
    if (agentTurn.aborted) {
      const stoppedBy = { name: String(agentTurn.aborted.name), at: agentTurn.aborted.at ?? null };
      const error = structuredError({ code: 'E_STAGE_ABORTED', severity: 'block', locatable: false, path: `runs/${id}/events.jsonl#${inst}`, ids: [`stage:${inst}`], fix: { action: 'rerun-from-here', run_id: id, stage: inst } });
      if (agentTurn.procLeft) writer.append(agentTurn.procLeft);
      instEnd({ status: 'failed', submit: null, tools: [], error, stoppedBy, reason: agentTurn.aborted.reason ?? '' });
      return { index, item, status: 'failed', outputs: null, error: agentTurn.aborted, aborted: true };
    }
    if (res.crash) {
      const reason = res.stderr.trim().split('\n')[0] || 'runner crashed';
      // a crash has no stage.end (A5.8); the instance's outcome is failed for the job
      return { index, item, status: 'failed', outputs: null, error: structuredError({ code: 'E_STAGE_CRASHED', severity: 'block', locatable: false, path: `runs/${id}/events.jsonl#${inst}`, ids: [`stage:${inst}`], fix: { action: 'the runner crashed', reason } }) };
    }
    const scrubSubmit = (x) => redactValues(x, agentTurn.credentialValues);
    const judged = judgeSubmit({ res, checksWritten: agentTurn.checksWritten, id, stage: inst, flowRecord });
    let submit = res.submit && typeof res.submit === 'object' ? scrubSubmit(res.submit) : res.submit;
    submit = redactValues(submit, providerKeys);
    const subErr = res.submitError ? redactValues(res.submitError, providerKeys) : null;
    instEnd({ status: judged.status, submit: submitForEvent(submit), tools: toolList(submit), ...(judged.error ? { error: subErr ?? judged.error } : subErr ? { error: subErr } : {}), ...(agentTurn.memoryHit ? { memory: { hit: { id: agentTurn.memoryHit.id, from_run: agentTurn.memoryHit.from_run, from_stage: agentTurn.memoryHit.from_stage } } } : {}) });
    if (agentTurn.procLeft) writer.append(agentTurn.procLeft);
    return { index, item, status: judged.status, outputs: submit?.outputs ?? null, error: judged.error ? (subErr ?? judged.error) : subErr };
  };
  // only the items `resumePlan` left to run (a `cache: reuse` node after a failed
  // job keeps the instances that succeeded); the pool returns them in run order
  const todo = plan.todo;
  const done = await pool(todo.length, fan.max, async (k) => worker(todo[k]));
  for (let k = 0; k < todo.length; k++) results[todo[k].index] = done[k];
  const agg = aggregate({ stage, results, total: items.length, max: fan.max, durationMs: Date.now() - started });
  return { ...agg, aborted: results.some((r) => r && r.aborted) };
}

export async function runLinear({ rootDir, flowPath: flowInput, fake, runId, allowDrift, runtime = null, runtimeBin = undefined, runtimePinned = undefined, runtimePinnedWasFlag = false, agentBins = {}, params = {}, maxRuntimeCalls, stageTimeoutS, resume = null, acceptFlowChange = false, openedBy = null, parent = null, trigger = null, strictStart = undefined, forceFake = false }) {
  // #85: a run id names one directory under `.forge/runs` — checked here, before the
  // run dir, the lock or any event, so an id the records page could not open (a
  // Chinese one made `animal-html2-猫` and every product 400'd later) never runs.
  if (runId !== undefined && runId !== null && !validRunId(runId)) {
    return {
      exitCode: 1,
      runId: null,
      beforeWrite: true,
      error: structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--run', ids: [], fix: { action: RUN_ID_HINT, got: String(runId), pattern: String(RUN_ID_RE) } }),
    };
  }
  const flowPath = flowInput == null ? null : path.resolve(flowInput);
  const flowRecord = flowPath == null ? null : recordFlowPath(flowPath, rootDir);
  // M2-B: a real runtime never runs the default stages. Refused here, before the
  // root check, the drift check, the lock or any event: nothing is created.
  if (runtime && flowPath == null) {
    return {
      exitCode: 1,
      runId: runId ?? null,
      beforeWrite: true,
      error: structuredError({ code: 'E_FILE_NOT_FOUND', severity: 'block', locatable: false, path: '--flow', ids: [], fix: { action: 'pass --flow <existing flow file>; the real runtime never runs the default stages' } }),
    };
  }
  if (flowPath && flowRecord === null) {
    throw {
      errors: [
        structuredError({
          code: 'E_INVALID_ARGS',
          severity: 'block',
          locatable: false,
          path: `--flow ${flowInput}`,
          ids: [],
          fix: { action: 'pass a flow inside the project root', rootDir: path.resolve(rootDir), got: flowInput },
        }),
      ],
      exitCode: 1,
    };
  }
  const { stages, blocks, doc } = loadFlow(flowPath);
  // Flow-level params (#28): resolved before the run dir, the lock or any event, so
  // a bad name / missing required / wrong type / a credential reference in a param
  // leaves nothing behind. `run.start.payload.params` carries only declared names.
  // #43 ②: the flow's configuration lives on its start node; a flow from before
  // that still keeps `params` (and `triggers`) at the top level.
  const flowCfg = flowConfigOf(doc);
  const paramRes = resolveParams(flowCfg.params, params);
  if (paramRes.error) return { exitCode: 1, runId: runId ?? null, beforeWrite: true, error: paramRes.error };
  const runParams = paramRes.params;
  // #70: a provider key stored on this machine for one of the flow's nodes is never
  // printed or recorded. The values travel to the run's own scrub list, and a step
  // that would run under one never asks for a cached answer it did not pay for.
  const providerKeys = providerNodeIds(rootDir)
    .map((n) => readProvider(rootDir, n)?.key)
    .filter((k) => typeof k === 'string' && k.length > 0);
  const providerNodes = new Set(providerNodeIds(rootDir));
  // The key this step's own provider would hand its executor (null when none would).
  const providerKeyOf = (stage) => {
    try {
      const e = resolveExecutor(doc, rootDir, stage);
      if (!PROVIDER_EXECUTORS.includes(e.executor)) return null;
      const p = readProvider(rootDir, stage);
      return p && p.key && (!p.executor || p.executor === e.executor) ? p.key : null;
    } catch { return null; }
  };
  // The validator's executor rule, applied the way `run` applies every other rule:
  // a name the platform cannot start refuses the run before any event.
  {
    const execErrs = (() => {
      const out = [];
      for (const n of doc?.nodes ?? []) {
        const e = n?.runtime && (n.runtime.executor ?? n.runtime.runner);
        if (e !== undefined && (typeof e !== 'string' || !EXECUTOR_NAMES.includes(e))) out.push(structuredError({ code: 'E_UNKNOWN_EXECUTOR', severity: 'block', locatable: false, path: `nodes.${n.id}.runtime`, ids: [n.id], fix: { executor: e ?? null, from: 'node.runtime', use: EXECUTOR_NAMES } }));
      }
      for (const n of doc?.nodes ?? []) {
        for (const p of checkFanoutNode(n)) out.push(structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: `nodes.${n.id}.${p.field}`, ids: [n.id], fix: p }));
        for (const p of checkTasksNode(n)) out.push(structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: `nodes.${n.id}.${p.field}`, ids: [n.id], fix: p }));
      }
      return out;
    })();
    if (execErrs.length) return { exitCode: 1, runId: runId ?? null, beforeWrite: true, error: execErrs[0] };
  }
  // Credential objects (M3 block 4): a flow names `cred://<name>` in a node's
  // `env`; names are checked here, before the run dir, the lock or any event.
  // The values are resolved per node later and only ever enter that node's env.
  {
    const { errors } = flowEnvRefs(doc);
    if (errors.length) return { exitCode: 1, runId: runId ?? null, beforeWrite: true, error: errors[0] };
  }
  // A flow `validate` refuses is never run (#流水线:#10): an unbounded loop is
  // E_CYCLE, not an endless walk. `run` only accepts a flow the validator
  // lets through, judged the way the CLI's `validate` judges it — before the
  // run dir, the lock or any event exists.
  if (doc && flowPath) {
    const all = [...validateP0(doc, { file: flowRecord ?? flowPath })];
    // Same project root the CLI's `validate` uses: FORGE_ROOT (what `run` was
    // given) when set, else the nearest directory with `blocks/`.
    if (!all.length) {
      // #116: the blocks a run is judged against are the ones beside the flow it
      // runs. A serve started for one project also runs flows of another project
      // named in projects.json, but its FORGE_ROOT is still the first one — reading
      // that made a new project's own blocks look unknown (E_UNKNOWN_REF) while the
      // records page / blocks list showed them. The flow's own project first; the
      // env root only when the flow has no blocks/ above it (the CLI's old rule).
      const nearDir = findProjectDir(path.dirname(flowPath), null);
      const projectDir = nearDir ?? (process.env.FORGE_ROOT ? path.resolve(process.env.FORGE_ROOT) : path.resolve(rootDir));
      all.push(...validateFlow(doc, { file: flowRecord ?? flowPath, p0: false, projectDir, strictStart: strictStart === undefined ? strictStartFrom(false) : strictStart === true }));
    }
    // `--accept-flow-change` means "I accept that this flow no longer passes the
    // current shape checks" — and only those: a flow with an unresolved reference, a
    // missing entry/exit, a seam mismatch or a permission gap is still refused with
    // its own code. Anything the validator adds later is refused by default.
    // A graph the walk cannot follow (an edge naming a node that does not exist) is a
    // reference error even when the validator reported only shape codes: the walk would
    // start on a target that is not there.
    if (resume && (acceptFlowChange || resume.acceptFlowChange) && graphBrokenForWalk(doc)) {
      return {
        exitCode: 1,
        runId: runId ?? null,
        beforeWrite: true,
        error: structuredError({ code: 'E_UNKNOWN_REF', severity: 'block', locatable: false, path: `${flowRecord ?? flowPath}#edges`, ids: [], fix: { action: 'an edge names a node that does not exist in this flow', known: stages } }),
      };
    }
    const relaxed = Boolean(resume && (acceptFlowChange || resume.acceptFlowChange));
    // #43 ②: a warning (`severity: 'warn'`, e.g. a flow from before the start
    // node) is reported, never a refusal: `validate` prints it, and the CLI prints
    // the same line on stderr before the run (src/cli.js startWarnings).
    // #43 ②: with strict-start the transition warning is a block; the flow is refused
    // right here, before any event (the fix names the start node).
    const strict = strictStart === undefined ? strictStartFrom(false) : strictStart === true;
    const blocking = applyStrictStart(all, strict).filter((e) => (e.severity ?? 'block') !== 'warn');
    const found = relaxed ? filterRerunErrors(blocking) : blocking;
    if (found.length) return { exitCode: 1, runId: runId ?? null, beforeWrite: true, error: found[0] };
  }
  // The real runtime may only replace an AGENT node of the flow (#37: any one of
  // them; a plain script/judge node cannot run on it).
  if (runtime && !stages.includes(runtime.stage)) {
    return {
      exitCode: 1,
      runId: runId ?? null,
      beforeWrite: true,
      error: structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: flowRecord ?? flowPath, ids: [], fix: { action: `--runtime ${runtime.stage} needs an agent node with that id in the flow`, stages } }),
    };
  }
  if (runtime) {
    // A flow the walk itself is about to refuse (an invalid edge, a broken seam)
    // keeps its own error: only a node that exists is judged for being an agent.
    const rtNode = (doc?.nodes ?? []).find((n) => n.id === runtime.stage);
    if (rtNode && stages.includes(runtime.stage) && (isPlainNode(rtNode) || (rtNode.type && rtNode.type !== 'call' && rtNode.type !== 'pipeline'))) {
      return { exitCode: 1, runId: runId ?? null, beforeWrite: true, error: structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: flowRecord ?? flowPath, ids: [runtime.stage], fix: { action: `--runtime ${runtime.stage} names an agent node (uses: block:…); a script/judge/call/pipeline node has its own executor`, stage: runtime.stage } }) };
    }
  }
  // Hard cap on real-runtime invocations in one run (#9 b7d37ffa): the default
  // equals the number of stages; a run never auto-resumes past it.
  const quota = Number.isInteger(maxRuntimeCalls) && maxRuntimeCalls > 0 ? maxRuntimeCalls : stages.length;
  let runtimeCalls = 0;
  const runsDir = path.join(rootDir, '.forge', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const id = runId ?? new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14) + '-' + Math.random().toString(16).slice(2, 6);
  const runDir = path.join(runsDir, id);
  const isNewRun = !fs.existsSync(runDir);
  if (isNewRun) fs.mkdirSync(runDir, { recursive: true });
  // #43 ②: every run registers itself under its flow (`.forge/flow-locks/<flow>/`),
  // so the server sees a CLI run and honours the flow's concurrency limit. The CLI
  // itself is never held back by it — the limit is the server's — so the lock here
  // is taken for visibility and released with the run.
  const flowLock = doc && isNewRun ? acquireFlowLock({ rootDir, flowId: doc.id ?? flowRecord ?? id, runId: id, limit: Number.MAX_SAFE_INTEGER }) : null;
  const flowRunning = flowLock && !flowLock.ok ? flowLock.holders.map((h) => h.run_id) : [];

  // Drift check before anything is written to the run: a refused start leaves
  // no event and no repair behind (A7.2). Running this before the writer opens
  // also avoids truncating a half line on a start that will be refused.
  {
    const prior = fs.existsSync(path.join(runDir, 'manifest.json')) ? JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8')) : null;
    if (flowPath && fs.existsSync(flowPath) && prior) {
      const { checkRefs } = await import('./refs.js');
      const refs = checkRefs({ rootDir, runId: id });
      if (!refs.ok && !allowDrift) throw { errors: refs.errors, exitCode: 1 };
      if (allowDrift && refs.drifts.length) driftAccepted = refs.drifts;
    }
  }
  // Drift accepted under --allow-drift; carried in a local so the `ref.drift`
  // event does not depend on a temporary field of `blocks` (A5.5).
  let driftAccepted = null;
  // A7.2: a fresh run id must still refuse to start when a block the flow uses
  // changed since the most recent manifest recorded it.
  // `allowDrift` only decides what to do with a detected drift (throw or record
  // `ref.drift`); detection itself must always run (A7.2/A5.5).
  if (flowPath && fs.existsSync(flowPath)) {
    let latest = null;
    let latestAt = '';
    for (const rid of fs.readdirSync(runsDir)) {
      const mf = path.join(runsDir, rid, 'manifest.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
        if (path.resolve(j.flow?.path ?? '') !== path.resolve(flowPath)) continue;
        const at = String(j.run_started_at ?? '');
        if (at > latestAt) {
          latestAt = at;
          latest = j;
        }
      } catch {
        /* an unreadable old manifest cannot be used as evidence */
      }
    }
    if (latest) {
      const blocksRoot = path.join(path.dirname(flowPath), '..', 'blocks');
      const drift = [];
      for (const [nodeId, rec] of Object.entries(latest.blocks ?? {})) {
        const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(rec.ref ?? '');
        if (!m) continue;
        const bf = path.join(blocksRoot, m[1], `v${m[2]}.yaml`);
        const actual = fs.existsSync(bf) ? sha256Hex(fs.readFileSync(bf)) : null;
        const current = blocks[nodeId];
        // `blocks` here is the freshly loaded flow: it carries the *current* sha, so
        // the comparison must be against the recorded sha, never against it.
        const recordedOnly = rec.sha256;
        if (actual !== recordedOnly) drift.push({ nodeId, ref: rec.ref, recordedSha256: recordedOnly, actualSha256: actual });
      }
      if (drift.length) {
        const err = {
          errors: drift.map((d) =>
            structuredError({
              code: 'E_BLOCK_CONTENT_DRIFT',
              severity: 'block',
              locatable: false,
              path: `blocks/${d.ref.slice(6).split('@')[0]}/v${d.ref.split('@')[1]}.yaml`,
              ids: [d.ref],
              fix: { action: 'review the edit, then rerun with --allow-drift or restore the recorded content', recordedSha256: d.recordedSha256, actualSha256: d.actualSha256 },
            }),
          ),
          exitCode: 1,
        };
        if (!allowDrift) {
          err.beforeWrite = true;
          throw err;
        }
        driftAccepted = drift;
      }
    }
  }
  const lock = acquireRunLock(runDir);
  const existing = fs.existsSync(path.join(runDir, 'events.jsonl')) ? readEvents(path.join(runDir, 'events.jsonl')).events : [];
  // Any half-written tail is found from the bytes on disk; never open a temporary
  // writer here (its constructor may append a resume marker of its own).
  const _rep = existing.length ? readEvents(path.join(runDir, 'events.jsonl')).trailingPartial : false;
  const tailOk = existing.length === 0 || fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').endsWith('\n');
  const writer = new EventWriter(runDir, existing).open();
  const notesRun = { run_id: id, stage: null, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' } };
  try {
    // A resumed run records the (re)start in the same chain instead of replacing it.
    if (existing.length) writer.append({ ...notesRun, type: 'log', payload: { severity: 'info', message: 'resumed existing run' } });
    if (!tailOk) writer.append({ ...notesRun, type: 'log', payload: { severity: 'warn', message: 'trailing partial line truncated before append' } });
    // A fresh run id with an empty run dir must start at seq 1 (A5.4).
    if (isNewRun && writer.nextSeq !== 1) writer.resetChain();
    // `resumed_from` / `flowChange` are this command's own record inside the open
    // `run.start.payload` (#流水线:#18): which run and step this one continues, and
    // the flow bytes before/after when the edit was accepted. `prior` is the
    // original run's own `stage.end.payload.submit` for every step before the resume
    // point — copied verbatim, never recomputed, and those steps get no events here.
    // Node lifecycle §6: a run "opened" by a person names the goal and the
    // acceptance criteria on run.start, with a human actor. Without --by the
    // actor is the orchestrator as before, and `forge accept` will refuse the
    // run (E_GATE_NO_CRITERIA).
    if (openedBy) {
      if (!openedBy.name || !openedBy.goal || !openedBy.acceptance) {
        throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--goal/--acceptance/--by', ids: [], fix: { action: 'opening a run for acceptance needs --by <name>, --goal <text> and --acceptance <ref> together' } })], exitCode: 1 };
      }
    }
    const runStart = writer.append({
      run_id: id,
      stage: null,
      actor: openedBy ? { kind: 'human', name: String(openedBy.name) } : { kind: 'orchestrator', name: 'forge' },
      type: 'run.start',
      payload: {
        flow: flowRecord,
        fake: fake ?? null,
        // #90: a canvas run says which executor it asked for (a real run's `fake` is
        // null too — this makes "demo" explicit and "real" visible in the record)
        ...(trigger && typeof trigger === 'object' && (trigger.executor === 'real' || trigger.executor === 'demo')
          ? { executor: trigger.executor }
          : {}),
        // #28: only declared params, already typed; an empty map means "none declared".
        params: runParams,
        // #36: a child run names the run, stage and turn of the sub-pipeline node
        // that started it; a run a person started has no parent.
        ...(parent ? { parent: { run_id: String(parent.run_id), stage: String(parent.stage), iteration: Number(parent.iteration) || 1 } } : {}),
        // #39: what started this run — `manual` (a person's `forge run`), `schedule`
        // (the server's scheduler, with the cron and the minute) or `webhook` (a
        // recorded field only; there is no HTTP entry point yet).
        trigger: trigger && typeof trigger === 'object'
          ? { type: trigger.type ?? 'manual', ...(trigger.cron ? { cron: String(trigger.cron) } : {}), ...(trigger.at ? { at: String(trigger.at) } : {}) }
          : { type: 'manual', at: new Date().toISOString() },
        // #43 ②: the start node's configuration, as a summary (never a goal).
        start: startSummary(doc),
        // #43 ②: the flow's own concurrency limit is the server's; a CLI run that
        // started past it says so here rather than hiding it.
        ...(flowRunning.length ? { flowConcurrency: { limit: flowConfigOf(doc).concurrency, running: flowRunning, bypassedBy: 'cli' } } : {}),
        ...(openedBy ? { goal: String(openedBy.goal), acceptance: String(openedBy.acceptance) } : {}),
        ...(resume ? { resumed_from: resume.resumedFrom } : {}),
        ...(resume && acceptFlowChange ? { flowChange: resume.flowChange } : {}),
      },
    });
    if (driftAccepted) {
      writer.append({ run_id: id, stage: null, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' }, type: 'ref.drift', payload: { drift: driftAccepted, acceptedBy: 'flag' } });
    }
    // Graph execution (#流水线:#10): the stage loop is a walk over the flow's
    // edges. Each step writes stage.start → stage.end, then picks the next edge
    // (an `on` edge named by the submit's outcome first, then a plain edge, file
    // order among equals). The two counters never derive from each other
    // (员工一号 4196b43d / 9d71bd96):
    //   gotoCount[loopId]  how often this back edge fired — `flow.goto.iteration`
    //   visitCount[stageId] how often this stage was entered — `stage.start.iteration`
    // A back edge (the validator's own rule, `backEdgesOfScc`) is judged only at
    // the moment it is taken: if the next goto would exceed max, no goto is
    // written and the target is not entered — the run ends right here, after the
    // stage.end of the turn that just finished (第 3 次不写 stage.start/stage.end).
    // #43 ②: the start node is configuration, not a stage — the walk begins at its
    // one outgoing edge. (A flow without one walks as before.)
    const startId = startNodeOf(doc)?.id ?? null;
    const graph = buildGraph(doc, stages.filter((id) => id !== startId));
    // A rerun starts at the resume point: prior steps' artifacts come from
    // `run.start.payload.resumed_from.prior` (the original run's own submit), the two
    // counters continue from the original run's events, and the walk begins at the
    // resume stage — no `stage.start` of an earlier step is ever written here.
    const ctxChain = new Map();
    // #29: what each plain node (script) has produced so far in this run.
    const ctxValues = new Map();
    // #40: every reused step of this run, for the run.end summary.
    const reuses = [];
    // #30: what each `call` node has produced so far (node id → outputs).
    const callValues = new Map();
    const FIN_DONE = new Set();
    const maybeFinally = () => runFinally({ doc, flowPath, flowRecord, rootDir, runDir, id, writer, done: FIN_DONE, lock, runStart: runStart.ts, providerKeys, forceFake });
    const gotoCount = new Map(resume ? Object.entries(resume.gotoCount) : []);
    const visitCount = new Map(resume ? Object.entries(resume.visitCount) : []);
    if (resume) {
      for (const p of resume.resumedFrom.prior ?? []) {
        if (p.artifacts) ctxChain.set(p.stage, p.artifacts.map((a) => (typeof a === 'string' ? a : a?.path)).filter((x) => typeof x === 'string'));
        // a prior plain node's outputs are what `{{node.output}}` reads on a rerun
        if (p.outputs && typeof p.outputs === 'object') ctxValues.set(`${p.stage}@${p.iteration ?? 1}`, new Map(Object.entries(p.outputs)));
      }
    }
    let cursor = resume ? resume.from.stage : graph.entry;
    // #30: a resumed run trusts the original run's call outputs (rerun replays them).
    if (resume) for (const p of resume.resumedFrom.prior ?? []) if (p.outputs && typeof p.outputs === 'object') callValues.set(p.stage, p.outputs);
    let pending = null; // the edge that brought us to `cursor`, if any
    // #39 收尾: `on: always` / `finally: true` nodes run once, on the way out; their
    // own failure rides `run.end.payload.finallyErrors` and never changes the status.
    for (;;) {

      // An abort found between steps has no live stage to fail: end the run
      // here, with no further stage.start (§3).
      const between = readAbort(runDir);
      if (between) {
        writeWarnIfHalf(writer, runDir, id, null);
        writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy: { name: between.name, at: between.at }, reason: between.reason ?? '' } });
        writer.sync();
        writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'aborted', runStartedAt: runStart.ts, drift: driftAccepted });
        return { exitCode: 1, runId: id, error: abortedError(cursor, id, between) };
      }
      if (startId && cursor === startId) {
        // Enter through the start node's edge without making it a stage: no
        // stage.start, no stage.end, no iteration of its own.
        const next = (graph.out.get(startId) ?? [])[0];
        if (!next) break;
        pending = null;
        cursor = next.to;
        continue;
      }
      const stage = cursor;
      // A resumed start keeps the number `resumePoint` decided (a failed cell reruns
      // as its own number); every other entry is one more than before.
      const resumedHere = resume && resume.from && stage === resume.from.stage && !resume.from.consumed;
      if (resumedHere) resume.from.consumed = true;
      // A resumed start continues from the original's own count for that stage, so a
      // failed cell keeps its number and the walk's next entry is one more.
      const visited = resumedHere ? resume.from.iteration : (visitCount.get(stage) ?? 0) + 1;
      visitCount.set(stage, visited);
      const iteration = visited;
      const prevArtifacts = pending ? (ctxChain.get(pending.from) ?? []) : [];
      const nodeDef = doc?.nodes?.find((n) => n.id === stage) ?? {};
      const plain = isPlainNode(nodeDef);
      const isPipeline = nodeDef.type === 'pipeline';
      const isCall = nodeDef.type === 'call';
      // #29: a plain node's `with:` values reference earlier outputs by value. A
      // reference to something never produced stops the run before this stage starts.

      // #28: `{{params.k}}` expands in the node's inputs (`with`, `request`, …);
      // `env` is not touched — it only takes `cred://` references (#23).
      // #37: an agent node's `with:` is bound like a script's: a whole
      // `{{node.output}}` by value, a reference inside longer text spliced in.
      let agentBindError = null;
      let nodeWith;
      if (!isPlainNode(nodeDef) && nodeDef.type !== 'call' && nodeDef.type !== 'pipeline') {
        const b = bindAgentWith(doc, stage, ctxValues, runParams);
        agentBindError = b.error ?? null;
        nodeWith = b.with ?? (nodeDef.with ?? {});
      } else {
        nodeWith = nodeDef.with && typeof nodeDef.with === 'object'
          ? JSON.parse(JSON.stringify(nodeDef.with), (k, v) => (typeof v === 'string' ? expandParams(v, runParams) : v))
          : (nodeDef.with ?? {});
      }
      // #96 B: the fan-out node itself binds its inputs once (the template in `over`
      // is resolved below); each instance binds its own `with` from the same node
      // with the element under `as` on top (see the fan-out branch after stage.start).
      if (agentBindError) {
        writeWarnIfHalf(writer, runDir, id, null);
        writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: agentBindError.code, stage } });
        writer.sync();
        writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
        return { exitCode: 1, runId: id, error: agentBindError };
      }
      let withValues = {};
      // `withValues` is what a plain/call/judge node — and now an agent node whose
      // block declares outputs — hands to its downstream lookups (`{{node.output}}`
      // by value).
      if (plain || isCall || (nodeDef.type === 'judge') || (!plain && !isCall && nodeDef.type === undefined)) {
        try {
          // `{{params.x}}` in a plain node's `with:` is a literal (a feed address, a
          // mode, a title), expanded first; only a whole `{{node.output}}` reference
          // is then looked up among the outputs this run already produced (#34).
          const expandedWith = JSON.parse(JSON.stringify(nodeWith ?? {}), (k, v) => (typeof v === 'string' ? expandParams(v, runParams) : v));
          // `{{input.request}}` is the stage's own request, never a node reference.
          // An agent node's `with:` is already bound by `bindAgentWith` above; the
          // others bind here. `{{input.request}}` is the stage's own request.
          const alreadyBound = !plain && !isCall && nodeDef.type !== 'judge' && nodeDef.type === undefined;
          for (const [k, v] of Object.entries(expandedWith)) withValues[k] = /^\{\{\s*input\./.test(String(v)) ? v : alreadyBound ? v : resolveValueTemplate(v, { produced: ctxValues, stage, callValues });
        } catch (e) {
          if (!e || !e.plainInputError) throw e;
          const error = e.plainInputError;
          writeWarnIfHalf(writer, runDir, id, null);
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: error.code, stage } });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error };
        }
      }
      // #35: the notes this stage may read (its own L1, its group's L2, the
      // project's L2), scored against what this stage is about, top few. Their
      // ids ride the context file so the node can say which ones it used.
      // #41: the question is the run's, not only the request's — a site named by a
      // parameter (`feed_url`) is what an agent must see to reuse a remembered plan.
      const stageGroup = groupOf(rootDir, doc, stage);
      const memoryQuery = [stage, String(nodeDef.with?.request ?? ''), ...Object.entries(runParams).map(([k, v]) => `${k} ${String(v)}`)].join(' ');
      const recalled = recall({ rootDir, stage, query: memoryQuery, readable: (n, st) => readableBy(n, st, stageGroup) });
      // #40: a `cache: reuse` step's context names what it is about rather than which
      // run it is in, so two identical runs hash the same; every other step keeps the
      // run id as before.
      const ctx = { ...(reuseEnabled(nodeDef) ? {} : { runId: id }), stage, iteration, prevArtifacts, memory: recalled.map((m) => ({ id: m.id, layer: m.layer, scope: m.scope, body: m.body })) };
      // Credential objects: the one node's refs -> its env. A missing name stops
      // the run BEFORE this stage starts: no stage.start, no node process
      // (员工一号 7d5e5805). Resolved ahead of the context file so a refused node
      // leaves nothing behind but run.start → run.end.
      const creds = resolveNodeEnv({ rootDir, doc, stage });
      if (creds.error) {
        const error = creds.error;
        writeWarnIfHalf(writer, runDir, id, null);
        writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: error.code, stage } });
        writer.sync();
        const manifestFile = path.join(runDir, 'manifest.json');
        const prevStatus = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')).status : null;
        writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: prevStatus ? undefined : runStart.ts, drift: driftAccepted });
        // Not a before-write refusal: the CLI prints an error for exactly that, and
        // this one is already on the run's own run.end.
        return { exitCode: 1, runId: id, error };
      }
      const contextSha = writeContext(runDir, stage, iteration, ctx);
      // #40: a node that declares `cache: reuse` asks whether an earlier step in
      // this project did exactly this work (same content, executor, prompt version,
      // inputs, params and credentials). A hit writes the same shape of stage.end
      // with `reused`, skips the wake-up, and hands the earlier outputs on so a
      // downstream node sees them like any other step's.
      // #70: a step that runs under a provider has a different fingerprint from one
      // that would not, so a cached answer is never handed on for a run that pays.
      // (only the key is read here: the launch itself happens once, where the node runs;
      // a codex home made at this point used to leave a second one behind on aborts)
      const providerKey = providerKeyOf(stage);
      const reuseCreds = () => ({ ...creds.env, ...(providerKey ? { provider: providerKey } : {}) });
      if (reuseEnabled(nodeDef) && !providerNodes.has(stage) && !fanoutOf(nodeDef)) {
        const hit = findReusable({ rootDir, doc, node: nodeDef, flowRecord, nodeWith, contextSha, params: runParams, credentials: reuseCreds(), stageTimeoutS: effectiveTimeoutS(nodeDef, stageTimeoutS) });
        if (hit) {
          const payload = reusedPayload({ candidate: hit.candidate, submit: hit.submit });
          payload.fingerprint = hit.fingerprint;
          reuses.push(payload.reused);
          writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload: { ...payload, timeout_s: effectiveTimeoutS(nodeDef, stageTimeoutS) } });
          const outs = payload.submit?.outputs;
          ctxValues.set(`${stage}@${iteration}`, new Map(outs && typeof outs === 'object' ? Object.entries(outs) : []));
          const takenReuse = pickEdge(graph.out.get(stage) ?? [], 'ok', payload.submit?.status);
          if (!takenReuse) {
            const next = graph.linear ? graph.nodes[graph.nodes.indexOf(stage) + 1] : null;
            if (next == null) break;
            pending = null;
            cursor = next;
            continue;
          }
          pending = takenReuse.raw;
          cursor = takenReuse.edge.to;
          continue;
        }
      }
      // The stage's own entry count is written in the TWO places the reader looks at,
      // and never in `payload` (#流水线:#18): a resumed start can carry a number that is
      // not its ordinal (a failed cell reruns as its own number), so a reader that
      // rendered the payload would borrow it and `@2` would come back as `@1`.
      writer.append({
        run_id: id,
        stage,
        iteration,
        actor: { kind: 'orchestrator', name: 'forge' },
        type: 'stage.start',
        // #36: a sub-pipeline node names the child flow and its sha256 at the moment
        // of the call (the same bytes the child run's manifest will record).
        payload: { inputs: [], contextSha256: contextSha, timeout_s: effectiveTimeoutS(nodeDef, stageTimeoutS), ...(isFinallyNode(nodeDef) ? { finally: true } : {}), ...(isPipeline ? (typeof nodeDef.tasks === 'string' ? { pipeline: { tasks: true, wait: 'blocking' } } : { pipeline: { path: pipelineRecordPath(nodeDef.pipeline, rootDir), sha256: pipelineSha(nodeDef.pipeline, rootDir), version: nodeDef.version ?? null, wait: nodeDef.wait ?? 'blocking' } }) : {}) },
      });
      // #96 B: a fan-out node — resolve `over` once, then run the node's instances
      // concurrently (see runFanout). The node's own stage.start was written above;
      // its one stage.end below is the job's summary.
      const fan = fanoutOf(nodeDef);
      if (fan) {
        const rawOver = (() => {
          const v = resolveValueTemplate(fan.over, { produced: ctxValues, stage, callValues });
          // a parameter given through `params` (runParams) is read as the run resolved it
          const m = /^\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}$/.exec(fan.over);
          return m ? parseParamArray(Object.hasOwn(runParams, m[1]) ? runParams[m[1]] : v) : v;
        })();
        const { items, error: overErr } = itemsOf(rawOver, stage);
        if (overErr) {
          writeWarnIfHalf(writer, runDir, id, stage);
          writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload: { status: 'failed', submit: null, tools: [], error: overErr } });
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: overErr.code, stage } });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error: overErr };
        }
        // a previous job of this same node with the same items (a rerun): for a
        // `cache: reuse` node the successful instances are kept and only the failed
        // items run again (a job is never reused wholesale — a failed one must rerun)
        const prior = reuseEnabled(nodeDef) ? previousJob(rootDir, flowRecord, stage, items) : null;
        const agg = await runFanout({ stage, nodeDef, plain, isCall, fan, items, withValues, ctx, runParams, runDir, rootDir, flowPath, flowRecord, fake, doc, runtime, runtimeBin, runtimePinned, runtimePinnedWasFlag, agentBin: agentBins && Object.hasOwn(agentBins, stage) ? String(agentBins[stage]) : null, quota, runtimeCalls, stageTimeoutS, writer, creds, id, prevArtifacts, recalled, nodeWith, forceFake, prior, providerKeys, ctxValues });
        const payload = {
          status: agg.status,
          submit: agg.submit,
          tools: [],
          fanout: { total: agg.counts.total, ok: agg.counts.ok, failed: agg.counts.failed, max: fan.max, as: fan.as, items: agg.items, okIndexes: agg.okIndexes, results: agg.results },
          ...(agg.error ? { error: agg.error } : {}),
        };
        writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload });
        if (agg.submit?.outputs) ctxValues.set(`${stage}@${iteration}`, new Map(Object.entries(agg.submit.outputs)));
        if (agg.aborted) {
          const stoppedBy = { name: 'abort', at: new Date().toISOString() };
          const __ = await maybeFinally();
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'aborted', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error: agg.error };
        }
        const takenF = pickEdge(graph.out.get(stage) ?? [], agg.status, agg.submit?.status);
        if (!takenF) {
          if (agg.status !== 'ok') {
            const __ = await maybeFinally();
            writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: endCode(agg.error, agg.submit), stage, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
            writer.sync();
            writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
            return { exitCode: 1, runId: id, error: agg.error };
          }
          const next = graph.linear ? graph.nodes[graph.nodes.indexOf(stage) + 1] : null;
          if (next == null) break;
          pending = null;
          cursor = next;
          continue;
        }
        pending = takenF.raw;
        cursor = takenF.edge.to;
        continue;
      }
      if (isPipeline) {
        // #124 (shangxinha: 「怎么不是多个不同模块的子流水线并行？」): a pipeline
        // node whose instances live in ONE stage may declare `parallel: [flow1, flow2, ...]`
        // — it runs several CHILD FLOWS at the same time (each a separate run), waits
        // for all, and this node ends ok only when every child ended ok. The children
        // are the per-domain flows (web-frontend / game-logic / art) picked by the
        // assessment; their stage.end names each child run so the records page shows
        // them side by side. A single `pipeline:` node behaves exactly as before.
        const parallel = Array.isArray(nodeDef.parallel) ? nodeDef.parallel : null;
        const isTaskDag = typeof nodeDef.tasks === 'string';
        let sub;
        if (isTaskDag) {
          // #流水线 (shangxinha 2026-12-20): a `tasks:` pipeline node runs a task
          // DAG — every task is one child run, a task starts only when the tasks it
          // depends on ended ok, independent tasks run at the same time (at most
          // tasks_max). The node's stage.end carries {tasks, ok, failed, blocked}.
          const rawTasks = (() => {
            const m = /^\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}$/.exec(nodeDef.tasks.trim());
            if (m && Object.hasOwn(runParams, m[1])) return parseParamArray(runParams[m[1]]);
            return resolveValueTemplate(nodeDef.tasks.trim(), { produced: ctxValues, stage, callValues });
          })();
          const plan = planTasks(rawTasks, stage);
          if (plan.error) {
            sub = { status: 'failed', error: plan.error, submit: { v: 1, status: 'failed', artifacts: [], summary: `tasks ${stage}: ${plan.error.code}`, evidence: [{ check: 'tasks', cmd: 'tasks', exit: 1 }] } };
          } else {
            sub = await runTaskDag({ stage, nodeDef, plan, parentRun: id, iteration, rootDir, runDir, runParams, writeWarnIfHalf, writer, id });
          }
        } else if (parallel && parallel.length) {
          const kids = parallel.map((p) => String(p));
          // #124: the children run CONCURRENTLY (Promise.all). Each child gets a
          // distinct run id (the 2nd..nth through the child-id collision suffix, as
          // the single-pipeline path does) — the stage name is shared, as for a normal
          // sub-pipeline node.
          const results = await Promise.all(kids.map((flow) => {
            const childNode = { ...nodeDef, pipeline: flow };
            const cp = pipelineChildParams(childNode, { produced: ctxValues, stage, callValues, flowParams: runParams });
            return runSubPipeline({ node: childNode, parentRun: id, stage, iteration, rootDir, runDir, childParams: cp });
          }));
          const okN = results.filter((r) => r && r.status === 'ok').length;
          const failed = results.length - okN;
          sub = {
            status: failed ? 'failed' : 'ok',
            error: failed ? structuredError({ code: 'E_SUBPIPELINE_FAILED', severity: 'block', locatable: false, path: `runs/${id}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'one or more parallel child flows failed', flows: kids, failed: results.filter((r) => r && r.status !== 'ok').length } }) : null,
            submit: { v: 1, status: failed ? 'failed' : 'ok', artifacts: [], summary: `parallel ${stage}: ${okN}/${results.length} ok (${kids.join(', ')})`, evidence: [{ check: 'parallel', cmd: kids.join(' '), exit: failed ? 1 : 0 }], outputs: { sub_pipeline: { items: results.map((r) => r?.submit?.outputs?.sub_pipeline ?? null), ok: okN, failed } } },
          };
        } else {
          sub = await runSubPipeline({
            node: nodeDef, parentRun: id, stage, iteration, rootDir, runDir,
            childParams: pipelineChildParams(nodeDef, { produced: ctxValues, stage, callValues, flowParams: runParams }),
            validateParent: true,
          });
        }
        writeWarnIfHalf(writer, runDir, id, stage);
        writer.append({
          run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end',
          payload: { status: sub.status, submit: sub.submit, tools: [], ...(parallel ? { parallel } : {}), ...(isTaskDag ? { tasks: true } : {}), ...(sub.error ? { error: sub.error } : {}) },
        });
        if (sub.submit?.outputs) ctxValues.set(`${stage}@${iteration}`, new Map([['sub_pipeline', sub.submit.outputs.sub_pipeline]]));
        const takenSub = pickEdge(graph.out.get(stage) ?? [], sub.status, sub.submit.status);
        if (!takenSub) {
          if (sub.status !== 'ok') {
            const __ = await maybeFinally();
            writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: endCode(sub.error), stage, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
            writer.sync();
            writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
            return { exitCode: 1, runId: id, error: sub.error };
          }
          const nextAfterSub = graph.linear ? graph.nodes[graph.nodes.indexOf(stage) + 1] : null;
          if (nextAfterSub == null) break;
          pending = null;
          cursor = nextAfterSub;
          continue;
        }
        pending = takenSub.raw;
        cursor = takenSub.edge.to;
        continue;
      }
      if (plain) {
        // #29: a script node runs one command in its own directory; a judge node
        // compares a value and never starts a process. Both end with a normal
        // stage.end, so `on:` edges, rerun and the records page need nothing new.
        // #39: `retry.count` gives a FAILED attempt more attempts — same node, same
        // turn, each attempt its own stage.start/stage.end. A timeout or a human's
        // abort is never retried.
        // #28: `{{params.k}}` also expands in a script's command (a feed address given
        // with --param), so the program can read it without a `with:` binding.
        const cmdDef = typeof nodeDef.run === 'string' ? { ...nodeDef, run: expandParams(nodeDef.run, runParams) } : nodeDef;
        const retries = retryCountOf(nodeDef);
        const backoffS = retryBackoffOf(nodeDef);
        let pres;
        let pjudged;
        for (let attempt = 0; ; attempt++) {
          pres = await runPlainNode({ node: cmdDef, kind: nodeDef.type, rootDir, runDir, stage, iteration, withValues, values: ctxValues, stageTimeoutS: effectiveTimeoutS(nodeDef, stageTimeoutS) ?? DEFAULT_STAGE_TIMEOUT_S });
          pjudged = { status: pres.status, error: pres.error ?? null };
          ctxValues.set(`${stage}@${iteration}`, new Map(Object.entries(pres.submit.outputs ?? {})));
          ctxChain.set(stage, (pres.paths ?? []).map((x) => x));
          // #39: every attempt is its own stage.start/stage.end pair (same node,
          // same turn); a FAILED attempt that still has retries left says so on its
          // stage.end, and only the last attempt's result decides the turn.
          const retriable = pres.status === 'failed' && !pres.aborted && pres.error?.code !== 'E_RUNTIME_TIMEOUT';
          const willRetry = retriable && attempt < retries;
          writeWarnIfHalf(writer, runDir, id, stage);
          writer.append({
            run_id: id,
            stage,
            iteration,
            actor: { kind: 'orchestrator', name: 'forge' },
            type: 'stage.end',
            // §3: a stage stopped by a person says who and why on its own stage.end,
            // the same shape an agent node's abort has.
            // #74: an archive step's stage.end says so — the products it registered are
            // files other nodes wrote (what the records page and the bundle look for)
            payload: { status: pjudged.status, submit: pres.submit, tools: [], ...(pres.archive === true ? { archive: true } : {}), ...(pjudged.error ? { error: pjudged.error } : {}), ...(pres.aborted ? { stoppedBy: { name: String(pres.aborted.name), at: pres.aborted.at ?? null }, reason: pres.aborted.reason ?? '' } : {}), ...(willRetry ? { retry: { attempt: attempt + 1, of: retries, next: attempt + 2 } } : {}), ...(reuseEnabled(nodeDef) && !willRetry ? { fingerprint: fingerprint(stepParts({ rootDir, doc, node: nodeDef, flowRecord, nodeWith, contextSha, params: runParams, credentials: reuseCreds(), stageTimeoutS: effectiveTimeoutS(nodeDef, stageTimeoutS) })) } : {}) },
          });
          if (!willRetry) break;
          // Every retry opens its own stage.start (the first attempt's was written
          // by the walk), marked so a reader can tell the attempts apart.
          writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.start', payload: { inputs: [], contextSha256: contextSha, timeout_s: effectiveTimeoutS(nodeDef, stageTimeoutS), retry: attempt + 2 } });
          if (backoffS > 0) await new Promise((r) => setTimeout(r, backoffS * 1000));
        }
        const taken = pickEdge(graph.out.get(stage) ?? [], pjudged.status, pres.submit.status);
        if (pres.aborted) {
          const stoppedBy = { name: String(pres.aborted.name), at: pres.aborted.at ?? null };
          const __ = await maybeFinally();
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'aborted', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error: pjudged.error };
        }
        if (!taken) {
          // A failed node with nowhere to go ends the run; an ok node stops the walk.
          if (pjudged.status !== 'ok') {
            const __ = await maybeFinally();
            writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: endCode(pjudged.error, pres.submit), stage, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
            writer.sync();
            writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
            return { exitCode: 1, runId: id, error: pjudged.error };
          }
          const next = graph.linear ? graph.nodes[graph.nodes.indexOf(stage) + 1] : null;
          if (next == null) break;
          pending = null;
          cursor = next;
          continue;
        }
        if (taken.backEdge) {
          const loopId = taken.edge.id ?? `${taken.edge.from}->${taken.edge.to}`;
          const used = gotoCount.get(loopId) ?? 0;
          const limit = Number.isInteger(taken.edge.max_iterations) && taken.edge.max_iterations > 0 ? taken.edge.max_iterations : null;
          if (limit == null || used + 1 > limit) {
            const error = structuredError({ code: limit == null ? 'E_LIMIT_UNBOUNDED' : 'E_STAGE_FAILED', severity: 'block', locatable: false, path: `${flowRecord ?? flowPath}#${taken.edge.from}->${taken.edge.to}`, ids: [taken.edge.from, taken.edge.to], fix: { action: limit == null ? 'an unbounded back edge cannot be walked; the validator refuses it' : 'raise-limit-or-fix-loop', loop_id: loopId, max_iterations: limit } });
            writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: judgeRunEndFailed(error, used) });
            writer.sync();
            writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
            return { exitCode: 1, runId: id, error };
          }
          const target = taken.edge.to;
          writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'flow.goto', payload: { from: taken.edge.from, to: target, iteration: (visitCount.get(target) ?? 0) + 1, loop_id: loopId, checkResultId: null } });
          gotoCount.set(loopId, used + 1);
        }
        pending = taken.raw;
        cursor = taken.edge.to;
        continue;
      }
      if (isCall) {
        // #30: a call node runs one connector; the orchestrator makes the request
        // itself (no shell, own deadline, allowlisted host), and the result is a
        // normal stage.end/submit so edges, rerun and the records page need nothing new.
        const conn = connectionOf({ rootDir, flowEnv: process.env });
        const cres = await runCallNode({
          node: nodeDef, rootDir, runDir, stage, iteration,
          inputs: { ...withValues },
          credentialEnv: creds.env,
          values: ctxValues,
          callValues: new Map([...callValues].map(([k, v]) => [k, new Map(Object.entries(v))])),
          // No timeout anywhere stays `null`: a call node's request then uses the
          // connector's own default (120 s), not the executor's default deadline.
          stageTimeoutS: effectiveTimeoutS(nodeDef, stageTimeoutS),
          connection: conn,
        });
        writeWarnIfHalf(writer, runDir, id, stage);
        writer.append({
          run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end',
          payload: { status: cres.status, submit: cres.submit, tools: [], ...(cres.error ? { error: cres.error } : {}) },
        });
        if (cres.submit?.outputs) callValues.set(stage, cres.submit.outputs);
        const taken = pickEdge(graph.out.get(stage) ?? [], cres.status, cres.submit.status);
        if (!taken) {
          if (cres.status !== 'ok') {
            const __ = await maybeFinally();
            writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: endCode(cres.error), stage, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
            writer.sync();
            writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
            return { exitCode: 1, runId: id, error: cres.error };
          }
          const next = graph.linear ? graph.nodes[graph.nodes.indexOf(stage) + 1] : null;
          if (next == null) break;
          pending = null;
          cursor = next;
          continue;
        }
        pending = taken.raw;
        cursor = taken.edge.to;
        continue;
      }
      // #41: before an executor is started, may this agent node's answer be read back
      // from L2 memory? The node states which outputs an answer carries (its block's
      // outputs, e.g. `plan: json`) and how to find the site (`params`, or the bound
      // `with:` that named it); a hit is decided by SITE (exact host), never by two
      // goals reading the same. On a hit no executor process is started at all.
      let memHit = null;
      let memHitWhy = null;
      const memCfg = nodeDef.type === undefined && !isCall && !isPipeline
        ? memoryHitConfig(nodeDef, blockOutputs(rootDir, doc, stage))
        : null;
      if (memCfg && memCfg.outputs.includes(PLAN_OUTPUT)) {
        const memParams = { ...memCfg.params, ...runParams };
        const hosts = targetHosts(memParams);
        if (!hosts.length) memHitWhy = 'the parameters name no site yet';
        else {
          memHit = memoryHit({ notes: readNotesFor(rootDir, doc, stage), params: memParams });
          if (!memHit) memHitWhy = `no L2 plan for ${hosts[0]}`;
        }
      }
      const fromMemory = memHit ? { res: { submit: hitSubmit(memHit, { goal: String(nodeWith?.request ?? ''), outDir: String(runParams.out_dir ?? '') }), submitError: null }, checksWritten: false, credentialValues: Object.values(creds.env), procLeft: null, aborted: null, memoryHit: memHit } : null;
      // #119 (shangxinha: 「有没有更通用的解决办法来规避类似的问题」): an AGENT node
      // honours `retry: {count, backoff_s}` the same way a script node does (#39) —
      // a failed attempt (E_RUNTIME_NO_ARTIFACT after a gateway `unrecognized_model`,
      // a missing outputs line, a transient runtime error) is tried again, each
      // attempt its own stage.start/stage.end marked `retry`, and only the last
      // attempt decides the turn. No retry on timeouts (E_RUNTIME_TIMEOUT /
      // E_RUNTIME_IDLE — a silent or over-limit runtime is not retried) and never
      // on a human's abort.
      const agentRetries = retryCountOf(nodeDef);
      const agentBackoffS = retryBackoffOf(nodeDef);
      let agentTurn = fromMemory;
      for (let agentAttempt = 0; ; agentAttempt++) {
        agentTurn = fromMemory;
        try {
          if (!agentTurn) agentTurn = await runAgentTurn({ rootDir, flowPath, flowRecord, fake, doc, runtime, runtimeBin, runtimePinned, runtimePinnedWasFlag, agentBin: agentBins && Object.hasOwn(agentBins, stage) ? String(agentBins[stage]) : null, quota, runtimeCalls, runParams, runId: id, runDir, stage, iteration, writer, creds, nodeDef, stageTimeoutS, prevArtifacts: prevArtifacts, recalled, nodeWith, forceFake });
        } catch (e) {
          // #72: a runtime that reached its own deadline without a plan is the step's
          // E_RUNTIME_NO_ARTIFACT (what it reports itself then), not a crash of the
          // orchestrator; judgeSubmit records it below. An interrupt and a crash rethrow.
          if (e && e.code === 'E_RUNTIME_NO_ARTIFACT' && !e.interrupted) {
            agentTurn = { res: { status: 'failed', submit: null, submitError: e, procLeft: null, aborted: null }, checksWritten: false, credentialValues: Object.values(creds.env), procLeft: null, aborted: null };
          } else if (e && ['E_RUNTIME_UNAVAILABLE', 'E_RUNTIME_AUTH', 'E_RUNTIME_QUOTA'].includes(e.code) && !e.interrupted) {
            // a gateway/runtime error that arrived as a thrown structured error is
            // the attempt's failure too — retry it like a missing-product failure.
            agentTurn = { res: { status: 'failed', submit: null, submitError: e, procLeft: null, aborted: null }, checksWritten: false, credentialValues: Object.values(creds.env), procLeft: null, aborted: null };
          } else {
            if (e && e.interrupted) { lock.release(); process.exit(130); }
            throw e;
          }
        }
        // What this attempt produced decides (same rule judgeSubmit applies): an
        // attempt that failed gets its own stage.end (with its error, marked
        // `retry` like a script node's #39) and the loop runs the node again; the
        // attempt that finally succeeds (or the last one) falls through to the
        // normal path below, which writes its stage.end once.
        const attemptRes = agentTurn.res;
        const attemptJudged = judgeSubmit({ res: attemptRes, checksWritten: agentTurn.checksWritten, id, stage, flowRecord });
        const attemptCode = attemptJudged.error?.code;
        const notRetried = ['E_RUNTIME_TIMEOUT', 'E_RUNTIME_IDLE', 'E_STAGE_ABORTED', 'E_STAGE_CRASHED'].includes(attemptCode);
        const willRetry = attemptJudged.status !== 'ok' && !agentTurn.aborted && !attemptRes?.crash && !notRetried && agentAttempt < agentRetries;
        if (!willRetry) break;
        writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload: { status: 'failed', submit: submitForEvent(attemptRes?.submit ?? null), tools: [], error: attemptJudged.error ?? null, retry: { attempt: agentAttempt + 1, of: agentRetries, next: agentAttempt + 2 } } });
        if (agentBackoffS > 0) await new Promise((r) => setTimeout(r, agentBackoffS * 1000));
        writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.start', payload: { inputs: [], contextSha256: contextSha, timeout_s: effectiveTimeoutS(nodeDef, stageTimeoutS), retry: agentAttempt + 2 } });
      }
      const res = agentTurn.res;
      // #37: an agent node's structured outputs (`{"outputs":{"plan":…}}`) are
      // published to the run like a script's outputs, so the next judge/script can
      // read `analyze.plan.kind` and `{{analyze.plan}}`.
      if (res.submit && res.submit.outputs && typeof res.submit.outputs === 'object') {
        ctxValues.set(`${stage}@${iteration}`, new Map(Object.entries(res.submit.outputs)));
      }
      const checksWritten = agentTurn.checksWritten;
      const credentialValues = agentTurn.credentialValues;
      const procLeft = agentTurn.procLeft;
      if (agentTurn.aborted && res.finallyTurn !== true) {
        const stoppedBy = { name: String(agentTurn.aborted.name), at: agentTurn.aborted.at ?? null };
        const error = structuredError({ code: 'E_STAGE_ABORTED', severity: 'block', locatable: false, path: `runs/${id}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'rerun-from-here', run_id: id, stage } });
        if (procLeft) writer.append(procLeft);
        writer.append({ run_id: id, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload: { status: 'failed', submit: null, tools: [], error, stoppedBy, reason: agentTurn.aborted.reason ?? '' } });
        writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'aborted', code: 'E_STAGE_ABORTED', stoppedBy } });
        writer.sync();
        writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'aborted', runStartedAt: runStart.ts, drift: driftAccepted });
        // Not a before-write refusal: the CLI prints an error for exactly that, and
        // this one is already on the run's own run.end.
        return { exitCode: 1, runId: id, error };
      }
      if (res.crash) {
        // Runner process died: exit 2, one stderr line, no error event (A5.8).
        writeWarnIfHalf(writer, runDir, id, stage);
        // A crash that also left processes behind is still a crash (no stage.end,
        // A5.8); the leftover is a warn, which A5.8 does not forbid.
        if (procLeft) writer.append(procLeft);
        writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'crashed', runStartedAt: runStart.ts, drift: driftAccepted });
        // Node lifecycle §2: a crash is told apart from a timeout by `code`, and
        // its one-line reason rides on `run.end` (no `stage.end` is invented, A5.8).
        const reason = res.stderr.trim().split('\n')[0] || 'runner crashed';
        writer.append({ run_id: id, stage, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'crashed', code: 'E_STAGE_CRASHED', reason } });
        const err = new Error(reason);
        // On a resumed step a crashing runner is the rerun's own failure (a block
        // error, rc=1), not the orchestrator's crash path: the command is `rerun`.
        err.exitCode = resume ? 1 : 2;
        throw err;
      }
      // Nothing a node says carries the value it was given: the Submit and the
      // tool list are scrubbed of this node's own credential values before they
      // are written (the ref `cred://<name>` is what stays).
      const scrubSubmit = (x) => redactValues(x, credentialValues);
      const judged = judgeSubmit({ res, checksWritten, id, stage, flowRecord });
      // #40: record this step's fingerprint so a later run can ask about it.
      let reuseFp = null;
      if (reuseEnabled(nodeDef)) reuseFp = fingerprint(stepParts({ rootDir, doc, node: nodeDef, flowRecord, nodeWith, contextSha, params: runParams, credentials: reuseCreds(), stageTimeoutS: effectiveTimeoutS(nodeDef, stageTimeoutS) }));
      // #35: a node's Submit may carry `memory_writes` (L1/L2). They become notes
      const memWrites = Array.isArray(res.submit?.memory_writes) ? res.submit.memory_writes.filter((w) => w && typeof w === 'object' && !Array.isArray(w)) : [];
      const memWritten = writeMemories({ rootDir, doc, stage, runId: id, iteration, writes: memWrites, clean: scrubSubmit });
      // #41: a write that names the note it came from (`supersedes_note`) replaces it:
      // the new note records the version it superseded, the old one records who read
      // it back. An id from another run is refused (only this run's own notes).
      const supersededNote = memWrites.find((w) => typeof w.supersedes_note === 'string' && w.supersedes_note)?.supersedes_note ?? null;
      if (supersededNote && supersededNote === memHit?.id) markSuperseded({ rootDir, id: supersededNote, by: memWritten[0]?.id ?? id, provenance: { run: id, stage, iteration, at: new Date().toISOString() } });
      if (res && typeof res === 'object' && res.submit && typeof res.submit === 'object') res.submit = scrubSubmit(res.submit);
      // #70: whatever a runtime echoed of this machine's provider key is masked too.
      if (res && typeof res === 'object') {
        res.submit = redactValues(res.submit, providerKeys);
        if (res.submitError) res.submitError = redactValues(res.submitError, providerKeys);
        // #72 (员工一号): a runtime that answered "I could not write it" and exited 0 is
        // told apart, in the record, from one that ignored the prompt — one field, on
        // the step's own error: `note: 'no-write'`.
        if (res.submitError?.fix?.refused_by_runtime === true) res.submitError.fix.note = 'no-write';
      }
      // Node lifecycle §7: the stage's tool-call list rides on `stage.end` as
      // `payload.tools` — always present, `[]` when the Submit named none, cut and
      // masked by src/tools.js before anything reaches the event stream.
      writer.append({
        run_id: id,
        stage,
        iteration,
        actor: { kind: 'orchestrator', name: 'forge' },
        type: 'stage.end',
        payload: { status: judged.status, submit: submitForEvent(res.submit), tools: toolList(res.submit), ...(reuseFp ? { fingerprint: reuseFp } : {}), memory: { read: recalled.map((m) => m.id), written: memWritten.map((m) => ({ id: m.id, layer: m.layer, scope: m.scope })), ...(memHit ? { hit: { id: memHit.id, from_run: memHit.from_run, from_stage: memHit.from_stage, allowed_host: memHit.plan.allowed_host } } : memHitWhy && memCfg && memCfg.outputs.includes(PLAN_OUTPUT) ? { no_hit: memHitWhy } : {}) }, ...(judged.error ? { error: judged.error } : {}) },
      });
      // Node lifecycle §4: a node that returned but left live processes in its
      // group did not exit cleanly. Warn only; rc and the stage result stand.
      if (procLeft) writer.append(procLeft);
      ctxChain.set(stage, Array.isArray(res.submit?.artifacts) ? res.submit.artifacts.filter((a) => a && typeof a.path === 'string').map((a) => a.path) : []);
      const out = graph.out.get(stage) ?? [];
      const taken = pickEdge(out, judged.status, res.submit?.status);
      if (taken) taken.edge = taken.raw;
      if (!taken) {
        // A dead end: a failed stage with nowhere to go ends the run like any
        // other failure; an ok stage stops the walk.
        if (judged.status !== 'ok') {
          writeWarnIfHalf(writer, runDir, id, stage);
          const __ = await maybeFinally();
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: endCode(judged.error, res.submit), stage, ...(__.errors.length ? { finallyErrors: __.errors } : {}) } });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error: judged.error };
        }
        // The old bare stage list has no edges: it moves on in file order.
        const next = graph.linear ? graph.nodes[graph.nodes.indexOf(stage) + 1] : null;
        if (next == null) break;
        pending = null;
        cursor = next;
        continue;
      }
      if (taken.backEdge) {
        const loopId = taken.edge.id ?? `${taken.edge.from}->${taken.edge.to}`;
        const used = gotoCount.get(loopId) ?? 0;
        const limit = Number.isInteger(taken.edge.max_iterations) && taken.edge.max_iterations > 0 ? taken.edge.max_iterations : null;
        if (limit == null) {
          // The validator refuses a back edge without a positive bound (E_CYCLE), so
          // `run` never sees one on its own. A rerun with `--accept-flow-change` can:
          // the edit may have left the flow as a shape that no longer walks (员工一号
          // 09b72e0f). That is an edge with no bound at all, not a bound that ran out:
          // `loopId` repeats the edge's own declared id — or stays `null` when the
          // edge has none; a synthesized `from->to` would read as a real loop. And
          // `iterations` = the goto count the walk really made through this edge.
          const edgeId = taken.edge.id ?? null;
          const edgePath = edgeId ?? `${taken.edge.from}->${taken.edge.to}`;
          const err = structuredError({ code: 'E_LIMIT_UNBOUNDED', severity: 'block', locatable: false, path: `flows/${flowRecord}#${edgePath}`, ids: [taken.edge.from, taken.edge.to], fix: { action: 'raise-limit-or-fix-loop', loop_id: edgeId, max_iterations: null } });
          writeWarnIfHalf(writer, runDir, id, stage);
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'failed', code: err.code, loopId: edgeId, from: taken.edge.from, to: taken.edge.to, iterations: used, fix: err.fix } });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error: err };
        }
        if (used + 1 > limit) {
          // The bound is spent: no goto, no stage.start/stage.end of a further
          // turn (314920dc / ab343c38). `on_exhausted` turns it into an ok end
          // with one info log; without it the run ends failed, rc=1.
          if (taken.edge.on_exhausted) {
            writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'log', payload: { severity: 'info', kind: 'loop-exhausted', loopId, iterations: used, onExhausted: String(taken.edge.on_exhausted) } });
            break;
          }
          const err = structuredError({
            code: 'E_LIMIT_UNBOUNDED',
            severity: 'block',
            locatable: false,
            path: `flows/${flowRecord}#${loopId}`,
            ids: [taken.edge.from, taken.edge.to],
            fix: { action: 'raise-limit-or-fix-loop', loop_id: loopId, max_iterations: limit },
          });
          writeWarnIfHalf(writer, runDir, id, stage);
          writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: judgeRunEndFailed(err, used) });
          writer.sync();
          writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'failed', runStartedAt: runStart.ts, drift: driftAccepted });
          return { exitCode: 1, runId: id, error: err };
        }
        const gotoNo = used + 1;
        gotoCount.set(loopId, gotoNo);
        const checkResultId = checkResultIdOf(res.submit);
        const edgePayload = { from: taken.edge.from, to: taken.edge.to, on: taken.edge.on ?? null, ...(Number.isInteger(taken.edge.max_iterations) ? { max_iterations: taken.edge.max_iterations } : {}), ...(taken.edge.on_exhausted ? { on_exhausted: taken.edge.on_exhausted } : {}), ...(taken.edge.id ? { id: taken.edge.id } : {}) };
        writer.append({
          run_id: id,
          stage,
          iteration,
          actor: { kind: 'orchestrator', name: 'forge' },
          type: 'flow.goto',
          payload: { from: taken.edge.from, to: taken.edge.to, iteration: gotoNo, loopId, edge: edgePayload, ...(checkResultId ? { checkResultId } : {}) },
        });
        pending = taken.edge;
        pending.loopNo = gotoNo;
        cursor = taken.edge.to;
        continue;
      }
      // A plain edge: a failed stage that has somewhere to go keeps its
      // `failed` stage.end as recorded and the walk continues. An `on: always`
      // edge is taken by the walk only when nothing else matched; a node with
      // `finally: true` also runs on the way out through `runFinally` above.
      pending = taken.edge;
      cursor = taken.edge.to;
    }
    writeWarnIfHalf(writer, runDir, id, null);
    const __ = await maybeFinally();
    writer.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'run.end', payload: { status: 'ok', ...(__.errors.length ? { finallyErrors: __.errors } : {}), ...reuseSummary(reuses) } });
    writer.sync();
    writeManifest(runDir, { runId: id, flowPath, flowRecord, blocks, status: 'ok', runStartedAt: runStart.ts, drift: driftAccepted });

    return { exitCode: 0, runId: id };
  } catch (e) {
    // Node lifecycle §5: the writer refused because the event file changed under it
    // (a node reached the live log through `..`). Not a crash — say what happened
    // and stop; the bytes written from outside stay in the file as garbage.
    if (e && e.code === 'E_EVENT_SEQ_GAP') return { exitCode: 1, runId: id, error: e };
    throw e;
  } finally {
    writer.close();
    if (writer.repairedPartial) {
      // The repair happened before any event of this run was appended; record
      // it as a warn so the truncation is visible (A5.9).
      const w = new EventWriter(runDir, readEvents(path.join(runDir, 'events.jsonl')).events).open();
      try {
        w.append({ run_id: id, stage: null, actor: { kind: 'orchestrator', name: 'forge' }, type: 'log', payload: { severity: 'warn', message: 'trailing partial line truncated before append' } });
        w.sync();
      } finally {
        w.close();
      }
    }
    lock.release();
    // #43 ②: the flow hold comes off on EVERY way out — ok, failed, aborted, a
    // crash, an interrupt — not only the success path (员工一号 e7f35c67: a failed
    // run left its file behind, so a directory listing showed a run that was over).
    flowLock?.release?.();
  }
}

// The walk over a flow's edges (#流水线:#10). `doc` is the parsed flow; a flow
// given as a bare stage list (the old form) has no edges and is a chain.
// Back edges come from the validator's own rule (`backEdgesOfScc`, 第 13 条),
// so a goto is written exactly on the loops the validator let through, one
// counter per `loopId` (第 15 条).
export function buildGraph(doc, stages) {
  const nodes = Array.isArray(doc?.nodes) && doc.nodes.length ? doc.nodes.map((n) => n.id) : stages;
  const rawEdges = Array.isArray(doc?.edges) ? doc.edges.filter((e) => e && nodes.includes(e.from) && nodes.includes(e.to)) : [];
  const edges = rawEdges.map((e, index) => ({ index, from: e.from, to: e.to, raw: e }));
  const back = new Set();
  for (const scc of stronglyConnectedIds(nodes, edges)) {
    const members = new Set(scc);
    const selfLoop = edges.some((e) => e.from === e.to && members.has(e.from));
    if (scc.length < 2 && !selfLoop) continue;
    const loopEdges = edges.filter((e) => members.has(e.from) && members.has(e.to));
    const { back: found } = backEdgesOfScc(scc, loopEdges);
    for (const b of found) back.add(b.raw);
  }
  const out = new Map(nodes.map((id) => [id, []]));
  for (const e of rawEdges) {
    if (back.has(e)) e.__back = true; // a local mark on this parsed doc, never written out
    out.get(e.from).push(e);
  }
  // The flow's own entry when it has one; otherwise the first node in file order
  // that nothing points at (the old chain form has no `entry`).
  const entry = typeof doc?.entry === 'string' && out.has(doc.entry) ? doc.entry : nodes.find((id) => !rawEdges.some((e) => e.to === id)) ?? nodes[0];
  // The two counters live in `runLinear`, one per run (4196b43d): a goto's
  // number and a stage's entry number are different facts and never derive
  // from each other.
  return { nodes, out, entry, back, linear: rawEdges.length === 0 };
}

// Edge choice: a plain edge (no `on`) carries a stage that finished ok; an
// `on` edge carries the submit statuses it names. Among equals the file order
// wins, so the same flow always takes the same path.
// The agent executor path for one node turn: the shared wrapper around the fake
// runner / real runtime (its check file and hash, the abort watch, the SIGINT
// handling). The walk calls it for a normal node with `nodeDef`; a finally turn
// (#39) calls it with `finallyTurn: true`, which marks the stage.end and returns
// the result without touching cursor, goto counters or the credential scrubber.
// startStageStart: the walk writes the stage.start itself (inputs/context/pipeline);
// a finally turn asks this wrapper to write it (one run, one turn, no edges).
// #37: an agent node's block may name its executor (`runtime.runner: opencode`).
// Such a node runs the runtime path by default — the template's `digest` agent has
// its own executor — and `--runtime <stage>` can still name one node of a flow that
// names none (the design-stage flow in fixtures).
// The block's declared structured outputs (`plan: {type: json}`). A node's Submit
// must carry them; the canvas runner has no products and states their SHAPE,
// never an empty value (#48, 员工一号 0e151042).
function structuredDeclaredOutputs(rootDir, doc, stage) {
  const node = doc?.nodes?.find((n) => n.id === stage);
  if (!node || isPlainNode(node) || node.type) return [];
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(node.uses ?? ''));
  if (!m) return [];
  try {
    const b = parseYaml(fs.readFileSync(path.join(rootDir, 'blocks', m[1], `v${m[2]}.yaml`), 'utf8'));
    return Object.entries(b?.outputs ?? {}).filter(([, v]) => v?.type === 'json').map(([k]) => k);
  } catch {
    return [];
  }
}

// #123 (shangxinha: 「不要考虑 fake 调用，应该保证全链路的 agent 节点真实执行」):
// an AGENT node is a real-executor node unless the run itself is a demo run
// (`forceFake`) or the node / block / spec explicitly names the `fake` executor.
// #79 (员工一号's live run): a node whose AGENT names a program is a real-executor
// node even when nobody passed `--runtime` — image-prompt's block has no `runtime`, its
// agent spec says `runtime.runner: opencode`, and the node fell to the fake runner: its
// `prompt: text` never existed and the next node stopped (E_UNBOUND_INPUT: draw#with).
// What changed (#123): an agent spec's `model.provider: fake` (a template/fixture
// value — every agents/*.yaml started that way) NO LONGER sends a node to the fake
// runner. A real deployment must not silently fake an agent node: only an explicit
// `runtime.runner: fake` / `runtime.executor: fake` (or a demo run) keeps the fake
// runner. A real executor name (claude-code / opencode / codex) in node, block or
// spec — or no executor at all (platform default) — runs the real path.
function nodeRunsRuntime(nodeDef, doc, rootDir, stage) {
  if (!nodeDef || isPlainNode(nodeDef) || nodeDef.type) return false;
  const fromNode = nodeDef.runtime && (nodeDef.runtime.executor !== undefined || typeof nodeDef.runtime.runner === 'string');
  if (fromNode) return (nodeDef.runtime.executor ?? nodeDef.runtime.runner) !== 'fake';
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(nodeDef.uses ?? ''));
  if (!m) return true; // an agent node with no block ref: platform default executor, still real
  try {
    const block = parseYaml(fs.readFileSync(path.join(rootDir, 'blocks', m[1], `v${m[2]}.yaml`), 'utf8'));
    if (block?.runtime && (block.runtime.executor !== undefined || typeof block.runtime.runner === 'string')) return (block.runtime.executor ?? block.runtime.runner) !== 'fake';
    const am = /^([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(block?.agent ?? ''));
    if (!am) return true;
    const spec = parseYaml(fs.readFileSync(path.join(rootDir, 'agents', `${am[1]}.yaml`), 'utf8'));
    const rt = spec?.runtime;
    const ex = rt && (rt.executor ?? rt.runner);
    if (typeof ex === 'string') return ex !== 'fake'; // explicit: only 'fake' is not real
    return true; // no executor named anywhere: platform default — a real executor
  } catch {
    return true;
  }
}

async function runAgentTurn({ rootDir, flowPath, flowRecord, fake, doc, runtime, runtimeBin, runtimePinned, runtimePinnedWasFlag, agentBin = null, quota, stageCount, runtimeCalls, runParams, runId, runDir, stage, iteration, writer, creds, nodeDef, stageTimeoutS, startStageStart = false, recalled = [], nodeWith = null, forceFake = false }) {
      if (startStageStart) {
        writer.append({ run_id: runId, stage, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.start', payload: { inputs: [], contextSha256: writeContext(runDir, stage, iteration, { runId, stage, iteration, prevArtifacts: [], finally: true }), timeout_s: effectiveTimeoutS(nodeDef, stageTimeoutS), finally: true } });
      }
      const checksFile = path.join(runDir, 'checks.lock');
      fs.writeFileSync(checksFile, CHECKER_CONTENT);
      const checksShaBefore = sha256Hex(fs.readFileSync(checksFile));
      const credentialValues = Object.values(creds.env);
      let res;
      const abortWatch = {};
      // Both executors kill the node's group when the request lands (§3: the
      // human's abort reaches the node), then report; the stage.end below is
      // the abort, whatever the node managed to say.
      const abortSeen = watchAbort(runDir, abortWatch);
      abortSeen.then((a) => {
        if (!a) return;
        abortWatch.request = a;
        abortWatch.kill?.();
      });
      // #91 (shangxinha「要」): the canvas's 演示 run is THE FAKE EXECUTOR through and
      // through — every agent node included, whatever its agent spec or a per-node pin
      // says. #79's "an agent that names a program runs it" stays for a real run and
      // for the CLI (`forceFake` is only passed by the canvas demo path).
      const pinnedHere = Boolean(agentBin) && !forceFake;
      // #123b: a node that carries no block/uses (the old bare-stage shape, e.g.
      // `flows/main.yaml` without --flow or a fixture with no blocks) has no agent
      // spec to judge; it stays on the fake runner unless a pin/runtime names a
      // program. Only a REAL agent node (uses: block:…, or a runtime on the node)
      // is forced onto the real path by #123.
      const agentNode = Boolean(nodeDef && !isPlainNode(nodeDef) && !nodeDef.type && (nodeDef.uses || nodeDef.runtime));
      const runsRuntime = !forceFake && (pinnedHere || (runtime?.stage === stage) || (runtime?.stage !== stage && agentNode && nodeRunsRuntime(nodeDef, doc, rootDir, stage)));
      if (runsRuntime && runtimeCalls + 1 <= quota) {
        runtimeCalls += 1;
        const rt = runtime?.stage === stage
          ? (runtimePinned ? { ...runtime, bin: runtimePinnedWasFlag ? runtimeBin : (runtime?.bin && runtime.bin !== 'opencode' ? runtime.bin : null), pinned: true } : runtime)
          : agentBin ? { stage, bin: agentBin, pinned: true }
          : { stage, bin: process.env.FORGE_RUNTIME_BIN || null, pinned: Boolean(process.env.FORGE_RUNTIME_BIN) };
        res = await invokeRuntime({ runtime: rt, params: runParams, rootDir, doc, runDir, stage, iteration, prevSeqs: writer.nextSeq - 1, runId, abortWatch, credentialEnv: creds.env, nodeWith, recalled, stageTimeoutS });
      } else if (runtime?.stage === stage) {
        abortWatch.now();
        await abortSeen;
        // Over the cap: stop here instead of calling the runtime again.
        res = { submit: null, submitError: structuredError({ code: 'E_RUNTIME_QUOTA', severity: 'block', locatable: false, path: `runs/${runId}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'stop; raise --max-runtime-calls only deliberately', used: runtimeCalls, limit: quota } }) };
      } else {
        res = await invokeRunner({ rootDir, flowPath, fake, runDir, stage, iteration, prevSeqs: writer.nextSeq - 1, runId, checksFile, timeoutS: effectiveTimeoutS(nodeDef, stageTimeoutS) ?? DEFAULT_STAGE_TIMEOUT_S, abortWatch, credentialEnv: creds.env, doc });
      }
      // #70: this machine's own provider for the node (if any) leaves with the step:
      // a codex temporary CODEX_HOME would otherwise still hold the key on disk.
      res.providerCleanup?.();
      abortWatch.now();
      await abortSeen;
      const aborted = abortWatch.request ?? readAbort(runDir);
      if (aborted) res.aborted = aborted;
      if (res.interrupted) {
        // The orchestrator got SIGINT/SIGTERM: the node's group is dead, and this
        // process writes no further event for the run (§3). No stage.end, no
        // run.end, no abort record; the next `forge rerun` refuses until the
        // half-finished run is dealt with (E_RUN_IN_PROGRESS, as for any run
        // without run.end).
        writer.close();
        throw Object.assign(new Error('interrupted'), { interrupted: true });
      }
      let checksShaAfter = sha256Hex(fs.readFileSync(checksFile));
      const checksWritten = checksShaAfter !== checksShaBefore;
      if (checksWritten) {
        // The wall must refuse the write, not merely report it afterwards: put the
        // checker file back exactly as it was (E_PERMISSION_GAP is still recorded).
        fs.writeFileSync(checksFile, CHECKER_CONTENT);
        checksShaAfter = sha256Hex(fs.readFileSync(checksFile));
      }
      const procLeft = procLeftEvent({ runId, stage, iteration, pids: res.procLeft?.pids, waitedMs: res.procLeft?.waitedMs });
      if (res.submitError && !res.submit) res.submitError = res.submitError;
      return { res, checksWritten, credentialValues, procLeft, aborted: res.aborted ?? null };
}

function edgeMatches(e, status, submitStatus) {
  // `on: always` (#39): any turn passes, and pickEdge takes it only after every
  // pass/fail edge has been tried, so it is a fall-through, not a forced exit.
  if (e.on && typeof e.on === 'object' && (e.on.always === true || e.on.status === 'always')) return true;
  if (!e.on || typeof e.on !== 'object') return status === 'ok';
  if (e.on.status === 'pass') return status === 'ok' && submitStatus === 'ok';
  if (e.on.status === 'fail') return status === 'failed' && submitStatus === 'failed';
  if (e.on.status === 'error') return status === 'failed' && submitStatus !== 'failed';
  // #121 (shangxinha: 「有没有更通用的解决办法」的第三层): an optional `on: {after: <status>}`
  // edge continues the flow regardless of how the node ended — e.g. a failed
  // `review` must not block `test`: `{from: review, to: test, on: {after: fail}}`.
  if (typeof e.on.after === 'string' && e.on.after) {
    if (e.on.after === 'fail') return status === 'failed';
    if (e.on.after === 'error') return status === 'failed';
    if (e.on.after === 'pass') return status === 'ok';
    return false;
  }
  return false;
}

export function pickEdge(out, status, submitStatus) {
  const alwaysEdge = (e) => (e.on && typeof e.on === 'object' && (e.on.always === true || e.on.status === 'always')) || e.always === true;
  const matches = out.filter((e) => edgeMatches(e, status, submitStatus))
    .sort((a, b) => Number(alwaysEdge(a)) - Number(alwaysEdge(b)));
  const conditional = matches.find((e) => e.on && typeof e.on === 'object');
  const edge = conditional ?? matches[0];
  return edge ? { edge, raw: edge, backEdge: edge.__back === true } : null;
}

// ---- retry / finally (#流水线:#39) -------------------------------------------
// `retry: {count, backoff_s?}` on a node: how many more attempts a FAILED turn
// gets (0..10). A timeout (E_RUNTIME_TIMEOUT) and a human's abort are not retried.
// 0 when unset; anything the validator would refuse is not honoured at run time
// either (a count above 10 is clamped, a non-integer is no retry at all).
export function retryCountOf(node) {
  const n = node?.retry?.count;
  return Number.isInteger(n) && n >= 0 && n <= 10 ? n : 0;
}
export function retryBackoffOf(node) {
  const n = node?.retry?.backoff_s;
  return Number.isInteger(n) && n > 0 ? Math.min(n, 300) : 0;
}

// A node that runs on the way out, whatever happened: the node itself says
// `finally: true`, or an edge makes it the target of `on: always`.
function isFinallyNode(node) {
  return node?.finally === true;
}
export function finallyNodesOut(doc) {
  const nodes = new Map((doc?.nodes ?? []).map((n) => [n.id, n]));
  const out = new Set();
  for (const n of doc?.nodes ?? []) if (n?.finally === true && !n.uses && n.type !== 'pipeline') out.add(n.id);
  for (const e of doc?.edges ?? []) {
    const on = e?.on;
    if (on && (on.always === true || on.status === 'always') && nodes.has(e.to) && e.from !== e.to) out.add(e.to);
  }
  return [...out];
}

// Run the flow's finally nodes, once each, in file order. Each gets its own
// ordinary turn (`stage.start` with `payload.finally: true`, one run, one turn)
// through the same executors every other node uses. Their own failure is recorded
// on their stage.end and reported as `finallyErrors` on the run's end; it never
// changes the run's status (a finally fixes things up, it is not the product).
async function runFinally({ doc, flowPath, flowRecord, rootDir, runDir, id, writer, done, lock, runStart, providerKeys = null, forceFake = false }) {
  providerKeys ??= providerNodeIds(rootDir).map((n) => readProvider(rootDir, n)?.key).filter((k) => typeof k === 'string' && k.length > 0);
  const errors = [];
  const fake = process.env.FORGE_FAKE ?? null;
  for (const stageId of finallyNodesOut(doc)) {
    if (done.has(stageId)) continue;
    done.add(stageId);
    const nodeDef = (doc?.nodes ?? []).find((n) => n.id === stageId) ?? {};
    if (!isFinallyNode(nodeDef)) continue; // only `finally: true` nodes run on the way out
    if (readAbort(runDir)) break; // a person stopped the run: nothing runs after it (§3)
    const iteration = 1;
    const creds = resolveNodeEnv({ rootDir, doc, stage: stageId });
    let res;
    try {
      if (isPlainNode(nodeDef) || nodeDef.type === 'call' || nodeDef.type === 'pipeline') {
        // The node wrote its own stage.start if the run already reached it (a
        // finally that is also a normal edge target was walked); otherwise the
        // turn on the way out opens its own, marked `finally`.
        const already = readEvents(path.join(runDir, 'events.jsonl')).events.some((e) => e.type === 'stage.start' && e.stage === stageId && e.iteration === iteration);
        if (!already) {
          const contextSha = writeContext(runDir, stageId, iteration, { runId: id, stage: stageId, iteration, prevArtifacts: [], finally: true });
          writer.append({ run_id: id, stage: stageId, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.start', payload: { inputs: [], contextSha256: contextSha, timeout_s: effectiveTimeoutS(nodeDef, null), finally: true } });
        }
        if (isPlainNode(nodeDef)) {
          const cmdDef = typeof nodeDef.run === 'string' ? { ...nodeDef, run: expandParams(nodeDef.run, {}) } : nodeDef;
          res = await runPlainNode({ node: cmdDef, kind: nodeDef.type, rootDir, runDir, stage: stageId, iteration, withValues: {}, values: new Map(), stageTimeoutS: effectiveTimeoutS(nodeDef, null) ?? DEFAULT_STAGE_TIMEOUT_S });
        } else if (nodeDef.type === 'call') {
          const cres = await runCallNode({ node: nodeDef, rootDir, runDir, stage: stageId, iteration, inputs: {}, credentialEnv: creds.error ? {} : creds.env, values: new Map(), callValues: new Map(), stageTimeoutS: effectiveTimeoutS(nodeDef, null), connection: connectionOf({ rootDir, flowEnv: process.env }) });
          res = { status: cres.status, submit: cres.submit, error: cres.error ?? null };
        } else {
          res = await runSubPipeline({ node: nodeDef, parentRun: id, stage: stageId, iteration, rootDir, runDir, childParams: {} });
        }
        writer.append({ run_id: id, stage: stageId, iteration, actor: { kind: 'orchestrator', name: 'forge' }, type: 'stage.end', payload: { status: res.status, submit: res.submit ?? null, tools: [], finally: true, ...(res.error ? { error: res.error } : {}) } });
      } else {
        // An agent node goes through the flow's own executor path (its check file,
        // its abort watch, its tool list); the turn is marked `finally` so no edge
        // is taken from it.
        const executorRuntime = process.env.FORGE_RUNTIME_BIN ? { stage: stageId, bin: process.env.FORGE_RUNTIME_BIN, pinned: true } : null;
        const turn = await runAgentTurn({ rootDir, flowPath, flowRecord, fake, doc, runtime: executorRuntime, runtimePinned: Boolean(process.env.FORGE_RUNTIME_BIN), runtimePinnedWasFlag: false, quota: 1, runtimeCalls: 0, runParams: {}, runId: id, runDir, stage: stageId, iteration, writer, creds, nodeDef, stageTimeoutS: null, startStageStart: true, recalled: [], forceFake });
        res = turn.res;
        res.submit = redactValues(res.submit, providerKeys);
      }
    } catch (e) {
      if (e && e.interrupted) { lock.release(); process.exit(130); }
      res = { status: 'failed', submit: null, error: { code: 'E_FINALLY_FAILED', message: String(e?.message ?? e) } };
    }
    if (res.aborted) break;
    if (res.status !== 'ok') errors.push({ stage: stageId, code: res.error?.code ?? 'E_FINALLY_FAILED' });
  }
  return { errors };
}

// `run.end` is the one place a run ends, failed or not (69c94449). A plain
// stage failure keeps the shape it had before; an exhausted loop carries the
// loop's fields so the failure points at the counter that ran out. `iterations`
// is the number of gotos actually written (== max when the bound is spent),
// never `max` read back from the fix block (see `judgeSubmit` below).
export function judgeRunEndFailed(error, used) {
  if (error?.code === 'E_LIMIT_UNBOUNDED') {
    return { status: 'failed', code: error.code, loopId: error.fix.loop_id, from: error.ids[0], to: error.ids[1], iterations: used, fix: error.fix };
  }
  return { status: 'failed' };
}

// ---- sub-pipeline node (#流水线:#36) ----------------------------------------
// A `type: pipeline` node starts a separate run of another flow in this project.
// The child is its own run: its own run dir, events, chain and manifest; the only
// link back is `run.start.payload.parent`. `wait: blocking` holds the parent until
// the child ends; `wait: async` returns at once and the parent's run.end never
// means the child succeeded (the records page shows it as still running).

const PIPELINE_TIMEOUT_4294967 = 4294967; // setTimeout's own ceiling (ms)

// The child flow path as the project records it (relative, `/` separators).
export function pipelineRecordPath(pipeline, rootDir) {
  if (typeof pipeline !== 'string' || !pipeline.trim()) return null;
  return recordFlowPath(path.resolve(rootDir, pipeline), rootDir);
}

// sha256 of the child flow's bytes right now: "the version at the moment of the call".
export function pipelineSha(pipeline, rootDir) {
  if (typeof pipeline !== 'string' || !pipeline.trim()) return null;
  const f = path.resolve(rootDir, pipeline);
  return fs.existsSync(f) ? sha256Hex(fs.readFileSync(f)) : null;
}

// `with:` maps a param of the child flow to a value: `{{params.x}}` (the parent's
// param) is expanded first, a whole `{{node.output}}` reference takes the value the
// parent run already produced, anything else is a literal. Values stay literal.
function pipelineChildParams(node, { produced, stage, flowParams }) {
  const out = {};
  const withObj = node?.with && typeof node.with === 'object' && !Array.isArray(node.with) ? node.with : {};
  for (const [k, v] of Object.entries(withObj)) {
    if (typeof v === 'string') {
      const t = expandParams(v, flowParams);
      out[k] = resolveValueTemplate(t, { produced, stage });
    } else out[k] = v;
  }
  return out;
}

// Task-DAG pipeline node (#流水线, shangxinha 2026-12-20: 「有联系的流水线之间如何规划
// 任务串行调度约束，无关联任务保持并行」). Each task of a validated plan (task-dag.js)
// is one child run, named `<parent>-<stage>-<taskId>`. A task is started when every
// task in its `deps` ended ok; at most `tasks_max` tasks run at once, so independent
// tasks overlap and ordered ones follow each other. A failed task blocks only its
// dependents (they are reported `blocked`, no child run is started for them).
async function runTaskDag({ stage, nodeDef, plan, parentRun, iteration, rootDir, runDir, runParams, writeWarnIfHalf, writer, id }) {
  const max = tasksMaxOf(nodeDef);
  const taskIds = plan.order;
  const started = Date.now();
  const results = {}; // id -> {id, domain, flow, status, run_id?, code?, error?, deps}
  const depsLeft = new Map(taskIds.map((t) => [t, new Set(plan.deps[t])]));
  const blocked = new Set();
  const startedSet = new Set(); // a task starts once
  const markBlocked = (t, by) => {
    for (const d of taskIds) {
      if (depsLeft.get(d)?.has(t)) {
        depsLeft.get(d).delete(t);
        if (!blocked.has(d)) { blocked.add(d); results[d] = { id: d, domain: plan.tasks[d].domain ?? null, flow: null, status: 'blocked', blocked_by: by, deps: plan.deps[d] }; markBlocked(d, by); }
      }
    }
  };
  let running = 0;
  let wake = null;
  const kick = () => { if (wake) { const w = wake; wake = null; w(); } };
  const startOne = async (tid) => {
    // one worker per task id: the pump runs it once (a duplicate start would race
    // two children for the same run id)
    const task = plan.tasks[tid];
    const flow = flowOfTask(task, rootDir, fs, path) ?? '';
    const childNode = { pipeline: flow, ...(task.version ? { version: task.version } : {}) };
    // child params: the task's own params (a domain task gets `task` / `request`);
    // a string value may carry the parent's {{params.x}} and {{node.output}} refs.
    const rawParams = taskParams(task);
    const childParams = {};
    for (const [k, v] of Object.entries(rawParams)) {
      childParams[k] = typeof v === 'string' ? expandParams(v, runParams) : v;
    }
    writeWarnIfHalf(writer, runDir, id, `${stage}-${tid}`);
    let res = null;
    try {
      res = await runSubPipeline({ node: childNode, parentRun, stage, iteration, rootDir, runDir, childParams, childId: `${parentRun}-${stage}-${iteration}-${tid}`, task: tid });
    } catch (e) {
      res = { status: 'failed', submit: null, error: { code: 'E_SUBPIPELINE_FAILED', message: String(e?.message ?? e) } };
    }
    const sp = res?.submit?.outputs?.sub_pipeline ?? null;
    const status = sp?.status ?? res.status;
    results[tid] = { id: tid, domain: task.domain ?? null, flow, status, ...(sp?.run_id ? { run_id: sp.run_id } : {}), ...(sp?.code ? { code: sp.code } : {}), deps: plan.deps[tid] };
    if (status !== 'ok') markBlocked(tid, tid);
    else for (const d of taskIds) depsLeft.get(d)?.delete(tid);
  };
  await new Promise((resolve) => {
    const pump = () => {
      if (readAbort(runDir)) { kick(); return; }
      for (const tid of taskIds) {
        if (running >= max) break;
        if (startedSet.has(tid) || results[tid] || blocked.has(tid)) continue;
        if (depsLeft.get(tid).size) continue;
        startedSet.add(tid);
        running += 1;
        const done = () => { running -= 1; pump(); };
        // startOne never rejects (a child failure is a status, not a throw); the task
        // is recorded when its child ends and the pump runs again.
Promise.resolve(startOne(tid)).then(done, (e) => { results[tid] = { id: tid, domain: plan.tasks[tid].domain ?? null, flow: null, status: 'failed', error: String(e?.message ?? e), deps: plan.deps[tid] }; markBlocked(tid, tid); done(); });

      }
      if (Object.keys(results).length === taskIds.length && running === 0) { resolve(); return; }
      if (running === 0) { resolve(); return; } // nothing can start: abort or deadlock guard
      wake = pump;
    };
    pump();
  });
  const list = taskIds.map((tid) => results[tid] ?? { id: tid, domain: plan.tasks[tid].domain ?? null, flow: null, status: 'pending', deps: plan.deps[tid] });
  const okN = list.filter((r) => r.status === 'ok').length;
  const failedN = list.filter((r) => r.status !== 'ok' && r.status !== 'blocked').length;
  const blockedN = list.filter((r) => r.status === 'blocked').length;
  const failed = failedN + blockedN;
  const summary = `tasks ${stage}: ${okN}/${list.length} ok` + (failedN ? `, ${failedN} failed` : '') + (blockedN ? `, ${blockedN} blocked` : '');
  const firstFail = list.find((r) => r.status !== 'ok' && r.status !== 'blocked');
  return {
    status: failed ? 'failed' : 'ok',
    error: failed ? structuredError({ code: 'E_TASKS_FAILED', severity: 'block', locatable: false, path: `runs/${id}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'one or more tasks failed; their dependents are blocked', tasks: list.filter((r) => r.status !== 'ok').map((r) => ({ id: r.id, status: r.status, code: r.code ?? null })), failed: firstFail?.id ?? null } }) : null,
    submit: { v: 1, status: failed ? 'failed' : 'ok', artifacts: [], summary, evidence: [{ check: 'tasks', cmd: taskIds.join(' '), exit: failed ? 1 : 0, ms: Date.now() - started }], outputs: { sub_pipeline: { tasks: list, ok: okN, failed: failedN, blocked: blockedN, max } } },
  };
}

// Run one child run to completion (blocking) or start it and detach (async).
// Returns { status, submit, error? } in the same shape every other node ends with.
async function runSubPipeline({ node, parentRun, stage, iteration, rootDir, runDir, childParams, childId: givenChildId = null, task = null }) {
  const sub = { status: 'failed', submit: null, ctrl: null, child: null };
  const pipeline = node?.pipeline;
  const where = `nodes.${stage}`;
  const done = (error) => ({ status: 'failed', error, submit: { v: 1, status: 'failed', artifacts: [], summary: `sub-pipeline ${task ? `${stage} task ${task}` : stage}: ${error.code}`, evidence: [{ check: 'pipeline', cmd: String(pipeline ?? ''), exit: 1 }] } });
  if (typeof pipeline !== 'string' || !pipeline.trim()) return done(structuredError({ code: 'E_SUBPIPELINE_NOT_FOUND', severity: 'block', locatable: false, path: `${where}.pipeline`, ids: [stage], fix: { action: 'name the child flow: `pipeline: flows/<name>.yaml`' } }));
  const childAbs = path.resolve(rootDir, pipeline);
  const rec = recordFlowPath(childAbs, rootDir);
  if (rec === null || !fs.existsSync(childAbs)) return done(structuredError({ code: 'E_SUBPIPELINE_NOT_FOUND', severity: 'block', locatable: false, path: `${where}.pipeline`, ids: [stage], fix: { action: 'the child flow must exist inside this project', pipeline, rootDir } }));
  // `version: sha256:<hex>` names the bytes this call is meant for. There is no
  // history store: a mismatch (or an unreadable child) is refused before any run.
  if (typeof node.version === 'string') {
    const want = /^sha256:([0-9a-f]{64})$/.exec(node.version);
    if (!want) return done(structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: `${where}.version`, ids: [stage], fix: { action: 'version is `sha256:<64 hex>`', got: node.version } }));
    if (pipelineSha(pipeline, rootDir) !== want[1]) return done(structuredError({ code: 'E_FLOW_VERSION_MISMATCH', severity: 'block', locatable: false, path: `${where}.version`, ids: [stage], fix: { action: 'no history store: a version pin can only match the flow as it is now', pipeline: rec, wanted: node.version, actual: `sha256:${pipelineSha(pipeline, rootDir) ?? ''}` } }));
  }
  // The child names a run after the parent's (`<parent>-<stage>-<turn>`); a run
  // already ended under that id would refuse the start, so it gets the next free
  // number of the same shape. A run still live under it is not ours to touch.
  let childId = givenChildId ?? `${parentRun}-${stage}-${iteration}`;
  // #124: a child run dir may exist before its manifest (a parallel sibling's start is
  // still in flight) — any existing run dir counts as taken.
  for (let n = 2; fs.existsSync(path.join(rootDir, '.forge', 'runs', childId)); n++) {
    // #124: several parallel children of ONE stage start at the same time — a run id
    // that already exists under this stage (even still live = a sibling child of
    // this same parent node) simply takes the next number; only a foreign live run
    // (a different parent's) refuses.
    // A sibling may be between mkdir and its first write (or writing its line right
    // now): a read that fails or a half-written tail is simply "no events yet".
    let evs = [];
    try { evs = readEvents(path.join(rootDir, '.forge', 'runs', childId, 'events.jsonl')).events; } catch { /* being created */ }
    // #124: a sibling child of the SAME parent node (started at the same time by
    // `parallel:`) takes the next number; only a foreign live run refuses. The
    // sibling's lock is not read here — its run.start says who it is.
    const finished = evs.some((e) => e.type === 'run.end');
    const sameParent = evs.some((e) => e.type === 'run.start' && e.payload?.parent?.run_id === parentRun);
    if (!finished && !sameParent) {
      return done(structuredError({ code: 'E_SUBPIPELINE_NOT_FOUND', severity: 'block', locatable: false, path: `runs/${childId}`, ids: [childId], fix: { action: 'a run under that id is still live; the child is not started', run_id: childId } }));
    }
    childId = `${parentRun}-${stage}-${iteration}-${n}`;
  }
  // The child's own declarations judge the params it is given (types, required,
  // unknown names) before the child run exists.
  let childDoc = null;
  try { childDoc = parseYaml(fs.readFileSync(childAbs, 'utf8'), childAbs); } catch { return done(structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: `${where}.pipeline`, ids: [stage], fix: { action: 'the child flow is valid YAML', pipeline: rec } })); }
  const wantParams = resolveParams(flowConfigOf(childDoc).params, childParams);
  if (wantParams.error) return done(structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: `${where}.with`, ids: [stage], fix: { action: 'the child flow judges its own params', pipeline: rec, detail: wantParams.error.fix ?? null } }));
  const wait = node.wait ?? 'blocking';
  const makeArgs = (id) => [path.join(rootDir, 'bin', 'forge.js'), 'run', '--run', id, '--flow', rec, '--parent', `${parentRun}:${stage}:${iteration}`, ...Object.entries(wantParams.params).flatMap(([k, v]) => ['--param', `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`])];
  let args = makeArgs(childId);
  const env = { ...process.env, FORGE_ROOT: rootDir };
  const exitOf = (code) => (code == null ? 1 : code);
  if (wait === 'async') {
    const child = spawnRuntime(process.execPath, args, { cwd: rootDir, env, detached: true, stdio: 'ignore' });
    child.unref();
    const outputs = { sub_pipeline: { run_id: childId, status: 'running', wait: 'async' } };
    return {
      status: 'ok',
      submit: { v: 1, status: 'ok', artifacts: [], summary: `sub-pipeline ${childId} started (async, still running)`, evidence: [{ check: 'pipeline', cmd: rec, exit: 0, wait: 'async' }], outputs, runtime: { name: 'pipeline', wait: 'async' } },
    };
  }
  // Both waits watch the child for the whole run, on the event loop's own timers:
  // `spawnSync` would block the timers that carry the parent's abort down.
  // The child runs in its own process. Both waits keep this loop on its timers (a
  // `spawnSync` here would block the timers that carry the parent's abort down).
  // out/err are declared at function scope: the #124 retry loop below reuses them.
  let out = '';
  let err = '';
  const ok = await new Promise((resolve) => {
    // this call's own child id: siblings (parallel:/tasks:) advance each other's id
    const myId = childId;
    const child = spawnRuntime(process.execPath, args, { cwd: rootDir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    let killed = false;
    let exited = undefined;
    const timer = setTimeout(() => { killed = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, PIPELINE_TIMEOUT_4294967);
    // The parent's abort cascades: the child gets its own abort request (the same
    // §3 path a person's abort takes) and ends `run.end{aborted}` on its own, which
    // the child's own exit then reports here.
    // Polled on this loop, not an event: a child that took an abort carries its own
    // `run.end{aborted}`, and the parent reads that end rather than the exit code.
    const watch = setInterval(() => {
      const dir = path.join(rootDir, '.forge', 'runs', myId);
      // The child's own end is the answer: a child that took an abort carries
      // `run.end{aborted}`. Until it is there, keep carrying the parent's abort down.
      const file = path.join(dir, 'events.jsonl');
      const a = readAbort(runDir);
      // `cascade: false`: the child carries its own children down itself.
      if (a && !fs.existsSync(path.join(dir, ABORT_FILE))) {
        try { writeAbortRequest({ rootDir, runId: myId, name: a.name, reason: a.reason || 'parent aborted', cascade: false }); } catch { /* nothing live to stop yet */ }
      }
      if (!fs.existsSync(file)) return;
      const ended = readEvents(file).events.some((e) => e.type === 'run.end');
      if (!ended) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      resolve({ code: 0, out, err });
    }, 50);
    // The exit is only the fallback: a child killed before it could end has no
    // `run.end`, and the exit code is then the parent's only fact about it.
    // A child whose orchestrator died (SIGKILL, crash, OOM) never writes its own
    // `run.end`; the parent must not wait on it forever (a task DAG parent hung
    // for hours on a dead frontend child). When `close` arrives without `run.end`,
    // the wait ends.
    // Exception: a child that REFUSED TO START (the #124 id race — E_EVENTS_LOCKED /
    // E_RUN_EXISTS / E_INVALID_ARGS on stderr) is NOT stale: the retry loop below
    // restarts it on the next free id. Report `refused` and let the caller retry.
    // (`stale` is only for a child that started and then died without finishing.)
    child.on('close', (childCode) => {
      exited = killed ? null : childCode;
      if (settled) return;
      // give the event log one more read: the child may have ended just before exit
      const file = path.join(rootDir, '.forge', 'runs', myId, 'events.jsonl');
      const ended = fs.existsSync(file) && readEvents(file).events.some((e) => e.type === 'run.end');
      if (!ended) {
        settled = true;
        clearTimeout(timer);
        clearInterval(watch);
        const refused = exitOf(exited) !== 0 && /already exists|is locked|E_EVENTS_LOCKED|E_INVALID_ARGS|E_RUN_EXISTS|E_RUN_IN_PROGRESS/.test(String(err || ''));
        resolve({ code: exitOf(exited) || 1, out, err, ...(refused ? { refused: true } : { stale: true }) });
      }
    });
    child.on('error', (e) => { err += String(e?.message ?? e); exited = null; });
  });
  let childEvents = fs.existsSync(path.join(rootDir, '.forge', 'runs', childId, 'events.jsonl')) ? readEvents(path.join(rootDir, '.forge', 'runs', childId, 'events.jsonl')).events : [];
  // #124: parallel siblings race for the same child id (both saw it free at once): the
  // loser's child refused to start because the run dir/lock was taken. Advance to the
  // next free id and start the child again (only for this race, at most a few times).
  for (let retry = 0; retry < 5; retry++) {
    const endedHere = childEvents.some((e) => e.type === 'run.end');
    if (endedHere) break;
    // #124 id race: the wait resolved `refused` (the child exited before starting
    // because a sibling took the id/lock) — restart on the next free id below.
    const refused = ok.refused === true;
    if (!refused) break;
    let id = childId;
    let n = 2;
    while (fs.existsSync(path.join(rootDir, '.forge', 'runs', id))) { id = `${parentRun}-${stage}-${iteration}-${n}`; n += 1; }
    childId = id;
    args = makeArgs(childId);
    const second = spawnRuntime(process.execPath, args, { cwd: rootDir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    out = ''; err = '';
    second.stdout.on('data', (c) => (out += c));
    second.stderr.on('data', (c) => (err += c));
    const secondExit = await new Promise((resolve) => {
      const t2 = setTimeout(() => { try { process.kill(-second.pid, 'SIGKILL'); } catch { /* gone */ } }, PIPELINE_TIMEOUT_4294967);
      const w2 = setInterval(() => {
        const f = path.join(rootDir, '.forge', 'runs', childId, 'events.jsonl');
        if (!fs.existsSync(f)) return;
        if (readEvents(f).events.some((e) => e.type === 'run.end')) { clearTimeout(t2); clearInterval(w2); resolve(0); }
      }, 50);
      second.on('close', (c) => { clearTimeout(t2); clearInterval(w2); resolve(c); });
    });
    childEvents = fs.existsSync(path.join(rootDir, '.forge', 'runs', childId, 'events.jsonl')) ? readEvents(path.join(rootDir, '.forge', 'runs', childId, 'events.jsonl')).events : [];
    ok.code = secondExit;
    if (childEvents.some((e) => e.type === 'run.end')) break;
  }
  const end = [...childEvents].reverse().find((e) => e.type === 'run.end');
  // A child whose orchestrator died left no run.end (`ok.stale`): it is a failed
  // child, not a hang — report it as E_RUNTIME_STALE so the parent's stage.end
  // names the reason (and a task DAG can block its dependents).
  const stale = !end && ok.stale === true;
  const status = end?.payload?.status ?? (stale ? 'failed' : (exitOf(ok.code) === 0 ? 'ok' : 'failed'));
  // A failed child run names its own failing node: `run.end.payload` may carry a
  // code (aborted, limit) or only `failed`; then the last failed stage.end's code
  // is the child's reason.
  const lastFailedStage = [...childEvents].reverse().find((e) => e.type === 'stage.end' && (e.payload?.status ?? '') !== 'ok');
  const code = stale ? 'E_RUNTIME_STALE' : (end?.payload?.code ?? (end?.payload?.status && end.payload.status !== 'ok' ? (lastFailedStage?.payload?.error?.code ?? 'E_SUBPIPELINE_FAILED') : (exitOf(ok.code) === 0 ? null : 'E_STAGE_FAILED')));
  const outputs = { sub_pipeline: { run_id: childId, status, ...(code ? { code } : {}) } };
  const failed = status !== 'ok';
  return {
    status: failed ? 'failed' : 'ok',
    submit: { v: 1, status: failed ? 'failed' : 'ok', artifacts: [], summary: `sub-pipeline ${childId}: ${status}${code ? ` (${code})` : ''}`, evidence: [{ check: 'pipeline', cmd: rec, exit: exitOf(ok.code), wait: 'blocking' }], outputs, runtime: { name: 'pipeline', wait: 'blocking' } },
    error: failed ? structuredError({ code: status === 'aborted' || code === 'E_LIMIT_UNBOUNDED' ? code : 'E_SUBPIPELINE_FAILED', severity: 'block', locatable: false, path: `runs/${childId}/events.jsonl#run.end`, ids: [`run:${childId}`, `stage:${stage}`], fix: { action: 'open the child run, fix it, rerun the parent', run_id: childId, status, ...(code ? { code } : {}) } }) : null,
  };
}

// The stage's Submit, judged once: which `status` the stage.end records and
// which structured error goes with it (the order is the one `0957374` had).
// The run.end of a failed stage carries the same code its own stage.end carries
// (员工一号 d9dc326c): the judge's `E_JUDGE_FALSE`, a script's `E_SCRIPT_FAILED`, the
// stub's error — so the records list and the detail can name it. `undefined` when
// neither the judgment nor the Submit named a code (the field is then left out).
function endCode(error, submit = null) {
  return error?.code ?? submit?.error?.code ?? null;
}

function judgeSubmit({ res, checksWritten, id, stage, flowRecord }) {
  const ev = res.submit?.evidence;
  // A stage that reports `failed`/`blocked` is a failed stage for the walk
  // (stage.end.status and the `on: status=fail` edge both read this), as in
  // `0957374`: only an ok submit with a broken chain changes its status later.
  // A real runtime's classified error (E_RUNTIME_*, E_SCHEMA_INVALID from its
  // Submit check) is recorded as-is instead of being re-wrapped.
  if (res.submitError) return { status: 'failed', error: res.submitError };
  if (!res.illegalEvent && (!Array.isArray(ev) || ev.length === 0)) {
    return {
      status: 'failed',
      error: structuredError({
        code: 'E_MISSING_EVIDENCE',
        severity: 'block',
        locatable: false,
        path: `runs/${id}/events.jsonl#${stage}.submit.evidence`,
        ids: [`stage:${stage}`],
        fix: { action: 'attach evidence entries: {check, cmd, exit}' },
      }),
    };
  }
  if (res.illegalEvent) {
    return {
      status: 'failed',
      error: structuredError({
        code: 'E_ILLEGAL_STAGE_WRITE',
        severity: 'block',
        locatable: false,
        path: `flows/${flowRecord}#${stage}`,
        ids: [`stage:${stage}`],
        fix: { action: 'events must be written through the orchestrator, not by the runner' },
      }),
    };
  }
  if (checksWritten) {
    // Judgment wall: the checker file is read-only to the runner (A4.4).
    return {
      status: 'failed',
      error: structuredError({
        code: 'E_PERMISSION_GAP',
        severity: 'block',
        locatable: false,
        path: `runs/${id}/checks.lock`,
        ids: [`stage:${stage}`],
        fix: { tool: 'write_checks', requiredBy: 'runner', agentSpec: null, suggestMayNot: 'may_not 冲突' },
      }),
    };
  }
  if (res.submit.status !== 'ok') {
    return {
      status: 'failed',
      error: structuredError({
        code: 'E_STAGE_FAILED',
        severity: 'block',
        locatable: false,
        path: `runs/${id}/events.jsonl#${stage}`,
        ids: [`stage:${stage}`],
        fix: { action: 'retry-stage', hint: res.submit.next_hint ?? null },
      }),
    };
  }
  return { status: 'ok', error: null };
}

function checkResultIdOf(submit) {
  if (!submit || typeof submit !== 'object') return null;
  const body = { status: submit.status, summary: submit.summary ?? null, evidence: submit.evidence ?? [] };
  return sha256Hex(canonicalJson(body)).slice(0, 32);
}

// How long a node's process group is given to be empty after close before the
// exit is recorded unclean (node lifecycle §4). Same window test/runtime.test.js
// observed the kernel needing after a group kill (Z/R -> gone by 500 ms).
const PROC_GRACE = { graceMs: 500, stepMs: 25 };
const DEFAULT_RUNTIME_TIMEOUT_S = 120;
// Loads fixtures/design-runtime.js in the current pid (argv: adapter path, stage),
// so the orchestrator's group kill reaches the runtime the adapter starts.
const EXEC_ADAPTER = `const [adapter, stage] = process.argv.slice(1); process.argv = [process.argv[0], adapter, stage]; await import(adapter).catch((e) => { process.stderr.write(String((e && e.stack) || e) + "\\n"); process.exit(1); });`;
const RUNTIME_EVIDENCE_URL = /\b(?:https?|ftp|wss?):\/\//i;

// M2-B (#流水线:#9): run one stage on the real runtime through
// fixtures/design-runtime.js, started the way fixtures/fake-runner.js is (cwd =
// run dir, task book on stdin, one Submit JSON on stdout, the same crash
// contract: a non-zero exit without an answer is a crash, exit 2). The adapter
// is async and gets a hard timeout; its whole process group is killed on
// timeout, on adapter failure, or when the orchestrator is interrupted.
// Executor resolution (#流水线:#26): node.runtime > AgentSpec runtime.runner > the
// platform default (opencode). No automatic choice: an unknown name is an error.
// `fake` is the harness executor (tests point --runtime-bin at a fake binary and
// name `fake` so the real default is never assumed); production names are the three.
const EXECUTORS = EXECUTOR_NAMES;
export { EXECUTOR_NAMES as EXECUTORS };
export const DEFAULT_EXECUTOR = 'opencode';
export function resolveExecutor(doc, rootDir, stage) {
  const node = doc?.nodes?.find((n) => n.id === stage) ?? {};
  const fromNode = node.runtime && (node.runtime.executor !== undefined || typeof node.runtime.runner === 'string')
    ? { executor: node.runtime.executor ?? node.runtime.runner, model: node.runtime.model ?? null, from: 'node.runtime' }
    : null;
  if (fromNode) return { ...fromNode, nodeId: stage };
  // The AgentSpec is named by the block the node uses (same rule as permissions).
  const blockRef = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(node.uses ?? ''));
  if (blockRef) {
    try {
      const block = parseYaml(fs.readFileSync(path.join(rootDir, 'blocks', blockRef[1], `v${blockRef[2]}.yaml`), 'utf8'));
      const am = /^([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(block?.agent ?? ''));
      if (am) {
        const spec = parseYaml(fs.readFileSync(path.join(rootDir, 'agents', `${am[1]}.yaml`), 'utf8'));
        const rt = spec?.runtime;
        if (rt && (rt.executor !== undefined || typeof rt.runner === 'string')) {
          return { executor: rt.executor ?? rt.runner, model: rt.model ?? null, from: 'agent.runtime', nodeId: stage };
        }
      }
    } catch { /* an unreadable block/spec falls through to the default */ }
  }
  return { executor: DEFAULT_EXECUTOR, model: null, from: 'platform default', nodeId: stage };
}

// #104: the task text a node is handed. `with.request` first (a design/analyze node
// writes its request); when the node's `with` has no `request` (a draw node hands
// `with.prompt`), the node's other bound inputs are the task — each as `name: value`,
// values as text (strings as they are, objects/arrays as JSON). No node-bound inputs at
// all -> '' (what a node with no inputs always got).
export function agentTaskText(withValues, params = {}) {
  const clean = (text) => String(text)
    .replace(/\{\{input\.request\}\}/g, 'the request in this task')
    .replace(/\{\{\s*input\.[A-Za-z0-9_-]+\s*\}\}/g, (m) => m.slice(2, -2).trim())
    .replace(/\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}/g, (m, k) => (params && Object.hasOwn(params, k) ? String(params[k]) : m));
  const w = withValues && typeof withValues === 'object' && !Array.isArray(withValues) ? withValues : {};
  if (Object.hasOwn(w, 'request') && w.request !== undefined && w.request !== null && String(w.request) !== '') return clean(w.request);
  const parts = [];
  for (const [k, v] of Object.entries(w)) {
    if (k === 'request' || v === undefined || v === null) continue;
    const text = typeof v === 'string' ? clean(v) : JSON.stringify(v);
    if (text !== '') parts.push(`${k}: ${text}`);
  }
  return parts.join('\n');
}

async function invokeRuntime({ runtime, params: flowParams = {}, rootDir, doc, runDir, stage, iteration, prevSeqs, runId, abortWatch = null, credentialEnv = {}, nodeWith = null, recalled = [], stageTimeoutS = null }) {
  const unavailable = (detail, action = 'retry-stage') =>
    structuredError({ code: 'E_RUNTIME_UNAVAILABLE', severity: 'block', locatable: false, path: 'runtime', ids: [`stage:${stage}`], fix: { action, detail: String(detail).slice(-800) } });
  const adapter = path.join(rootDir, 'fixtures', 'design-runtime.js');
  if (!fs.existsSync(adapter)) return { submitError: unavailable('fixtures/design-runtime.js is missing', 'check out the M2-B files'), submit: null };
  const specPath = path.join(rootDir, 'agents', 'architect.yaml');
  let spec = null;
  try { spec = parseYaml(fs.readFileSync(specPath, 'utf8'), specPath); } catch { spec = null; }
  // #28: the node's own runtime.timeout_s wins over the AgentSpec's limits.timeout_s.
  // #117 (shangxinha: "时间可以不限制，但是必须监听agent节点确实在活动"): an agent
  // node has NO wall-clock deadline by default — the adapter's own idle watchdog kills
  // only a runtime with no activity for `idle_timeout_s` seconds (E_RUNTIME_IDLE).
  // An explicit runtime.timeout_s, the AgentSpec's limits.timeout_s or an explicit
  // run-level --stage-timeout (stageTimeoutS) still act as hard ceilings when named.
  const t = spec?.limits?.timeout_s;
  const nodeTimeout = doc?.nodes?.find((n) => n.id === stage)?.runtime?.timeout_s;
  const hardCeiling = Number.isInteger(nodeTimeout) && nodeTimeout > 0 ? nodeTimeout
    : (Number.isInteger(stageTimeoutS) && stageTimeoutS > 0 ? stageTimeoutS
      : (Number.isInteger(t) && t > 0 ? t : null));
  const idleS = (() => {
    const nodeIdle = doc?.nodes?.find((x) => x.id === stage)?.runtime?.idle_timeout_s;
    return Number.isInteger(nodeIdle) && nodeIdle > 0 ? nodeIdle : DEFAULT_IDLE_TIMEOUT_S;
  })();
  // The run id is also the run directory name and names the artifact path.
  if (path.basename(runId) !== runId) return { submitError: unavailable('run id must be a plain directory name', 'pass a run id without path separators'), submit: null };
  // #37: the walk's binding of this node's `with:` (an upstream output by value)
  // replaces the raw flow text inside the task book, so an agent is handed the
  // value, not an unresolved `{{node.output}}`.
  if (nodeWith && typeof nodeWith === 'object' && Array.isArray(doc?.nodes)) doc = { ...doc, nodes: doc.nodes.map((n) => (n.id === stage ? { ...n, with: nodeWith } : n)) };
  const node = doc?.nodes?.find((n) => n.id === stage) ?? {};
  // #26: the executor is resolved once (node > AgentSpec > platform default) and
  // travels to the adapter in the task book; `runtime.bin` (FORGE_RUNTIME_BIN)
  // still points at the binary when the node's executor is the `--runtime` stage.
  const exec = resolveExecutor(doc, rootDir, stage);
  if (!EXECUTORS.includes(exec.executor)) {
    return { submitError: unavailable(`unknown executor ${JSON.stringify(exec.executor)} (${exec.from})`, 'use one of opencode | claude-code | codex'), submit: null };
  }
  // Node lifecycle §5 (input wall), real-runtime path: same shape as the fake
  // runner — the node's cwd is its own directory, plan.md lands there, and the
  // task book points it at that directory, never at the live event log.
  const nodeDir = nodeWorkdir({ runDir, stage, iteration });
  const task = {
    v: 1,
    run_id: runId,
    stage,
    iteration,
    flow_id: doc?.id ?? null,
    // #41: what recall found for this node (ids, layer, scope, masked text) — the
    // prompt's last part names them so the agent knows what the project remembers.
    memory: recalled.map((m) => ({ id: m.id, layer: m.layer, scope: m.scope, body: m.body })),
    // #104 (shangxinha: 「f429 你确定提示词成功传给 draw 了嘛？为什么画的还是狗」):
    // the task text used to be `with.request` ONLY — a draw node's `with` is
    // `{prompt: "<the prompt node's output>"}` and carries no `request`, so its
    // `Task:` was empty and the model drew the default animal (from the flow) instead
    // of the prompt it was handed. The task is the node's bound `with` values (request
    // first, then the other inputs in their declared order when there is no request);
    // a plain node with `with: { request }` reads exactly as before.
    request: agentTaskText(doc?.nodes?.find((n) => n.id === stage)?.with, flowParams),
    // The bound inputs as a map (the same values the task text is built from) — kept
    // in the book so a runtime that reads `task.with` sees them too.
    with: nodeWith && typeof nodeWith === 'object' ? { ...nodeWith } : {},
    doc,
    node_dir: nodeDir,
    // #88: the directory the adapter's program runs in (it is `runDir` there) — a
    // declared file output is looked up relative to it
    run_dir: nodeDir,
    executor: exec.executor,
    model: exec.model,
    // #51: only an explicit `runtime.full_permissions: true` on this node, and only
    // for claude-code; anything else is off (the default is the A behaviour).
    full_permissions: exec.executor === 'claude-code' && node.runtime?.full_permissions === true,
    // Where prompts/ lives: the orchestrator fills task.prompt anyway, so the
    // adapter reaches prompts/ through `task.prompt`, never through this path
    // (#26: rootDir is the node's own cwd when the adapter looks for files).
    project_dir: rootDir,
    // `--runtime design --runtime-bin <path>` names the binary to run for this
    // node whatever its executor is (tests and a deployment pin both use it). #72:
    // without one, the node's executor is resolved to its file HERE, on this machine's
    // PATH (a bare name when it is not there, which the adapter's probe reports).
    runtime_bin: runtime?.bin ?? executorBinOf(exec.executor) ?? exec.executor,
    // #28: a node-level timeout overrides the run-level one for the real runtime too.
    // #78: the value the ADAPTER runs with (its stage timer) and names in a timeout — it
    // was written TWICE here, and the second time carried the rule's default `120`, so
    // a draw node with its own 10-minute limit was told 120 and killed at 120 s.
    timeout_s: hardCeiling,
    idle_timeout_s: idleS,
    timeout_from: Number.isInteger(node.runtime?.timeout_s) && node.runtime.timeout_s > 0 ? 'node.runtime.timeout_s' : (hardCeiling != null ? 'platform default' : 'none (idle watchdog)'),
    prev_seq: prevSeqs,
  };
  // The prompt itself: one fixed prefix per executor, then this node's part. #72: the
  // prefix follows the PROGRAM that will run, the same answer the adapter uses for its
  // argv — a `--runtime-bin claude` on an opencode node must get claude's prefix, not
  // opencode's (it got opencode's and claude answered without writing a file). A harness
  // executor ('fake') speaks opencode's dialect.
  // A pinned binary's own name says which program it is; without a pin, the program the
  // orchestrator resolved for the executor (src/cli.js starts the adapter with
  // `bin: 'opencode'` when `--runtime` has no `--runtime-bin` — that is the adapter's own
  // name, not the runtime's, so it does not count).
  const pinnedName = runtime?.pinned ? programName(runtime.bin) : null;
  const runtimeDialect = dialectOf({ binary: pinnedName, executor: exec.executor });
  task.prompt = buildRuntimePrompt({ rootDir, executor: runtimeDialect, task }) ?? undefined;
  // #70: the node's provider on THIS machine, when one is stored for the executor
  // that will run. It travels to the adapter in the task book (a field the prompt never
  // prints), so the adapter hands it to the runtime alone — and only to the program it
  // was written for. The key never reaches the adapter's environment.
  const provider = providerLaunch(rootDir, stage, exec.executor);
  if (provider?.provider) task.provider = provider.provider;
  if (provider?.mismatch) task.providerNote = `本机为节点 ${stage} 存的 provider 是给 ${provider.mismatch} 的，本次执行器是 ${exec.executor}，没有使用`;
  // A model the provider names is used only when nothing else pins one (the node's
  // own `runtime.model` — exec.model — still wins).
  if (provider?.model && !exec.model) { exec.model = provider.model; task.model = provider.model; }
  // #111: claude-code's model name is the one the gateway answers — an old spec's
  // `free-model[1m]` becomes `free-model` here, so the adapter, argv and the recorded
  // submit.runtime.model all name the same model that actually ran.
  if (exec.executor === 'claude-code' && exec.model) {
    exec.model = claudeModelName(exec.model);
    task.model = exec.model;
  }
  const started = Date.now();
  return new Promise((resolve) => {
    // Run the adapter IN this pid instead of as its child: a Node child spawned
    // with `detached` goes back to the parent's group at exec (measured), so the
    // adapter — and the runtime it starts — would escape the group kill below.
    // Started this way the adapter is the detached group's leader; the runtime
    // stays in that session (design.js spawns it non-detached under the leader
    // marker), so one group kill reaches both.
    // The task book travels in an env var, not argv: it is up to 64 KiB, and argv
    // has its own size limits. stdin is left for opencode's prompt.
    const child = spawnRuntime(process.execPath, ['-e', EXEC_ADAPTER, adapter, stage], {
      cwd: nodeDir,
      // Credential objects: this node's own resolved values, and nothing else new.
      // FORGE_INJECTED_VALUES lets the adapter's own error detail mask these
      // values; the adapter strips it before the runtime sees its env.
      // FORGE_RUNTIME_BIN is a pin (--runtime-bin / $FORGE_RUNTIME_BIN) or, when no
      // pin exists, the node's executor name; the adapter gives it to the runtime
      // (cleanEnv strips it from what the runtime itself sees).
      env: { ...process.env, ...credentialEnv, FORGE_TASK_BOOK: JSON.stringify(task), FORGE_INJECTED_VALUES: Object.values(credentialEnv).join('\n'), FORGE_RUNTIME_BIN: runtime.pinned ? runtime.bin : exec.executor, FORGE_RUNTIME_PINNED: runtime.pinned ? '1' : '0', FORGE_RUNTIME_STAGE: stage, FORGE_RUN_ID: runId, FORGE_NODE_LEADER: '1' },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // #72: the task book travels in the environment, so the adapter's stdin can stay
    // CLOSED — the adapter writes the prompt to the runtime itself (opencode reads it
    // from stdin; claude's `--print` with an empty stdin answers nothing at all). An
    // open, never-written pipe here is what kept a prompt from arriving.
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    // #117: only an explicit hard ceiling (timeout_s) arms this timer; otherwise the
    // adapter's idle watchdog is the only thing that kills a silent runtime.
    const timer = hardCeiling ? setTimeout(() => {
      timedOut = true;
      killTree();
    }, hardCeiling * 1000) : null;
    let interrupted = false;
    const onSignal = () => {
      interrupted = true;
      killTree();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    // #70: the provider key never leaves this function in text — the runtime could have
    // echoed its environment, so the adapter's answer is masked here, before anything
    // is checked or recorded.
    const providerKey = typeof provider?.key === 'string' && provider.key ? provider.key : null;
    const maskKey = (x) => {
      if (!providerKey || !x || typeof x !== 'object') return x;
      const f = (v) => (typeof v === 'string' ? v.split(providerKey).join('[masked]') : v);
      if (x.submit && typeof x.submit === 'object') {
        x.submit.summary = f(x.submit.summary);
        for (const e of Array.isArray(x.submit.evidence) ? x.submit.evidence : []) { e.cmd = f(e.cmd); e.check = f(e.check); e.log = f(e.log); }
        if (x.submit.fix) x.submit.fix = f(x.submit.fix);
      }
      if (x.submitError?.fix) { x.submitError.fix.detail = f(x.submitError.fix.detail); x.submitError.fix.action = f(x.submitError.fix.action); }
      if (x.stderr) x.stderr = f(x.stderr);
      return x;
    };
    const finish = (result) => {
      if (timer) clearTimeout(timer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      if (interrupted) result.interrupted = true;
      // #70: the codex temporary CODEX_HOME is gone whatever the outcome (the caller's
      // own cleanup covers the runner path).
      try { provider?.cleanup?.(); } catch { /* already gone */ }
      resolve(maskKey(result));
    };
    // §3: the abort request lands while the node runs -> kill its group now;
    // the caller reads the request and writes the abort itself.
    if (abortWatch) abortWatch.kill = () => killTree();
    child.on('error', (e) => finish({ submitError: unavailable(e.code ?? e.message, 'install the runtime or check FORGE_RUNTIME_BIN'), submit: null }));
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', async (code, signal) => {
      // Node lifecycle §4: the exit is clean only when the node's whole group is
      // gone after close. Measured here, recorded by the caller; never changes rc.
      const group = await awaitGroupGone(child.pid, PROC_GRACE);
      const procLeft = group.clean ? null : { pids: group.pids, waitedMs: group.waitedMs };
      if (timedOut) {
        // #78: the adapter's own backstop fired; say which limit this step ran on.
        return finish({ submitError: structuredError({ code: 'E_RUNTIME_TIMEOUT', severity: 'block', locatable: false, path: 'runtime', ids: [`stage:${stage}`], fix: { action: 'retry-stage or raise limits.timeout_s', stage, timeout_s: hardCeiling, timeout_from: task.timeout_from ?? null } }), submit: null, procLeft });
      }
      if (signal) return finish({ submitError: unavailable(`adapter killed by ${signal}`), submit: null, procLeft });
      const start = stdout.indexOf('{');
      let submit = null;
      try { submit = JSON.parse(start >= 0 ? stdout.slice(start) : '{}'); } catch { submit = null; }
      const runtimeError = submit && submit.runtimeError && submit.runtimeError.code && submit.runtimeError.severity ? submit.runtimeError : null;
      if (runtimeError) return finish({ submitError: runtimeError, submit: null, procLeft });
      if (code === 3) return finish({ submitError: unavailable(stderr.trim() || 'adapter refused the stage', /not found|ENOENT|no such file|not installed/i.test(stderr) ? `the executor binary (${exec?.executor ?? 'runtime'}) is not available on this machine; install it or set --runtime-bin` : 'check the task book'), submit: null, procLeft });
      if (!submit || typeof submit !== 'object' || !('status' in submit)) {
        if (code !== 0) return finish({ crash: true, stderr: stderr.trim().split('\n')[0] || `runtime exited ${code}`, procLeft });
        return finish({ submitError: structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: 'submit', ids: [`stage:${stage}`], fix: { action: 'emit a Submit JSON object with status/artifacts/summary/evidence', detail: String(stderr).slice(-400) } }), submit: null, procLeft });
      }
      // #46: the node's declared output schema, the same one its prompt carried; a
      // Submit whose `outputs` do not fit it is refused naming every wrong field.
      const submitContract = structuredOutputContract({ stage, doc: task.doc, project_dir: task.project_dir });
      const bad = checkRuntimeSubmit(submit, stage, { executor: exec.executor, bin: runtime.bin, contract: submitContract });
      if (bad) return finish({ submitError: bad, submit: null, procLeft });
      // #48: only fill what the runtime did not report about itself — it names the
      // program it ran (`claude`), so the executor label must not overwrite it.
      const reported = submit.runtime && typeof submit.runtime === 'object' ? submit.runtime : {};
      submit.runtime = { ...reported, ...(reported.name ? {} : { name: exec.executor }), ...(exec.model ? { model: exec.model } : {}), ...(task.full_permissions ? { permissions: 'full' } : {}), duration_ms: Date.now() - started };
      // #51: the flag is claude-code's alone. Another executor that names it is not
      // silently granted anything — it runs as usual and the record says it was ignored.
      if (exec.executor !== 'claude-code' && task.doc?.nodes?.find((n) => n.id === stage)?.runtime?.full_permissions === true) {
        submit.runtime.permissions = 'ignored (executor 不支持 full_permissions)';
      }
      // #70: a provider is handed only to the program it can reach; where it was not
      // used (another executor, or opencode's config-file shape), the record says so.
      if (provider?.mismatch) submit.runtime.provider = `not used: stored for ${provider.mismatch}`;
      else if (provider?.unsupported) submit.runtime.provider = `not used: ${provider.unsupported} needs a config file, not an environment switch`;
      else if (provider?.provider) submit.runtime.provider = 'local provider';
      finish({ submit, procLeft });
    });
  });
}

// The rules the fake runner's Submit already meets, plus the one rule for real
// runtimes (#9 b7d37ffa): evidence names a command or a path, never a URL.
function checkRuntimeSubmit(submit, stage, exec = null, contractOverride = undefined) {
  const bad = (fix, where = 'submit') =>
    structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: where, ids: [`stage:${stage}`], fix });
  if (!['ok', 'failed', 'blocked'].includes(submit.status)) return bad({ action: 'status must be ok | failed | blocked', field: 'status' });
  if (!Array.isArray(submit.artifacts) || submit.artifacts.length > 1) return bad({ action: 'artifacts: at most one tree/file entry', field: 'artifacts' });
  for (const a of submit.artifacts) {
    if (!a || typeof a.path !== 'string' || !a.path || path.isAbsolute(a.path) || a.path.includes('\0') || a.path.split(/[\\/]/).includes('..') || RUNTIME_EVIDENCE_URL.test(a.path))
      return bad({ action: 'artifact path must be a relative path inside the run dir', field: 'artifacts' }, 'submit.artifacts');
  }
  if (typeof submit.summary !== 'string' || !submit.summary || submit.summary.length > 2000) return bad({ action: 'summary: 1..2000 chars', field: 'summary' });
  if (!Array.isArray(submit.evidence)) return bad({ action: 'evidence must be an array', field: 'evidence' });
  for (let i = 0; i < submit.evidence.length; i++) {
    const e = submit.evidence[i];
    if (!e || typeof e.check !== 'string' || typeof e.cmd !== 'string' || !Number.isInteger(e.exit) || (e.log !== undefined && typeof e.log !== 'string')) return bad({ action: 'evidence entries need check/cmd/exit (and a string log when present)', field: `evidence[${i}]` }, `submit.evidence[${i}]`);
    if (RUNTIME_EVIDENCE_URL.test(e.cmd) || RUNTIME_EVIDENCE_URL.test(e.check)) return bad({ action: 'evidence must name a command or a file path, not a URL', field: `evidence[${i}].cmd` }, `submit.evidence[${i}]`);
  }
  // #46: the same schema the prompt carried, checked again on the assembled Submit.
  // #120: a Submit that states NO outputs (a product-on-disk node whose answer line
  // was missing/garbled) is not checked against the output schema — it passes on
  // its file; only a stated outputs map must fit.
  const contract = contractOverride !== undefined ? contractOverride : exec?.contract ?? null;
  if (contract && submit.outputs !== undefined) {
    const outputs = submit.outputs ?? {};
    const problems = [...missingRequired(contract, outputs), ...validateSchema(contract.schema, outputs, 'outputs')];
    if (problems.length) return bad({ action: `outputs do not fit this node's schema — ${schemaProblemsText(problems)}`, problems, outputs: contract.schema }, 'submit.outputs');
  }
  return null;
}

// The nearest directory that has `blocks/`, starting at the flow's directory
// and falling back to the run's root — the same rule the CLI's `validate`
// uses to decide which block files a flow is judged against.
// #72: the program an executor runs (its file on this machine's PATH, else nothing) —
// the same resolution whatever spawns it, so a binary outside /usr/bin is found.
const EXECUTOR_BINARY = { opencode: 'opencode', 'claude-code': 'claude', codex: 'codex' };
function executorBinOf(executor) {
  const name = EXECUTOR_BINARY[executor] ?? null;
  if (!name) return null;
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch { /* next */ }
  }
  return null;
}

function findProjectDir(start, fallback) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'blocks'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return fallback == null ? null : path.resolve(fallback);
    dir = up;
  }
}

// With `--accept-flow-change` a rerun may continue on a flow whose SHAPE the current
// validator no longer likes (员工一号 e359879b). Only these codes are tolerated; every
// other code — and every code added to the validator later — still refuses the rerun.
export const RERUN_ACCEPTABLE_CODES = new Set(['E_CYCLE', 'E_P0_UNSUPPORTED']);
// `E_MISSING_EXIT` rides along with a tolerated `E_CYCLE`: a finite flow whose only
// cycle is the loop under repair has no terminal node by that very fact, and
// `E_CYCLE`/`E_MISSING_EXIT` are inseparable there (see docs/error-codes.md). Anything
// else — an unknown reference, an unbound input, a seam or permission error — refuses.
export function filterRerunErrors(errors, accepted = RERUN_ACCEPTABLE_CODES) {
  // Return the errors that still refuse the rerun. A shape code in `accepted` is
  // dropped; `E_MISSING_EXIT` is dropped only when the same report also has an
  // `E_CYCLE` (a finite flow closed by the loop under repair has no terminal node by
  // that very fact) — alone it means the flow really has no exit and stays.
  const hasCycle = errors.some((e) => e && e.code === 'E_CYCLE');
  const drop = (e) => accepted.has(e && e.code) || (e && e.code === 'E_MISSING_EXIT' && hasCycle);
  return errors.filter((e) => !drop(e));
}

// Structural errors that must stop a rerun before the walk starts even when every
// validator complaint was tolerated: the walk itself would otherwise crash on a graph
// whose edges name nodes that do not exist.
function graphBrokenForWalk(doc) {
  if (!doc || !Array.isArray(doc.nodes)) return false;
  const ids = new Set(doc.nodes.map((n) => n.id));
  return (doc.edges ?? []).some((e) => !ids.has(e.from) || !ids.has(e.to));
}

// ---- rerun: continue a finished run from a failed (or chosen) step (#流水线:#18) --------
// Everything here is decided before any event of the new run exists: which original
// run, whether it has ended, which step to continue from, and whether the flow bytes
// changed. A refusal therefore leaves no run directory behind.

const RERUN_REFUSED = (code, fix, extra = {}) => ({ ...structuredError({ code, severity: 'block', locatable: false, path: '--run', ids: [], fix }), ...extra });

// The original run as a rerun sees it: projected events, its manifest, and its end.
export function readOriginalRun(rootDir, runId) {
  // #85: a run recorded before the id rule (e.g. `animal-html2-猫`) cannot be rerun —
  // its directory is there, its name is not a run id. Say so, instead of an E_UNKNOWN_RUN
  if (!validRunId(runId)) {
    return { error: RERUN_REFUSED('E_INVALID_ARGS', { action: `this run id is not valid (${RUN_ID_HINT}); it was recorded before the rule — its products can be read from the directory, but it cannot be rerun`, run_id: String(runId) }) };
  }
  const dir = path.join(rootDir, '.forge', 'runs', runId);
  const file = path.join(dir, 'events.jsonl');
  if (!fs.existsSync(file)) return { error: RERUN_REFUSED('E_UNKNOWN_RUN', { action: 'pass a run id listed by `forge snapshot`', run_id: runId }) };
  let events;
  try {
    events = [...project(readEvents(file).events, 0)];
  } catch (e) {
    return { error: RERUN_REFUSED('E_EVENT_CORRUPT', { action: 'the original run events cannot be read; rerun is refused', detail: String(e?.message ?? e).slice(0, 200) }) };
  }
  const start = events.find((e) => e.type === 'run.start');
  const end = [...events].reverse().find((e) => e.type === 'run.end') ?? null;
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    manifest = null;
  }
  // The flow the original run used, as parsed now: the walk needs the edges to know
  // where a failed step leads. A flow that no longer parses leaves `doc` null.
  let doc = null;
  let stages = [];
  const flowRel = manifest?.flow?.path ?? null;
  if (flowRel) {
    try {
      const { doc: d, stages: st } = loadFlow(path.resolve(rootDir, flowRel));
      doc = d;
      stages = st;
    } catch {
      doc = null;
    }
  }
  return { runId, dir, events, start, end, manifest, doc, stages };
}

// The step a rerun continues from, and the counters it continues with.
//   default: the first `stage.end` (in event order) whose status is not ok;
//   --from:  the last entry of that stage in the original run.
// An unfinished original run is refused: copying results from a file being written
// is not a resume.
export function resumePoint(original, fromStage = null) {
  const { events } = original;
  if (!original.end) {
    return { error: RERUN_REFUSED('E_RUN_IN_PROGRESS', { action: 'wait for the original run to end (run.end), then rerun', run_id: original.runId }) };
  }
  const cells = [];
  const visits = new Map();
  for (const ev of events) {
    if (ev.type === 'stage.start') visits.set(ev.stage, (visits.get(ev.stage) ?? 0) + 1);
    if (ev.type !== 'stage.end') continue;
    cells.push({ stage: ev.stage, iteration: ev.iteration, status: ev.payload?.status ?? 'ended', seq: ev.seq });
  }
  const stagesSeen = [...new Set(cells.map((c) => c.stage))];
  let target;
  // A run that ended at a loop bound has no failing step of its own to redo: its last
  // turn was recorded and the bound simply ran out. The step that has to be "redone"
  // is the stage the bound sends control back to — the back edge's target of the
  // last turn — so the walk continues there with what is already spent (员工一号 e359879b).
  const limitStop = original.end?.payload?.status === 'failed' && original.end?.payload?.code === 'E_LIMIT_UNBOUNDED';
  if (limitStop && fromStage == null && original.doc) {
    const graph = buildGraph(original.doc, original.stages ?? []);
    const backId = original.end?.payload?.loopId ?? null;
    const back = [...graph.back].find((e) => (e.id ?? `${e.from}->${e.to}`) === backId) ?? null;
    const last = cells[cells.length - 1];
    const viaBack = back && last && last.stage === back.from ? last : null;
    if (viaBack) {
      target = { stage: viaBack.stage, iteration: viaBack.iteration, status: viaBack.status, seq: viaBack.seq, backTo: back.to };
    }
  }
  if (!target && fromStage != null) {
    target = [...cells].reverse().find((c) => c.stage === fromStage) ?? null;
    if (!target) return { error: RERUN_REFUSED('E_UNKNOWN_STAGE', { action: 'pass a stage that appears in the original run', run_id: original.runId, stage: fromStage, available: stagesSeen }) };
  } else if (!target) {
    target = cells.find((c) => c.status !== 'ok') ?? null;
    if (!target) return { error: RERUN_REFUSED('E_NOTHING_TO_RERUN', { action: 'the original run has no failed step; pass --from <stage> to start over at a chosen stage', run_id: original.runId, available: stagesSeen }) };
  }
  // Prior steps: every `stage.end` before the resume point's `stage.end`, in event
  // order, deduplicated by (stage, iteration). They get no events in the new run;
  // their results ride in `resumed_from.prior`, copied from the original submit.
  const prior = [];
  // A rerun of a rerun keeps the earlier prior steps: the original run's own
  // `resumed_from.prior` (which never wrote stage.end events in its stream) comes
  // first, then the steps it did run. Without this a second `rerun --from` lost
  // every earlier node's outputs ({{planner.tasks}} resolved to nothing).
  const startEv = events.find((e) => e.type === 'run.start');
  for (const p of startEv?.payload?.resumed_from?.prior ?? []) prior.push({ ...p });
  for (const ev of events) {
    // A bound stop redoes its last turn as well: that turn is not a prior result then.
    if (ev.seq >= target.seq && !(target.backTo && ev.seq === target.seq && ev.type === 'stage.end')) break;
    if (ev.type !== 'stage.end') continue;
    const submit = ev.payload?.submit ?? null;
    prior.push({
      stage: ev.stage,
      iteration: ev.iteration,
      status: ev.payload?.status ?? 'ended',
      seq: ev.seq,
      artifacts: submit?.artifacts ?? [],
      summary: submit?.summary ?? null,
      // outputs: a later step's `{{<prior stage>.<output>}}` (a `tasks:` list, a
      // script node's json) must resolve on a rerun the same way it did in the
      // original run — without them `bindAgentWith`/`resolveValueTemplate` threw
      // "internal error: undefined" (a rerun from `do-domains` crashed before
      // anything was written).
      ...(submit?.outputs && typeof submit.outputs === 'object' ? { outputs: submit.outputs } : {}),
      checkResultId: null,
    });
  }
  // Counters never restart: `stage.start.iteration` is the stage's own entry count
  // and `flow.goto.iteration` the back edge's own firing count, both as the original
  // run left them.
  const visitCount = {};
  for (const [stage, n] of visits) visitCount[stage] = n;
  const gotoCount = {};
  for (const ev of events) {
    if (ev.type !== 'flow.goto') continue;
    const id = ev.payload?.loopId;
    if (id) gotoCount[id] = Math.max(gotoCount[id] ?? 0, ev.payload.iteration ?? 0);
  }
  // Where the walk starts (员工一号 e359879b):
  //   - the step failed on its own (run.end did not end at a loop bound): start at
  //     that same cell again, its own entry number — "fix this step and run it";
  //   - the run ended at a loop bound (`E_LIMIT_UNBOUNDED`): the original stopped on
  //     purpose, `prior` keeps the failed turn, and the walk continues at the stage
  //     that turn's edge leads to, with the stage's own entry count continuing.
  let nextStage = target.backTo ?? null;
  if (!nextStage && limitStop && original.doc) nextStage = edgeTargetFromFlow(original.doc, original.stages ?? [], events, target.stage, target.iteration, target.status);
  const startStage = nextStage ?? target.stage;
  let startIteration;
  if (nextStage) {
    startIteration = (visitCount[startStage] ?? 0) + 1;
  } else {
    // Run the failed cell again: the number is the one it already had, and its own
    // recorded result is no longer a "prior" step (it is about to be redone).
    startIteration = target.iteration;
    const at = prior.findIndex((p) => p.stage === target.stage && p.iteration === target.iteration && p.seq === target.seq);
    if (at >= 0) prior.splice(at, 1);
  }
  return {
    from: { stage: startStage, iteration: startIteration, seq: target.seq, failed: { stage: target.stage, iteration: target.iteration }, limitStop },
    // #32 step 3: the original run's parameters carry into the rerun, so a run
    // started from the canvas behaves exactly like one started from `forge rerun`.
    params: original.events.find((e) => e.type === 'run.start')?.payload?.params ?? {},
    resumedFrom: { run_id: original.runId, stage: target.stage, iteration: target.iteration, seq: target.seq, prior },
    visitCount,
    gotoCount,
  };
}

// The stage a `stage.end` of `stage` travelled to, read off the flow the original run
// used and the statuses the original run recorded (not from whatever the submit said
// after that point): either the `on` edge naming that submit status (an `on: fail`
// edge for a failed step, `on: pass` for an ok one), or the plain edge.
function abortedError(stage, id) {
  return structuredError({ code: 'E_STAGE_ABORTED', severity: 'block', locatable: false, path: `runs/${id}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'rerun-from-here', run_id: id, stage } });
}
function edgeTargetFromFlow(doc, stages, events, stage, iteration, status, submitStatus) {
  const graph = buildGraph(doc, stages);
  const out = graph.out?.get(stage) ?? [];
  const ev = events.find((e) => e.type === 'stage.end' && e.stage === stage && e.iteration === iteration);
  const submit = ev?.payload?.submit?.status ?? submitStatus;
  const taken = out.find((e) => e.on && typeof e.on === 'object' && (
    (e.on.status === 'pass' && status === 'ok') ||
    (e.on.status === 'fail' && status === 'failed' && submit === 'failed') ||
    (e.on.status === 'error' && status === 'failed' && submit !== 'failed')
  ));
  return (taken ?? out.find((e) => !(e.on && typeof e.on === 'object')))?.to ?? null;
}

// A rerun entry point for `forge rerun`: resolves the original run and the resume
// point, decides the flow-change question, then hands the walk to runLinear with the
// resume state. Every refusal below happens before the new run directory exists.
export async function runRerun({ rootDir, originalRunId, fromStage = null, flowPath = null, fake = null, runId = null, acceptFlowChange = false, stageTimeoutS }) {
  // #85: the new run's id is a directory name like any other; checked before anything
  if (runId !== null && runId !== undefined && !validRunId(runId)) {
    return { exitCode: 1, beforeWrite: true, runId: null, error: structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--run', ids: [], fix: { action: RUN_ID_HINT, got: String(runId), pattern: String(RUN_ID_RE) } }) };
  }
  const original = readOriginalRun(rootDir, originalRunId);
  // A rerun of a person-opened run stays person-opened: the goal and the
  // acceptance criteria carry over with their human actor (§6).
  const origStart = original.events?.find((e) => e.type === 'run.start');
  const openedBy = origStart?.actor?.kind === 'human' && origStart.payload?.acceptance ? { name: origStart.actor.name, goal: origStart.payload.goal, acceptance: origStart.payload.acceptance } : null;
  if (original.error) return { exitCode: 1, beforeWrite: true, error: original.error, runId: null };
  const point = resumePoint(original, fromStage);
  if (point.error) return { exitCode: 1, beforeWrite: true, error: point.error, runId: null };
  // A flow that changed after the original run may not pass today's shape checks; with
  // `--accept-flow-change` the walk must still start from the point decided above, so
  // only the shape codes are tolerated (RERUN_ACCEPTABLE_CODES) — see the gate below.
  const originalFlow = original.manifest?.flow ?? null;
  const resolvedFlow = flowPath ? path.resolve(flowPath) : originalFlow?.path ? path.resolve(rootDir, originalFlow.path) : null;
  let currentSha = null;
  if (resolvedFlow && fs.existsSync(resolvedFlow)) currentSha = sha256Hex(fs.readFileSync(resolvedFlow));
  const flowRecordedSha = originalFlow?.sha256 ?? null;
  // `--flow <other>` names the flow the rerun will walk. When it is not the original
  // flow, its own bytes are what matter — the original's sha says nothing about it —
  // so "changed" is judged only for the original flow (员工一号 e7269597). A flow that
  // was never recorded (edited in place before the original run wrote its manifest)
  // has no "before" to compare with and is not judged as changed either.
  const sameFlowAsOriginal = !flowPath || !originalFlow?.path || path.resolve(resolvedFlow) === path.resolve(rootDir, originalFlow.path);
  if (originalFlow?.path && !originalFlow.sha256) originalFlow.sha256 = currentSha;
  const changed = sameFlowAsOriginal ? currentSha !== flowRecordedSha : false;
  if (changed && !acceptFlowChange) {
    return {
      exitCode: 1,
      beforeWrite: true,
      runId: null,
      error: structuredError({
        code: 'E_FLOW_CONTENT_DRIFT',
        severity: 'block',
        locatable: false,
        path: originalFlow?.path ?? 'flow',
        ids: [`run:${original.runId}`],
        fix: { action: 'review the edit, then rerun with --accept-flow-change', recordedSha256: flowRecordedSha, actualSha256: currentSha },
      }),
    };
  }
  const res = await runLinear({
    rootDir,
    flowPath: resolvedFlow,
    fake,
    runId: runId ?? undefined,
    openedBy,
    // `--stage-timeout` applies to a rerun's nodes too (#27 took the flag but
    // never forwarded it: a hung node made `forge rerun` wait forever).
    stageTimeoutS,
    // #32 step 3: a rerun continues with the original run's parameters unless the
    // caller gives its own way of resolving them (the canvas passes none).
    params: point.params ?? {},
    resume: { ...point, flowChange: { from: flowRecordedSha, to: currentSha }, acceptFlowChange },
    // The strictness flag is passed both ways: `runLinear` reads the `resume` object
    // (so a caller that builds one directly cannot silently relax the validator) and
    // the explicit option that `run` itself never sets.
    acceptFlowChange,
  });
  // A resumed step that fails is this command's block failure, not a crash.
  if (res.exitCode === 2) return { ...res, exitCode: 1 };
  return res;
}

function loadFlow(flowPath) {
  if (!flowPath || !fs.existsSync(flowPath)) return { stages: DEFAULT_STAGES, blocks: {}, doc: null };
  const doc = parseYaml(fs.readFileSync(flowPath, 'utf8'), flowPath);
  if (Array.isArray(doc)) return { stages: doc, blocks: {}, doc: null };
  const nodes = doc.nodes ?? [];
  const blocksRoot = path.join(path.dirname(flowPath), '..', 'blocks');
  const blocks = {};
  for (const n of nodes) {
    const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(n.uses ?? '');
    if (!m) continue;
    const f = path.join(blocksRoot, m[1], `v${m[2]}.yaml`);
    blocks[n.id] = { ref: n.uses, sha256: fs.existsSync(f) ? sha256Hex(fs.readFileSync(f)) : null, file: f, with: n.with ?? {} };
  }
  return { stages: nodes.map((n) => n.id), blocks, doc };
}

function writeManifest(runDir, { runId, flowPath, flowRecord, blocks, status, runStartedAt, drift }) {
  const file = path.join(runDir, 'manifest.json');
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const refs = { ...(prev.blocks ?? {}), ...blocks };
  const manifest = {
    run_id: runId,
    // Must equal the `run.start` event ts of this run (A2.4f); a resumed run keeps its first one.
    run_started_at: prev.run_started_at ?? runStartedAt ?? new Date().toISOString(),
    flow: flowPath ? { path: flowRecord, sha256: fs.existsSync(flowPath) ? sha256Hex(fs.readFileSync(flowPath)) : null } : null,
    // order is fixed: content sha256 -> validator version -> validation result
    // A plain node (script/judge) has no block content, so it adds no entry: the key
    // `undefined` would otherwise be written as "undefined" (#34).
    blocks: Object.fromEntries(Object.entries(refs).filter(([, b]) => b && b.ref).map(([id, b]) => [id, { ref: b.ref, sha256: b.sha256, validator: VALIDATOR_VERSION, result: b.result ?? 'ok' }])),
    status,
    // The drift record is a projection of the `ref.drift` event, never a second fact.
    ...(drift ? { drift: { acceptedBy: 'flag', refs: drift } } : {}),
  };
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

const VALIDATOR_VERSION = 'forge-protocol-v1';

// Human acceptance (node lifecycle §6): the person who opened the run with
// --acceptance records the verdict; the orchestrator's writer seals it. A run
// without registered criteria cannot be accepted, and the criteria the verdict
// cites must be the registered one (no self-certifying).
export function writeAccept({ rootDir, runId, name, decision, criteriaRef, note }) {
  const runDir = path.join(rootDir, '.forge', 'runs', runId);
  const file = path.join(runDir, 'events.jsonl');
  if (!fs.existsSync(file)) return { error: structuredError({ code: 'E_UNKNOWN_RUN', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: 'pass the id of an existing run' } }), exitCode: 1 };
  const { events } = readEvents(file);
  const start = events.find((e) => e.type === 'run.start');
  if (!start) return { error: structuredError({ code: 'E_GATE_NO_CRITERIA', severity: 'block', locatable: false, path: `runs/${runId}/events.jsonl#run.start`, ids: [`run:${runId}`], fix: { action: 'the run was not opened with --goal/--acceptance; nothing to accept against' } }), exitCode: 1 };
  if (start.actor?.kind !== 'human' || !start.payload?.acceptance || !start.payload?.goal) {
    return { error: structuredError({ code: 'E_GATE_NO_CRITERIA', severity: 'block', locatable: false, path: `runs/${runId}/events.jsonl#run.start`, ids: [`run:${runId}`], fix: { action: 'the run was not opened by a person with --goal/--acceptance; nothing to accept against' } }), exitCode: 1 };
  }
  if (decision !== 'pass' && decision !== 'fail') return { error: structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--decision', ids: [], fix: { action: 'pass or fail' } }), exitCode: 1 };
  if (criteriaRef !== start.payload.acceptance) {
    return { error: structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: `--criteria (registered: ${start.payload.acceptance}; got: ${criteriaRef})`, ids: [`run:${runId}`], fix: { action: 'cite the acceptance registered on run.start', registered: start.payload.acceptance, got: criteriaRef } }), exitCode: 1 };
  }
  if (events.some((e) => e.type === 'run.end' && e.payload?.status === 'aborted')) return { error: structuredError({ code: 'E_RUN_ENDED', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: 'an aborted run is not accepted; rerun it first' } }), exitCode: 1 };
  const lock = acquireRunLock(runDir);
  try {
    const writer = new EventWriter(runDir, events).open();
    try {
      // §6: the verdict follows "被验收那一步" — the last step that ended,
      // looked up past the run.end the run may already have written.
      const judged = [...events].reverse().find((e) => e.type === 'stage.end');
      const ev = writer.append({
        run_id: runId,
        stage: judged?.stage ?? null,
        iteration: 1,
        actor: { kind: 'human', name: String(name) },
        type: 'gate.decision',
        payload: { decision, by: String(name), criteriaRef: start.payload.acceptance, run_id: runId, ...(note ? { note: String(note).slice(0, 2000) } : {}) },
      });
      writer.sync();
      return { exitCode: 0, runId, seq: ev.seq };
    } finally {
      writer.close();
    }
  } finally {
    lock.release();
  }
}

// Human abort (node lifecycle §3). `forge abort` writes the request into the run
// directory; the orchestrator, the only writer of events, picks it up and
// writes the exit itself. A signal is NOT an abort (§3: SIGINT/SIGTERM is the
// process being killed from outside and leaves no abort event).
export const ABORT_FILE = 'ABORT';

export function readAbort(runDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(runDir, ABORT_FILE), 'utf8');
  } catch {
    return null;
  }
  try {
    const a = JSON.parse(raw);
    return typeof a?.name === 'string' && a.name ? a : null;
  } catch {
    return null;
  }
}

export function writeAbortRequest({ rootDir, runId, name, reason, cascade = true }) {
  const runDir = path.join(rootDir, '.forge', 'runs', runId);
  if (!fs.existsSync(path.join(runDir, 'events.jsonl'))) return { error: structuredError({ code: 'E_UNKNOWN_RUN', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: 'pass the id of an existing run' } }), exitCode: 1 };
  const events = readEvents(path.join(runDir, 'events.jsonl')).events;
  const ended = events.some((e) => e.type === 'run.end');
  if (ended) return { error: structuredError({ code: 'E_RUN_ENDED', severity: 'block', locatable: false, path: `runs/${runId}`, ids: [`run:${runId}`], fix: { action: 'the run is over; use forge rerun --run <id> to continue from its failed step' } }), exitCode: 1 };
  const owner = path.join(runDir, '.events.lock', 'owner.json');
  let pid = null;
  try { pid = JSON.parse(fs.readFileSync(owner, 'utf8')).pid ?? null; } catch { pid = null; }
  if (!Number.isInteger(pid)) return { error: structuredError({ code: 'E_RUN_NOT_ACTIVE', severity: 'block', locatable: false, path: `runs/${runId}/.events.lock`, ids: [`run:${runId}`], fix: { action: 'no orchestrator holds this run; nothing to abort (a stale lock is not an abort)' } }), exitCode: 1 };
  const request = { v: 1, run_id: runId, name, reason: reason ?? '', at: new Date().toISOString(), pid_of_orchestrator: pid };
  fs.writeFileSync(path.join(runDir, ABORT_FILE), JSON.stringify(request) + '\n');
  // #36: the abort cascades to the child runs this run started — each gets its own
  // abort request (the same §3 path), and a child that already ended is untouched.
  const cascaded = cascade ? cascadeAbort({ rootDir, events, name, reason: reason ?? '', seen: new Set([runId]) }) : [];
  return { exitCode: 0, runId, request, cascaded };
}

// Every live run whose `run.start.payload.parent.run_id` names a run being aborted
// gets the same request, depth first (a child may itself have started children).
// A request writes only while the run is live: no events, no run.end, no lock owner
// means there is nothing running to stop.
export function cascadeAbort({ rootDir, events, name, reason, seen }) {
  const out = [];
  const parentOf = new Map();
  // A run dir may have restarted (a resumed run) and written run.start twice: the
  // first one names the parent and is the one that counts.
  for (const e of events ?? []) {
    if (e.type === 'run.start' && e.payload?.parent?.run_id && !parentOf.has(e.run_id)) parentOf.set(e.run_id, String(e.payload.parent.run_id));
  }
  const stack = [...parentOf].filter(([, p]) => seen.has(p));
  while (stack.length) {
    const [childId] = stack.shift();
    if (seen.has(childId)) continue;
    seen.add(childId);
    const dir = path.join(rootDir, '.forge', 'runs', childId);
    const file = path.join(dir, 'events.jsonl');
    if (!fs.existsSync(file)) continue;
    const childEvents = readEvents(file).events;
    const ended = childEvents.some((e) => e.type === 'run.end');
    const owner = path.join(dir, '.events.lock', 'owner.json');
    let pid = null;
    try { pid = JSON.parse(fs.readFileSync(owner, 'utf8')).pid ?? null; } catch { pid = null; }
    if (!ended && Number.isInteger(pid)) {
      const request = { v: 1, run_id: childId, name, reason: reason || 'parent aborted', at: new Date().toISOString(), pid_of_orchestrator: pid };
      fs.writeFileSync(path.join(dir, ABORT_FILE), JSON.stringify(request) + '\n');
      out.push(childId);
    }
    for (const [g, p] of parentOf) if (p === childId && !seen.has(g)) stack.push([g]);
  }
  return out;
}

// While a node runs, poll the run directory for the abort request. Resolves
// with the request the moment it appears, or null when `stop` is called.
function watchAbort(runDir, stop) {
  return new Promise((resolve) => {
    let timer = null;
    const done = (value) => {
      if (timer) clearTimeout(timer);
      stop.called = true;
      resolve(value);
    };
    stop.called = false;
    stop.now = () => done(null);
    const tick = () => {
      if (stop.called) return;
      const a = readAbort(runDir);
      if (a) return done(a);
      timer = setTimeout(tick, 50);
    };
    tick();
  });
}

// #41: every note a stage may read (its own L1, its group's L2, every project note),
// the same set `recall` scores above.
function readNotesFor(rootDir, doc, stage) {
  const g = groupOf(rootDir, doc, stage);
  return loadNotes(rootDir).filter((n) => readableBy(n, stage, g));
}
// #41: a node reuses a remembered answer when its block declares the plan output and
// its parameters (its `with:`, and the flow parameters over them) can name a site.
// The URL a node names in `with:` (`feed_url: "{{params.feed_url}}"`) is read from
// the resolved parameter; a literal URL is read as itself.
function memoryHitConfig(nodeDef, outputs) {
  const w = nodeDef?.with && typeof nodeDef.with === 'object' ? nodeDef.with : {};
  const params = {};
  for (const k of Object.keys(w)) {
    const v = w[k];
    // a `{{params.x}}` names the flow parameter; anything else is the value itself
    const m = typeof v === 'string' ? /^\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}$/.exec(v.trim()) : null;
    params[k] = m ? `{{params.${m[1]}}}` : v;
  }
  return { outputs: Object.keys(outputs ?? {}), params };
}
// The outputs a block declares for a node (`block:<id>@<v>`), or {}.
function blockOutputs(rootDir, doc, stage) {
  const node = doc?.nodes?.find((n) => n.id === stage);
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(node?.uses ?? ''));
  if (!m) return {};
  try {
    return parseYaml(fs.readFileSync(path.join(rootDir, 'blocks', m[1], `v${m[2]}.yaml`), 'utf8'))?.outputs ?? {};
  } catch {
    return {};
  }
}

// #96 B: an instance's name already carries its `~i` (`prompt~2`), so its context
// and its cell key are `prompt~2@1` — the same `<name>@<iteration>` rule the main
// stage follows, with the name holding a `~`.
const contextKey = (stage, iteration) => `${stage}@${iteration}`;

function writeContext(runDir, stage, iteration, ctx) {
  const dir = path.join(runDir, 'context');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${contextKey(stage, iteration)}.json`);
  const body = canonicalJson(ctx);
  fs.writeFileSync(file, body + '\n');
  return sha256Hex(body + '\n');
}

// Node lifecycle §1: the fake runner gets the same wall clock as the real
// runtime (DEFAULT_STAGE_TIMEOUT_S, or --stage-timeout). It is started as its
// own process group so the deadline can kill the whole tree; a `spawnSync` here
// would block the orchestrator and the deadline could never fire.
// Node lifecycle §5 (input wall): the node runs in its OWN working directory,
// not the run directory, and `FORGE_EVENTS` points at a read-only SNAPSHOT of
// the log as it stood when the stage started — never at the live events.jsonl.
// What the node writes there is thrown away with the snapshot. The checker file
// stays out of that directory and keeps its before/after hash (A4.4).
// Not a mount: on the same machine and user the live files are still reachable
// through `..`; that part is recorded as 未验 in the spec, not as achieved.
function nodeWorkdir({ runDir, stage, iteration }) {
  const dir = path.join(runDir, 'node', `${stage}@${iteration}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function snapshotEvents(runDir, dir) {
  const live = path.join(runDir, 'events.jsonl');
  const copy = path.join(dir, 'events.snapshot.jsonl');
  const body = fs.existsSync(live) ? fs.readFileSync(live, 'utf8') : '';
  // The snapshot is only the bytes written so far: a half line at the tail
  // would be a lie about what the orchestrator has sealed.
  const sealed = body.endsWith('\n') ? body : body.slice(0, body.lastIndexOf('\n') + 1);
  // The directory is reused when a run id is run again: the previous snapshot is
  // 0444 and would refuse the write. Replace it, never append to it.
  fs.rmSync(copy, { force: true });
  fs.writeFileSync(copy, sealed, { mode: 0o444 });
  return copy;
}

async function invokeRunner({ rootDir, flowPath, fake, runDir, stage, iteration, prevSeqs, checksFile, timeoutS, abortWatch = null, credentialEnv = {}, doc = null }) {
  const script = path.join(rootDir, 'fixtures', 'fake-runner.js');
  if (!fs.existsSync(script)) {
    return { submit: { v: 1, status: 'ok', artifacts: [], summary: `stub ${stage}`, evidence: [{ check: 'stub', cmd: 'noop', exit: 0 }] } };
  }
  const timeoutErr = () => structuredError({ code: 'E_RUNTIME_TIMEOUT', severity: 'block', locatable: false, path: 'stage', ids: [`stage:${stage}`], fix: { action: 'retry-stage or raise --stage-timeout', stage, timeout_s: timeoutS } });
  const nodeDir = nodeWorkdir({ runDir, stage, iteration });
  return new Promise((resolve) => {
    const child = spawnRuntime(process.execPath, [script, stage], {
      cwd: nodeDir,
      env: { ...process.env, ...credentialEnv, FORGE_FAKE: fake ?? '1', FORGE_FAKE_STRUCTURED: structuredDeclaredOutputs(rootDir, doc, stage).join(','), FORGE_STAGE: stage, FORGE_ITERATION: String(iteration), FORGE_EVENTS: snapshotEvents(runDir, nodeDir), FORGE_CHECKS_FILE: checksFile, FORGE_PREV_SEQ: String(prevSeqs), FORGE_NODE_DIR: nodeDir },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutS * 1000);
    let interrupted = false;
    const onSignal = () => {
      interrupted = true;
      killTree();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      if (interrupted) result.interrupted = true;
      resolve(result);
    };
    if (abortWatch) abortWatch.kill = () => killTree();
    child.on('error', () => finish({ crash: true, stderr: 'fake-runner.js could not start' }));
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', async (code) => {
      // Node lifecycle §4, same rule as the real runtime: wait for the group,
      // carry the finding; the caller writes the warn event after stage.end.
      const group = await awaitGroupGone(child.pid, PROC_GRACE);
      const procLeft = group.clean ? null : { pids: group.pids, waitedMs: group.waitedMs };
      if (timedOut) return finish({ submitError: timeoutErr(), submit: null, procLeft });
      if (code === 2) return finish({ crash: true, stderr, procLeft });
      const start = stdout.indexOf('{');
      let submit;
      try {
        submit = JSON.parse(start >= 0 ? stdout.slice(start) : '{}');
      } catch {
        submit = null;
      }
      if (/^EVENT /m.test(stdout)) return finish({ illegalEvent: true, procLeft });
      if (!submit || typeof submit !== 'object' || !('status' in submit)) {
        return finish({
          // The node's last stderr lines ride along, as on the runtime path: a
          // node that died before its Submit is otherwise a silent E_SCHEMA_INVALID.
          submitError: structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: `submit`, ids: [], fix: { action: 'emit a Submit JSON object with status/artifacts/summary/evidence', detail: String(stderr).slice(-400) } }),
          submit: null,
          procLeft,
        });
      }
      finish({ submit, procLeft });
    });
  });
}

// Forge roots never ship a half-written events.jsonl (A5.9). Runs here are
// short-lived, so the tail is checked at the end of each append instead of
// waiting for the next one; a truncation is reported as a warn event.
function writeWarnIfHalf(writer, runDir, runId, stage) {
  const repaired = ensureTrailingNewline(writer, runId);
  if (!repaired) return;
  writer.append({ run_id: runId, stage, iteration: 1, actor: { kind: 'orchestrator', name: 'forge' }, type: 'log', payload: { severity: 'warn', message: 'trailing partial line truncated before append' } });
}

function ensureTrailingNewline(writer, runId) {
  const file = writer.file;
  const buf = fs.readFileSync(file);
  if (!buf.length || buf[buf.length - 1] === 0x0a) return false;
  fs.truncateSync(file, buf.lastIndexOf(0x0a) + 1);
  writer.sync();
  return true;
}

// #29: run one plain node. A script starts one command in its own directory,
// inside its own process group, under the stage deadline, and may only leave
// `<output>.json` files; a judge starts nothing. Both return a Submit-shaped
// object, so the walk, rerun and the records page treat them like any stage.
async function runPlainNode({ node, kind, rootDir, runDir, stage, iteration, withValues, values, stageTimeoutS, credentialEnv = {} }) {
  const started = Date.now();
  const timeoutErr = () => structuredError({ code: 'E_RUNTIME_TIMEOUT', severity: 'block', locatable: false, path: 'stage', ids: [`stage:${stage}`], fix: { action: 'retry-stage or raise --stage-timeout', stage, timeout_s: stageTimeoutS } });
  const nodeDir = nodeWorkdir({ runDir, stage, iteration });
  // #74: an archive node starts no process — it registers the files other nodes of this
  // run wrote (src/archive.js), as its own artifacts.
  if (kind === 'archive') {
    const got = collectArchive({ runDir, stage, iteration, node, runId: path.basename(runDir), events: readEvents(path.join(runDir, 'events.jsonl')).events });
    return { status: got.status, submit: got.submit, error: got.error ?? null, archive: true };
  }
  const outputs = node.outputs && typeof node.outputs === 'object' ? node.outputs : {};
  if (kind === 'judge') {
    // The value a rule reads: `<nodeId>.<output>` (a script's declared output in
    // this run) or `stage.iteration` (this entry's own count).
    const lookup = (ref) => {
      const parts = String(ref).split('.');
      if (parts[0] === 'stage' && parts[1] === 'iteration') return { value: iteration };
      const key = [...values.keys()].filter((k) => k.startsWith(`${parts[0]}@`)).sort((a, b) => Number(b.split('@')[1]) - Number(a.split('@')[1]))[0];
      // `<node>.<output>` or a path into it (`analyze.plan.kind`, #37).
      if (parts.length >= 2 && key) {
        let v = values.get(key).get(parts[1]);
        for (const p of parts.slice(2)) v = v !== null && typeof v === 'object' ? v[p] : undefined;
        return v === undefined ? { missing: true } : { value: v };
      }
      return { missing: true };
    };
    const verdict = evalJudge(node.test, lookup);
    const submit = {
      v: 1,
      status: verdict.status,
      artifacts: [],
      summary: `judge: ${verdict.reason}`,
      evidence: [{ check: 'judge', cmd: JSON.stringify(node.test), exit: verdict.status === 'ok' ? 0 : 1 }],
      judge: { rule: node.test, fact: verdict.fact },
      runtime: { name: 'judge', duration_ms: Date.now() - started },
    };
    return {
      status: verdict.status,
      submit,
      error: verdict.status === 'ok' ? null : structuredError({ code: 'E_JUDGE_FALSE', severity: 'block', locatable: false, path: `runs/${path.basename(runDir)}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'the rule is false: take the fail edge, or change the rule/inputs', rule: node.test, fact: verdict.fact } }),
    };
  }
  const { argv, problems } = parseScriptCommand(node.run);
  if (problems.length) {
    const error = structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: `nodes.${stage}.run`, ids: [stage], fix: problems[0] });
    return { status: 'failed', error, submit: { v: 1, status: 'failed', artifacts: [], summary: 'refused: bad command', evidence: [{ check: 'refused', cmd: 'script', exit: 1 }] } };
  }
  return new Promise((resolve) => {
    // `node x.mjs` in a bare container has no PATH; the script's own directory and
    // the project are on it, and `$NODE_DIR` / `$PROJECT` name their files.
    // #96 B: a fan-out instance passes the node's own credential env (resolved once
    // for the node); a plain node without one keeps the old shape ({})
    const env = scriptEnv({ base: process.env, credentialEnv, inputs: withValues, nodeDir });
    env.PATH = [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin', nodeDir, rootDir, env.PATH].filter(Boolean).join(':');
    env.NODE_PATH = [path.join(rootDir, 'node_modules'), env.NODE_PATH].filter(Boolean).join(':');
    const filled = fillCommand(argv, { nodeDir, rootDir });
    const child = spawnRuntime(filled[0], filled.slice(1), { cwd: nodeDir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const killTree = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, stageTimeoutS * 1000);
    // Node lifecycle §3, same shape as an agent node: a person's abort reaches a
    // script while it runs — the group is killed and the stage ends `aborted`
    // (not a plain failure), so a long script cannot outlive the request (#39).
    let abortReq = null;
    let lastKill = 0;
    const watch = setInterval(() => {
      if (settled) return;
      const a = abortReq ?? readAbort(runDir);
      if (!a) return;
      abortReq = a;
      // Kill the group at once and keep killing it while the close is on its way:
      // a script that forks helpers must not leave any of them behind.
      const now = Date.now();
      if (now - lastKill >= 100) { lastKill = now; killTree(); }
    }, 50);
    const settle = () => { if (settled) return false; settled = true; clearTimeout(timer); clearInterval(watch); return true; };
    child.on('error', (e) => {
      if (!settle()) return;
      resolve({ status: 'failed', error: structuredError({ code: 'E_SCRIPT_UNAVAILABLE', severity: 'block', locatable: false, path: `nodes.${stage}.run`, ids: [stage], fix: { action: 'the program could not be started', detail: String(e?.code ?? e) } }), submit: { v: 1, status: 'failed', artifacts: [], summary: 'script could not start', evidence: [{ check: 'start', cmd: filled[0], exit: 127 }] } });
    });
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', async (code) => {
      if (!settle()) return;
      // §4: the group is gone before the stage.end is written.
      await awaitGroupGone(child.pid, PROC_GRACE);
      if (abortReq) {
        const submit = { v: 1, status: 'failed', artifacts: [], summary: `stopped by ${abortReq.name}`, evidence: [{ check: 'abort', cmd: 'abort-request', exit: 1 }] };
        const error = structuredError({ code: 'E_STAGE_ABORTED', severity: 'block', locatable: false, path: `runs/${path.basename(runDir)}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'rerun-from-here', run_id: path.basename(runDir), stage } });
        return resolve({ status: 'failed', submit, error, aborted: abortReq });
      }
      const read = readScriptOutputs(nodeDir, outputs);
      const submit = scriptSubmit({ values: read.values, missing: read.missing, exit: timedOut ? 124 : (code ?? 1), stdout, stderr, durationMs: Date.now() - started });
      if (timedOut) return resolve({ status: 'failed', error: timeoutErr(), submit: { ...submit, status: 'failed' } });
      if (code !== 0 || read.missing.length) {
        const error = structuredError({ code: 'E_SCRIPT_FAILED', severity: 'block', locatable: false, path: `runs/${path.basename(runDir)}/events.jsonl#${stage}`, ids: [`stage:${stage}`], fix: { action: 'fix the program or its inputs; it must exit 0 and write every declared output as <name>.json in its directory', exit: code ?? null, missing: read.missing, detail: String(stderr).slice(-400) } });
        return resolve({ status: 'failed', error, submit });
      }
      resolve({ status: 'ok', error: null, submit, paths: Object.keys(read.values).map((k) => `.forge/runs/${path.basename(runDir)}/node/${stage}@${iteration}/${k}.json`) });
    });
  });
}

// ---- step fingerprints and reuse (#流水线:#40) ------------------------------
// What a step's identity is made of: the node's kind and the content that defines
// it, the executor/model and prompt prefix version it would start, the context file
// (inputs + recalled notes), the flow params it can read, and the credential names
// with hashes of their values. `prompts/<executor>.md` is hashed so a prompt edit
// alone makes every earlier step ineligible.
function stepParts({ rootDir, doc, node, flowRecord, nodeWith, contextSha, params, credentials, stageTimeoutS }) {
  const kind = isPlainNode(node) ? node.type : node?.type === 'call' ? 'call' : node?.type === 'pipeline' ? 'pipeline' : 'agent';
  let content = null;
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(node?.uses ?? ''));
  if (kind === 'agent' && m) {
    const f = path.join(rootDir, 'blocks', m[1], `v${m[2]}.yaml`);
    content = fs.existsSync(f) ? `block:sha256:${sha256Hex(fs.readFileSync(f))}` : `block:${node.uses}`;
  } else if (kind === 'script') {
    // #40: a script node's content is the file it runs, not just the command line;
    // a `run` that names no file (an inline command) falls back to its text.
    const argv = String(node.run ?? '').trim().split(/\s+/);
    const file = argv.map((a) => path.resolve(rootDir, a.replace(/^\$PROJECT[\/]?/, ''))).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
    content = `script:${file ? `sha256:${sha256Hex(fs.readFileSync(file))}` : sha256Hex(String(node.run ?? ''))}:${canonicalJson(node.outputs ?? {})}`;
  }
  else if (kind === 'judge') content = `judge:${canonicalJson(node.test ?? {})}`;
  else if (kind === 'call') {
    const cf = path.join(rootDir, 'connectors', `${node.connector}.yaml`);
    content = `call:${String(node.connector ?? '')}:${sha256Hex(fs.existsSync(cf) ? fs.readFileSync(cf) : '')}`;
  } else if (kind === 'pipeline') content = `pipeline:${pipelineRecordPath(node.pipeline, rootDir)}:${pipelineSha(node.pipeline, rootDir)}`;
  let executor = null;
  let prompt = null;
  if (kind === 'agent') {
    const exec = resolveExecutor(doc, rootDir, node?.id ?? '');
    try {
      const p = path.join(rootDir, 'prompts', `${exec.executor}.md`);
      prompt = fs.existsSync(p) ? sha256Hex(fs.readFileSync(p)) : null;
    } catch { prompt = null; }
    executor = { executor: exec.executor, model: exec.model ?? null, prompt };
  }
  // The node's own bound inputs are part of the identity: the context file only
  // names the step and the recalled notes, so two different `with:` values would
  // otherwise share a context hash.
  const inputs = nodeWith && typeof nodeWith === 'object' ? canonicalJson(nodeWith) : null;
  return { kind, content, executor, prompt, inputs: inputs === null ? null : `sha256:${sha256Hex(inputs)}`, contextSha256: contextSha, params, credentials, timeoutS: stageTimeoutS ?? null };
}

// The candidates: earlier runs of the same flow that ended ok, each stage.end of
// this stage that carries a fingerprint.
function reuseCandidates({ rootDir, flowRecord, stage }) {
  const runsDir = path.join(rootDir, '.forge', 'runs');
  if (!fs.existsSync(runsDir)) return [];
  const out = [];
  for (const rid of fs.readdirSync(runsDir).sort()) {
    const file = path.join(runsDir, rid, 'events.jsonl');
    if (!fs.existsSync(file)) continue;
    let events;
    try { events = readEvents(file).events; } catch { continue; }
    if (!events.some((e) => e.type === 'run.end' && e.payload?.status === 'ok')) continue;
    if (!events.some((e) => e.type === 'run.start' && e.payload?.flow && flowRecord && path.resolve(String(e.payload.flow)) === path.resolve(String(flowRecord)))) continue;
    for (const e of events) {
      if (e.type !== 'stage.end' || e.stage !== stage || !e.payload?.fingerprint) continue;
      // #96 B: an instance's own fingerprint is a different thing from its node's
      if (e.payload?.fanout) continue;
      out.push(candidateOf({ runId: rid, event: e }));
    }
  }
  return out;
}

// The earlier step to reuse (its Submit), or null.
function findReusable({ rootDir, doc, node, flowRecord, nodeWith, contextSha, params, credentials, stageTimeoutS }) {
  const fp = fingerprint(stepParts({ rootDir, doc, node, flowRecord, nodeWith, contextSha, params, credentials, stageTimeoutS }));
  const candidate = chooseReuse({ fingerprint: fp, candidates: reuseCandidates({ rootDir, flowRecord, stage: node.id }) });
  return candidate ? { fingerprint: fp, candidate, submit: candidate.submit } : null;
}

// #96 B: the last finished stage.end of this fan-out node (same flow path, earlier
// run) whose items equal `items` — the record a `cache: reuse` node resumes from.
// Only a finished job counts, ok or failed; its successful instances are the ones
// `resumePlan` keeps; a failed instance is run again.
function previousJob(rootDir, flowRecord, stage, items) {
  const runsDir = path.join(rootDir, '.forge', 'runs');
  let names;
  try { names = fs.readdirSync(runsDir).sort().reverse(); } catch { return null; }
  for (const rid of names) {
    const file = path.join(runsDir, rid, 'events.jsonl');
    if (!fs.existsSync(file)) continue;
    let events;
    try { events = readEvents(file).events; } catch { continue; }
    if (!events.some((e) => e.type === 'run.start' && e.payload?.flow && flowRecord && path.resolve(String(e.payload.flow)) === path.resolve(String(flowRecord)))) continue;
    const ends = events.filter((e) => e.type === 'stage.end' && e.stage === stage && e.payload?.fanout && Array.isArray(e.payload.fanout.items));
    const last = ends[ends.length - 1];
    if (!last) continue;
    // only an unbroken attempt counts: an aborted run's job is not a basis to fill from
    if (events.some((e) => e.type === 'run.end' && e.payload?.status === 'aborted')) continue;
    return { run: rid, items: last.payload.fanout.items, okIndexes: last.payload.fanout.okIndexes ?? [], results: last.payload.fanout.results ?? {} };
  }
  return null;
}
