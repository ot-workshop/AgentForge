import fs from 'node:fs';
import path from 'node:path';
import { verifyChain } from './eventlog.js';
import { readEvents } from './eventlog.js';
import { replayJsonl, snapshot } from './project.js';
import { runLinear, runRerun, writeAbortRequest, writeAccept } from './run.js';
import { createServer } from './serve.js';
import { validateFlow, validateP0, loadYamlFile, applyStrictStart, strictStartFrom } from './validate.js';
import { appendEvents } from './append.js';
import { checkRefs } from './refs.js';
import { isStructuredError, structuredError } from './errors.js';

const USAGE = `forge <command> [options]
  replay --run <run_id> --format jsonl       全量投影
  incremental --run <run_id> --since <n>     增量投影（严格大于游标）
  verify-chain (--run <id> | --from-events-file <f>) [--json]
  snapshot --run <run_id>                    投影后的状态（JSON）
  verify --check-refs --run <run_id>         引用漂移检测（A7.2）
  append --run <run_id> --event-file <jsonl>  经锁与哈希链追加事件（A5.3）
  accept <run_id> --by <name> --decision pass|fail --criteria <ref> [--note <text>]
                                             人验收：记 gate.decision(actor=human)；run 必须是人开启的，
                                             --criteria 必须就是开启时登记的 --acceptance
  abort --run <run_id> --by <name> [--reason <text>]
                                             人触发的中止：停一个正在跑的 run，落
                                             stage.end(failed,E_STAGE_ABORTED,stoppedBy) → run.end(aborted)
  serve [--port <n>]                          Live（/healthz /snapshot /events）
  credential set <name> --stdin | --file <f> [--replace] [--note <text>]
                                             人把凭据放进本机文件（0600，默认 ~/.forge/credentials.json）；
                                             只收名字，从不回显值；已存在必须 --replace
  credential list                            名字 + 创建时间 + 被哪些 Flow 引用（没有值）
  credential rm <name>                       删一个（同样只报名字）
  memory list [--layer L1|L2] [--scope …]    项目记忆的文件清单（id/层/作用域/时间/首行摘要，无全文）
  memory search <query> [--k <n>]            按同样的打分检索（默认前 5 条，只打摘要）
  memory show <id>                          一条记忆的全文（frontmatter + 正文）
  validate <flow.yaml> [--json] [--strict-start]  块按 FORGE_ROOT，否则流程文件所在仓库
  run --run <run_id> --flow <path> [--stage-timeout <s>] [--runtime design] [--runtime-bin <path>]
                                             [--max-runtime-calls <n>] [--param k=v ...]
                                             （--param：flow 顶层 params 声明的参数，可重复；
                                               值按声明类型转换，只记录在 run.start.payload.params）
                                             [--by <name> --goal <text> --acceptance <ref>]
                                             （--by/--goal/--acceptance 三者一起给 = 人开启：run.start 记人、
                                               目标与验收标准，之后才能 forge accept；
                                             （--stage-timeout：每个节点的墙钟上限秒数，默认 120；
                                               --runtime design：只有 design 阶段改用本机真运行时，
                                               会出网、会产生模型调用；不给就是原来的假执行器）
`;

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) opts[key] = true;
      else {
        opts[key] = next;
        i++;
      }
    } else opts._.push(a);
  }
  return { cmd, opts };
}

function root() {
  return process.env.FORGE_ROOT ? path.resolve(process.env.FORGE_ROOT) : process.cwd();
}

function runFile(opts) {
  if (opts['from-events-file']) return path.resolve(opts['from-events-file']);
  const id = opts.run;
  if (!id || id === true) throw usageError('--run <run_id> or --from-events-file <file> required');
  return path.join(root(), '.forge', 'runs', String(id), 'events.jsonl');
}

// `--param k=v`, repeatable. The parser keeps the last occurrence of a flag, so the
// raw argv is scanned for every `--param` here; the first `=` splits name from value.
export function paramPairs(argv, opts = null) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let item = null;
    if (a === '--param') item = args[i + 1];
    else if (typeof a === 'string' && a.startsWith('--param=')) item = a.slice('--param='.length);
    else continue;
    if (typeof item !== 'string' || item === '' || item.startsWith('--')) {
      throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--param', ids: [], fix: { action: 'give every --param as k=v' } })], exitCode: 1 };
    }
    const eq = item.indexOf('=');
    if (eq <= 0) {
      throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: `--param ${item}`, ids: [], fix: { action: 'give every --param as k=v (a param name needs a value)' } })], exitCode: 1 };
    }
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  void opts;
  return out;
}

function usageError(msg) {
  const err = new Error(msg);
  err.exitCode = 2;
  return err;
}

function flowProjectDir(absFlow) {
  if (process.env.FORGE_ROOT) return path.resolve(process.env.FORGE_ROOT);
  let dir = path.dirname(absFlow);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'blocks'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return root();
    dir = up;
  }
}

function emitErrors(errors, json) {
  if (json) process.stdout.write(JSON.stringify({ errors }) + '\n');
  else for (const e of errors) process.stderr.write(`${e.code}: ${e.path || ''}${e.fix?.action ? ` — ${e.fix.action}` : ''}${Array.isArray(e.fix?.use) ? `（可用：${e.fix.use.join(' | ')}）` : ''}\n`);
}

// Credential objects (员工一号 7d5e5805): a person puts a value into this
// machine's file; Flow / task book / events only ever name it `cred://<name>`.
// Every branch reports the NAME and never the value. Returns the exit code, or
// throws the same error objects the other commands throw (so -e prints them the
// usual way).
// Project memory (#流水线:#27): read-only views over .forge/memory (written by
// #35). `list`/`search` print a one-line摘要 each — never the whole note; `show`
// prints one note in full. Nothing here writes: the files are the truth.
// #43 ②: the flow's start-node warnings, printed before a run so the person who
// started it sees them (a flow from before #43 keeps its `params`/`triggers` at the
// top level and has no start node). `validate` already reports the same ones.
// #43 ②: does the flow this run names lack a start node? One warning line, the same
// code `validate` reports — printed whatever else the flow declares (员工一号
// e7f35c67's follow-up: a legacy flow without params must not be silent either).
function missingStartWarnings(rootDir, flowArg) {
  try {
    if (!flowArg || flowArg === true) return [];
    const file = path.resolve(rootDir, String(flowArg));
    if (!fs.existsSync(file)) return [];
    const doc = loadYamlFile(file);
    if (!doc || Array.isArray(doc) || typeof doc !== 'object') return [];
    return validateFlow(doc, { file: String(flowArg), p0: false, projectDir: rootDir, strictStart: true })
      .filter((e) => e.code === 'E_START_REQUIRED')
      .map((e) => `forge: warn: ${e.code}: ${e.fix?.action ?? 'add a start node'}`);
  } catch {
    return [];
  }
}

function startWarnings(rootDir, flowArg) {
  try {
    if (!flowArg || flowArg === true) return [];
    const file = path.resolve(rootDir, String(flowArg));
    if (!fs.existsSync(file)) return [];
    const doc = loadYamlFile(file);
    if (!doc || Array.isArray(doc) || typeof doc !== 'object') return [];
    return validateFlow(doc, { file: String(flowArg), p0: false, projectDir: rootDir })
      .filter((e) => e.code === 'E_START_REQUIRED')
      .map((e) => `forge: warn: ${e.code}: ${e.fix?.action ?? 'add a start node'}`);
  } catch {
    return [];
  }
}

async function memoryCommand(opts, json) {
  const Mem = await import('./memory.js');
  const action = opts._[0] ?? null;
  const one = (line) => (line.length > 100 ? `${line.slice(0, 100)}…` : line);
  if (action === 'list') {
    const layer = opts.layer === undefined || opts.layer === true ? null : String(opts.layer);
    const scope = opts.scope === undefined || opts.scope === true ? null : String(opts.scope);
    const notes = Mem.loadNotes(root())
      .filter((n) => (layer ? n.meta.layer === layer : true) && (scope ? n.meta.scope === scope : true))
      .sort((a, b) => String(b.meta.at ?? '').localeCompare(String(a.meta.at ?? '')));
    if (json) {
      process.stdout.write(JSON.stringify({ v: 1, notes: notes.map((n) => ({ id: n.id, layer: n.meta.layer, scope: n.meta.scope, owner: n.meta.owner, stage: n.meta.stage, at: n.meta.at ?? null, supersedes: n.meta.supersedes ?? [], conflicts: n.conflicts ?? [], summary: one(n.body.replace(/\s+/g, ' ')) })) }) + '\n');
      return 0;
    }
    process.stdout.write(`memory: ${Mem.memoryDir(root())}${notes.length ? '' : '（空）'}\n`);
    for (const n of notes) process.stdout.write(`${n.id}  ${n.meta.layer} ${n.meta.scope}/${n.meta.owner}  ${n.meta.at ?? '-'}  ${n.conflicts?.length ? '[conflict] ' : ''}${one(n.body.replace(/\s+/g, ' '))}\n`);
    return 0;
  }
  if (action === 'search') {
    const query = opts._.slice(1).join(' ');
    if (!query.trim()) throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'memory search', ids: [], fix: { action: 'give a query: `forge memory search <words>`' } })], exitCode: 1 };
    const k = opts.k === undefined || opts.k === true ? Mem.RECALL_K : Number(opts.k);
    if (!Number.isInteger(k) || k < 1 || k > 50) throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--k', ids: [], fix: { action: '--k is 1..50' } })], exitCode: 1 };
    const hits = Mem.recall({ rootDir: root(), stage: 'cli', query, k, readable: () => true });
    if (json) {
      process.stdout.write(JSON.stringify({ v: 1, query, hits: hits.map((h) => ({ id: h.id, score: Number(h.score.toFixed(4)), layer: h.layer, scope: h.scope, summary: one(h.body.replace(/\s+/g, ' ')) })) }) + '\n');
      return 0;
    }
    if (!hits.length) process.stdout.write('memory: no notes yet\n');
    for (const h of hits) process.stdout.write(`${h.id}  ${h.score.toFixed(3)}  ${h.layer} ${h.scope}  ${one(h.body.replace(/\s+/g, ' '))}\n`);
    return 0;
  }
  if (action === 'show') {
    const id = opts._[1];
    if (!id) throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'memory show', ids: [], fix: { action: 'pass a note id from `forge memory list`' } })], exitCode: 1 };
    const f = path.join(Mem.memoryDir(root()), `${id}.md`);
    if (!/^[A-Za-z0-9._-]+$/.test(id) || !fs.existsSync(f)) throw { errors: [structuredError({ code: 'E_FILE_NOT_FOUND', severity: 'block', locatable: false, path: `memory ${id}`, ids: [id], fix: { action: 'pass a note id from `forge memory list`' } })], exitCode: 1 };
    const text = fs.readFileSync(f, 'utf8');
    process.stdout.write(json ? JSON.stringify({ v: 1, id, text }) + '\n' : text);
    return 0;
  }
  throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: `memory ${action ?? ''}`.trim(), ids: [], fix: { action: 'use `forge memory list|search|show`' } })], exitCode: 1 };
}

async function credentialCommand(opts, json) {
  const Cred = await import('./credentials.js');
  const action = opts._[0] ?? null;
  const name = opts._[1] ?? null;
  if (action === 'list') {
    if (opts._.length > 1) throw { errors: [Cred.credError('E_INVALID_ARGS', 'credential list takes no name', 'list every registered credential')], exitCode: 1 };
    const store = Cred.storePath(root());
    const listed = Cred.listCredentials({ rootDir: root() });
    if (json) {
      process.stdout.write(JSON.stringify({ v: 1, path: store, credentials: listed }) + '\n');
    } else {
      process.stdout.write(`credentials: ${store}${listed.length ? '' : '（空）'}\n`);
      for (const c of listed) process.stdout.write(`${c.name}  created ${c.created_at || 'unknown'}  refs ${c.refs.length ? c.refs.join(', ') : '-'}\n`);
    }
    return 0;
  }
  if (action === 'rm') {
    if (!name || opts._.length > 2) throw { errors: [Cred.credError('E_INVALID_ARGS', 'credential rm', 'credential rm takes exactly one name')], exitCode: 1 };
    const res = Cred.removeCredential({ rootDir: root(), name });
    process.stdout.write(json ? JSON.stringify({ v: 1, removed: res.name }) + '\n' : `removed ${res.name}\n`);
    return 0;
  }
  if (action === 'set') {
    if (!name || opts._.length > 2) throw { errors: [Cred.credError('E_INVALID_ARGS', 'credential set', 'credential set takes exactly one name')], exitCode: 1 };
    const fromStdin = !!opts.stdin;
    const fromFile = typeof opts.file === 'string' && opts.file !== '';
    if (fromStdin === fromFile) throw { errors: [Cred.credError('E_INVALID_ARGS', 'credential set', 'give the value with --stdin or --file <f>, not both and not neither')], exitCode: 1 };
    if (opts.replace && opts.replace !== true) throw { errors: [Cred.credError('E_INVALID_ARGS', '--replace', '--replace takes no value')], exitCode: 1 };
    let value;
    if (fromFile) {
      const f = path.resolve(String(opts.file));
      if (!fs.existsSync(f)) throw { errors: [Cred.credError('E_FILE_NOT_FOUND', '--file <path>', 'pass an existing file holding the value')], exitCode: 1 };
      value = Cred.readValueFile(f);
    } else {
      value = Cred.readValueStdin();
    }
    const note = typeof opts.note === 'string' ? opts.note : '';
    const res = Cred.setCredential({ rootDir: root(), name, value, replace: opts.replace === true, note });
    process.stdout.write(json ? JSON.stringify({ v: 1, stored: res.name, replaced: res.replaced }) + '\n' : `${res.replaced ? 'replaced' : 'stored'} ${res.name}\n`);
    return 0;
  }
  throw { errors: [Cred.credError('E_INVALID_ARGS', `credential ${action ?? ''}`.trim(), 'use `forge credential set|list|rm`')], exitCode: 1 };
}

export async function main(argv = process.argv.slice(2)) {
  const { cmd, opts } = parseArgs(argv);
  // The option parser keeps only the last `--param`; run needs all of them (#28).
  const rawArgv = argv;
  const json = !!opts.json || opts.format === 'jsonl' ? !!opts.json : false;
  try {
    switch (cmd) {
      case 'replay': {
        const { events } = readEvents(runFile(opts));
        process.stdout.write(replayJsonl(events, 0));
        return 0;
      }
      case 'incremental': {
        const since = Number(opts.since ?? 0);
        if (!Number.isInteger(since) || since < 0) throw usageError('--since must be a non-negative integer');
        const { events } = readEvents(runFile(opts));
        process.stdout.write(replayJsonl(events, since));
        return 0;
      }
      case 'verify-chain': {
        const res = verifyChain(runFile(opts));
        if (!res.ok) {
          emitErrors(res.errors, json);
          return 1;
        }
        if (json) process.stdout.write(JSON.stringify({ ok: true, lastSeq: res.lastSeq }) + '\n');
        return 0;
      }
      case 'run': {
        // `forge run` takes its flow as `--flow <path>` (v2.4 appendix A). A
        // positional argument used to be dropped silently and the default
        // three stages ran instead; refuse it as a block error, not a crash.
        if (opts._.length) {
          throw {
            errors: [
              structuredError({
                code: 'E_INVALID_ARGS',
                severity: 'block',
                locatable: false,
                path: `run ${opts._.join(' ')}`,
                ids: [],
                fix: { action: 'pass the flow with --flow <path>', got: opts._ },
              }),
            ],
            exitCode: 1,
          };
        }
        // A `--flow` that names no file is refused too: it used to fall back to
        // the default three stages with `flow: null` and still create a run.
        // (No `--flow` remains the explicit default-stages form.)
        let flowPath = null;
        if (opts.flow === true) throw usageError('--flow needs a path');
        if (opts.flow) {
          flowPath = path.resolve(opts.flow);
          if (!fs.existsSync(flowPath)) {
            throw {
              errors: [
                structuredError({
                  code: 'E_FILE_NOT_FOUND',
                  severity: 'block',
                  locatable: false,
                  path: `--flow ${opts.flow}`,
                  ids: [],
                  fix: { action: 'pass an existing flow file inside the project root', path: flowPath },
                }),
              ],
              exitCode: 1,
            };
          }
        }
        // M2-B: the real runtime is opt-in. Without `--runtime`, nothing about
        // this path changes: the fake runner runs all three stages, no network.
        // #37: any ONE agent node may run on the real runtime (the collection
        // template runs `analyze`); everything else keeps its own executor. The name
        // is held to the flow's own nodes by runLinear before anything is written.
        const runtimeStage = opts.runtime && opts.runtime !== true ? String(opts.runtime) : null;
        // `--runtime` with no value: the parser saw the next word as its value and
        // the word after it as a stray argument — refuse rather than run every stage.
        const runtimeBare = rawArgv[rawArgv.length - 1] === '--runtime';
        if (opts.runtime === true || runtimeBare) {
          throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--runtime', ids: [], fix: { action: '--runtime names one agent node of the flow (e.g. design, analyze)', supported: ['design', 'analyze', 'digest'] } })], exitCode: 1 };
        }
        // A name the flow does not have is refused by runLinear (it knows the nodes).
        if (false) {
          throw {
            errors: [
              structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--runtime', ids: [], fix: { action: '--runtime names one agent node of the flow (e.g. design, analyze)', supported: ['design', 'analyze', 'digest'] } }),
            ],
            exitCode: 1,
          };
        }
        const maxCalls = opts['max-runtime-calls'] === undefined || opts['max-runtime-calls'] === true ? undefined : Number(opts['max-runtime-calls']);
        if (maxCalls !== undefined && (!Number.isInteger(maxCalls) || maxCalls < 1)) {
          throw {
            errors: [
              structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--max-runtime-calls', ids: [], fix: { action: 'pass a positive integer' } }),
            ],
            exitCode: 1,
          };
        }
        const stageTimeout = opts['stage-timeout'] === undefined || opts['stage-timeout'] === true ? undefined : Number(opts['stage-timeout']);
        if (stageTimeout !== undefined && (!Number.isInteger(stageTimeout) || stageTimeout < 1)) {
          throw {
            errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--stage-timeout', ids: [], fix: { action: 'pass a positive integer number of seconds' } })],
            exitCode: 1,
          };
        }
        // Node lifecycle §6: --by + --goal + --acceptance together open the run as a
        // person; any one of them alone is a usage error (no half-opened run).
        const by = opts.by === undefined ? null : opts.by === true ? null : String(opts.by);
        const goal = opts.goal === undefined ? null : opts.goal === true ? null : String(opts.goal);
        const acceptance = opts.acceptance === undefined ? null : opts.acceptance === true ? null : String(opts.acceptance);
        const given = [by, goal, acceptance].filter((x) => x !== null).length;
        if (given > 0 && given < 3) throw usageError('--by, --goal and --acceptance go together (a person opens a run with its acceptance criteria)');
        // #37: `--agent-bin <stage>=<path>` runs that one agent node on that binary
        // (a per-node pin: the template's agent nodes each name their own executor).
        const agentBins = {};
        for (let i = 0; i < rawArgv.length - 1; i++) {
          if (rawArgv[i] !== '--agent-bin') continue;
          const [stage, bin] = String(rawArgv[i + 1]).split('=');
          if (!stage || !bin) throw usageError('--agent-bin <stage>=<path>');
          agentBins[stage] = bin;
        }
        // #43 ②: the flow's start-node warning on stderr, for EVERY flow without one
        // (whether or not it also carries top-level params); with --strict-start the
        // flow is refused by runLinear instead, as a block.
        if (!strictStartFrom(opts['strict-start'] === true)) {
          for (const line of missingStartWarnings(root(), opts.flow)) process.stderr.write(line + '\n');
        }
        const res = await runLinear({
          rootDir: root(),
          agentBins,
          // #36: a sub-pipeline node starts a child run with `forge run`; the child
          // records which run, stage and turn started it (`run.start.payload.parent`).
          parent: opts.parent === undefined || opts.parent === true
            ? null
            : (() => { const [run_id, stage, iteration] = String(opts.parent).split(':'); return { run_id, stage, iteration: Number(iteration) || 1 }; })(),
          // --runtime-bin <path> pins the binary of the --runtime stage (#26), as does
          // a $FORGE_RUNTIME_BIN already set for the CLI; without a pin that stage
          // runs the binary its executor names.
          runtimeBin: opts['runtime-bin'] && opts['runtime-bin'] !== true ? String(opts['runtime-bin']) : undefined,
          // --runtime-bin, or a FORGE_RUNTIME_BIN already set for the CLI, is a pin:
          // the --runtime node runs that binary instead of its executor's.
          runtimePinned: Boolean(opts['runtime-bin'] && opts['runtime-bin'] !== true) || Boolean(process.env.FORGE_RUNTIME_BIN),
          runtimePinnedWasFlag: Boolean(opts['runtime-bin'] && opts['runtime-bin'] !== true),
          // #28: --param k=v (repeatable). Names/types are checked against the
          // flow's declarations in runLinear, before anything is written.
          params: paramPairs(rawArgv),
          // #43 ②: `--strict-start` (or FORGE_STRICT_START=1) refuses a flow without a
          // start node instead of warning about it.
          strictStart: strictStartFrom(opts['strict-start'] === true),
          // #39: `forge run` is a person's start; the scheduler passes its own record.
          trigger: { type: 'manual', at: new Date().toISOString() },
          stageTimeoutS: stageTimeout,
          openedBy: by ? { name: by, goal, acceptance } : null,
          flowPath,
          fake: process.env.FORGE_FAKE ?? null,
          runId: opts.run && opts.run !== true ? String(opts.run) : undefined,
          allowDrift: !!opts['allow-drift'],
          // #48: with a pin, the pinned program IS the executor's binary — the argv
          // must stay the node's executor's (a claude binary got opencode's
          // `--archived` otherwise). The pin never changes which argv is used.
          // #72: a `FORGE_RUNTIME_BIN` that is a PATH is a pin; one that is a NAME is the
          // run's own record of the node's executor, not a pin. Passing it here made an
          // agent node read as pinned, and src/run.js then handed its runtime the
          // executor's name as if it were a program.
          runtime: runtimeStage ? { stage: runtimeStage, bin: process.env.FORGE_RUNTIME_BIN && process.env.FORGE_RUNTIME_BIN.includes('/') ? process.env.FORGE_RUNTIME_BIN : null } : null,
          maxRuntimeCalls: maxCalls,
        });
        // One shape for both modes: -e prints a JSON error object; plain forks
        // print the `code: path` line (as before). A beforeWrite refusal has no run
        // dir, so this is the only way the caller learns why nothing ran.
        if (res.exitCode !== 0 && res.error && (json || res.beforeWrite || res.errorSeverity !== 'silent')) emitErrors([res.error], json);
        return res.exitCode;
      }
      case 'rerun': {
        // `forge rerun --run <原 run_id> [--from <stage>] [--flow <path>] [--run <new id>]`
        // (#流水线:#18): a new run that continues the original one from its failed step.
        if (opts._.length) {
          throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: `rerun ${opts._.join(' ')}`, ids: [], fix: { action: 'name the original run with --run <id>', got: opts._ } })], exitCode: 1 };
        }
        const originalRunId = opts.run && opts.run !== true ? String(opts.run) : null;
        if (!originalRunId) throw usageError('rerun needs --run <原 run_id>');
        if (opts.from === true) throw usageError('--from needs a stage name');
        if (opts.flow === true) throw usageError('--flow needs a path');
        const newRunId = opts['new-run'] && opts['new-run'] !== true ? String(opts['new-run']) : null;
        const stageTimeoutS = opts['stage-timeout'] === undefined || opts['stage-timeout'] === true ? undefined : Number(opts['stage-timeout']);
        if (stageTimeoutS !== undefined && (!Number.isInteger(stageTimeoutS) || stageTimeoutS < 1)) {
          throw { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: '--stage-timeout', ids: [], fix: { action: 'pass a positive integer number of seconds' } })], exitCode: 1 };
        }
        const res = await runRerun({
          rootDir: root(),
          originalRunId,
          fromStage: opts.from ? String(opts.from) : null,
          flowPath: opts.flow ? path.resolve(String(opts.flow)) : null,
          fake: process.env.FORGE_FAKE ?? null,
          runId: newRunId,
          acceptFlowChange: !!opts['accept-flow-change'],
          stageTimeoutS: stageTimeoutS,
        });
        if (res.exitCode !== 0 && res.error && (json || res.beforeWrite)) emitErrors([res.error], json);
        return res.exitCode;
      }
      case 'validate': {
        const file = opts._[0];
        if (!file) throw usageError('validate <flow.yaml>');
        const abs = path.resolve(file);
        if (!fs.existsSync(abs)) {
          const e = {
            errors: [
              structuredError({ code: 'E_FILE_NOT_FOUND', severity: 'block', locatable: false, path: abs, ids: [], fix: { action: 'pass an existing file', path: abs } }),
            ],
            exitCode: 1,
          };
          throw e;
        }
        const doc = loadYamlFile(abs);
        const p0Errors = validateP0(doc, { file });
        const sev = opts.severity && opts.severity !== true ? String(opts.severity) : null;
        // Same project root as `run`: block/agent/check lookups follow
        // `FORGE_ROOT` (or the cwd) rather than the flow file's location,
        // so a flow in another directory is judged against the same
        // blocks/ that `forge run --flow <path>` would use.
        // `validate <file>` judges the file against the repository that file
        // lives in (nearest ancestor with blocks/); `FORGE_ROOT` wins when set,
        // and cwd is the last resort. This keeps `validate` and `run` on the
        // same blocks/ wherever the caller's cwd is.
        const strict = strictStartFrom(opts['strict-start'] === true);
        let errors = p0Errors.length ? p0Errors : validateFlow(doc, { file, p0: false, projectDir: flowProjectDir(abs), strictStart: strict });
        // #43 ②: `--strict-start` (or FORGE_STRICT_START=1) refuses a flow with no
        // start node instead of warning about it.
        errors = applyStrictStart(errors, strict);
        // The CLI names the file as the caller did, not as an absolute path
        // (the canvas route compares its JSON against this output).
        errors = errors.map((e) => (e.path && String(e.path).startsWith(abs + '#') ? { ...e, path: file + String(e.path).slice(abs.length) } : e));
        if (sev) errors = errors.filter((e) => e.severity === sev);
        const block = errors.filter((e) => e.severity === 'block');
        if (json || errors.length) emitErrors(errors, json);
        else process.stdout.write(JSON.stringify({ errors: [] }) + '\n');
        return block.length ? 1 : 0;
      }
      case 'verify': {
        if (!opts['check-refs']) throw usageError('verify --check-refs --run <run_id>');
        const res = checkRefs({ rootDir: root(), runId: opts.run });
        if (!res.ok) emitErrors(res.errors, json);
        else if (json) process.stdout.write(JSON.stringify({ ok: true }) + '\n');
        return res.ok ? 0 : 1;
      }
      case 'accept': {
        // Node lifecycle §6: only the person accepts, against the criteria the
        // run was opened with. `--by` is never filled in here.
        // `forge accept <run_id>` takes the id positionally (node-lifecycle §6);
        // `--run <id>` is accepted too, as on the other commands.
        const runArg = opts._.length ? String(opts._[0]) : opts.run === undefined || opts.run === true ? null : String(opts.run);
        if (!runArg) throw usageError('accept <run_id> (or --run <run_id>) required');
        if (opts._.length > 1) throw usageError('accept takes one run id');
        if (opts.by === undefined || opts.by === true) throw usageError('--by <name> required: who is accepting this run');
        if (opts.decision === undefined || opts.decision === true) throw usageError('--decision pass|fail required');
        if (opts.criteria === undefined || opts.criteria === true) throw usageError('--criteria <ref> required: the acceptance registered on run.start');
        if (opts.note === true) throw usageError('--note needs text');
        const res = writeAccept({ rootDir: root(), runId: runArg, name: String(opts.by), decision: String(opts.decision), criteriaRef: String(opts.criteria), note: opts.note === undefined ? '' : String(opts.note) });
        if (res.error) {
          emitErrors([res.error], json);
          return res.exitCode;
        }
        if (json) process.stdout.write(JSON.stringify({ ok: true, run_id: res.runId, seq: res.seq }) + '\n');
        else process.stdout.write(`accepted: run ${res.runId} seq ${res.seq}\n`);
        return 0;
      }
      case 'abort': {
        // Node lifecycle §3: only a person stops a run, and says who. `--by` is
        // never filled in by this command; a missing name is a refusal.
        if (opts.run === undefined || opts.run === true) throw usageError('--run <run_id> required');
        if (opts.by === undefined || opts.by === true) throw usageError('--by <name> required: who is stopping this run');
        if (opts.reason === true) throw usageError('--reason needs text');
        const res = writeAbortRequest({ rootDir: root(), runId: String(opts.run), name: String(opts.by), reason: opts.reason === undefined ? '' : String(opts.reason) });
        if (res.error) {
          emitErrors([res.error], json);
          return res.exitCode;
        }
        if (json) process.stdout.write(JSON.stringify({ ok: true, run_id: res.runId, request: res.request }) + '\n');
        else process.stdout.write(`abort requested: run ${res.runId} by ${res.request.name}${res.request.reason ? ` (${res.request.reason})` : ''}\n`);
        return 0;
      }
      case 'append': {
        const res = appendEvents({ rootDir: root(), runId: opts.run, eventFile: opts['event-file'] });
        if (json) process.stdout.write(JSON.stringify(res) + '\n');
        return 0;
      }
      case 'serve': {
        const port = Number(opts.port ?? process.env.FORGE_PORT ?? 8787);
        const server = createServer({ rootDir: root(), port, strictStart: strictStartFrom(opts['strict-start'] === true) });
        server.listen(port, '127.0.0.1', () => {
          process.stderr.write(`forge serve: http://127.0.0.1:${port}\n`);
        });
        // #99: a port that is already taken is a startup failure, not something to
        // idle on. Without this the process stayed alive (open handles, no exit)
        // while nothing listened, and `start.sh`'s liveness check passed because the
        // pid was alive — the deployed 58654 served nothing for 80 minutes.
        server.on('error', (err) => {
          process.stderr.write(`forge serve: cannot listen on 127.0.0.1:${port}: ${err && err.code ? err.code : err}\n`);
          process.exit(1);
        });
        const stop = () => server.close(() => process.exit(0));
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        return null;
      }
      case 'credential': {
        return credentialCommand(opts, json);
      }
      case 'memory': {
        return memoryCommand(opts, json);
      }
      case 'snapshot': {
        const { events } = readEvents(runFile(opts));
        process.stdout.write(JSON.stringify(snapshot(events)) + '\n');
        return 0;
      }
      default:
        process.stderr.write(USAGE);
        return 2;
    }
  } catch (e) {
    if (e.errors && Array.isArray(e.errors) && e.errors.every(isStructuredError)) {
      emitErrors(e.errors, json);
      return e.exitCode ?? 1;
    }
    if (e.exitCode === 2) {
      process.stderr.write(`forge: ${e.message}\n`);
      return 2;
    }
    // Uncaught internal error: crash path, exit 2, one line on stderr (A5.8).
    process.stderr.write(`forge: internal error: ${e.message}\n`);
    return 2;
  }
}
