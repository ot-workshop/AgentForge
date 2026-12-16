// Read-only Live server (P0): /healthz, /snapshot, /events?since=N (SSE).
// Every frame is `data: <one projected event JSON>\n\n`; no event:/id:/retry:
// lines (v2.4 A2.4a). Non-empty result sets keep streaming until the client
// closes; empty result sets end the response immediately (A2.4b).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { readProjects, pickProject as pickOneProject, projectRefusal, projectSwitches, PROJECTS_FILE } from './projects.js';
import { fileURLToPath } from 'node:url';
import { readEvents } from './eventlog.js';
import { snapshot, project } from './project.js';
import { structuredError } from './errors.js';
import { scanBlocks, validateText, readBody, MAX_VALIDATE_BYTES } from './canvas-api.js';
import { buildHomerContext, askHomer, proposeFlow, appendChat, readChat, listChat, sessionFileSafe, DEFAULT_SESSION, timeoutSentence } from './homer.js';
import { runLinear, resolveExecutor } from './run.js';
import { detectRuntimes } from './runtime/detect.js';
import { PROVIDER_EXECUTORS, writeProvider, clearProvider, providerStatus } from './runtime/providers.mjs';
import { scheduledFlows, readLastFired, writeLastFired, dueStarts } from './triggers.js';
import { acquireFlowLock, flowLockHolders, flowConcurrency } from './flow-locks.js';
import { enqueueRun, takeNextQueued, cancelQueued, queueList, readQueueEntryById } from './run-queue.js';
import { startNodeOf } from './flow-start.js';
import { loadNotesUncached } from './memory.js';
import { memoryView, rolesView } from './memory-view.js';
import { resolveArtifact, previewKind } from './artifacts.js';
import { buildBundle, runEvents } from './bundle.js';
import { validRunId, RUN_ID_HINT } from './run-id.js';
import { parseYaml } from './yamlish.js';
import { validateFlow, validateP0, applyStrictStart, strictStartFrom } from './validate.js';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const UI_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// The deploy version the served runs belong to (#流水线:#16). A deployed tree is
// either the sha directory itself (`deploy.sh` starts `serve` from `<root>/<sha>/`) or
// is reached through the deploy root's `current` link; both are the merged sha, so both
// are tried, most specific first. A dev checkout (neither name is a sha) is "unknown"
// rather than a guess.
export function deployVersion(rootDir) {
  const named = (p) => {
    try {
      const base = path.basename(fs.realpathSync(p));
      return /^[0-9a-f]{7,40}$/i.test(base) ? base : null;
    } catch {
      return null;
    }
  };
  return named(rootDir) ?? named(path.join(rootDir, 'current'));
}

function loadAllRuns(rootDir) {
  const runsDir = path.join(rootDir, '.forge', 'runs');
  const out = [];
  if (!fs.existsSync(runsDir)) return out;
  for (const id of fs.readdirSync(runsDir).sort()) {
    const file = path.join(runsDir, id, 'events.jsonl');
    if (!fs.existsSync(file)) continue;
    try {
      out.push({ id, ...readEvents(file), mtime: fs.statSync(file).mtimeMs });
    } catch {
      /* a run being written is skipped for this poll; it appears next tick */
    }
  }
  return out;
}

function merged(runs) {
  return runs.flatMap((r) => r.events).sort((a, b) => a.seq - b.seq);
}

// #32 step 3: `POST /run` lets the canvas start a run with parameters. It is OFF by
// default — anyone who can open /ui could otherwise start processes and write runs
// on this machine. Enable it with createServer({ allowRun: true }) or
// FORGE_ALLOW_RUN=1 (local development; 18991 leaves it unset).
function runsAllowed(allowRun) {
  if (allowRun !== undefined) return allowRun === true;
  return process.env.FORGE_ALLOW_RUN === '1';
}

// #90: the canvas may ask for a REAL run (each node's own executor and model, which may
// cost money or use a credential on this machine). That is a deployment decision and
// off unless the server is started with `REAL_RUN=1` — and never falls back silently:
// `real` on a server without it is a 403 that says so.
// `FORGE_AGENT_BIN="stage=/path/to/program[;stage2=/path/to/program2]"` — the same
// per-node pin the CLI takes as `--agent-bin` (a real run's node keeps its own
// executor; only its program is the one the person named).
function agentBinsFromEnv(env = process.env) {
  const out = {};
  for (const item of String(env.FORGE_AGENT_BIN ?? '').split(';')) {
    const i = item.indexOf('=');
    if (i <= 0) continue;
    const stage = item.slice(0, i).trim();
    const bin = item.slice(i + 1).trim();
    if (stage && bin && path.isAbsolute(bin)) out[stage] = bin;
  }
  return out;
}

// #93: the canvas may change a project's 跑/改 switches (never its name or root), but
// only on a server started with `PROJECTS_EDIT=1`: an unsigned page that can widen its
// own permissions is no permission at all.
function projectsEditable(env = process.env) {
  return env.PROJECTS_EDIT === '1';
}

// The table with the page's switches beside each project.
function projectsView(projects, current = null) {
  return projects.map((p) => ({ name: p.name, root: p.root, run: p.run, write: p.write, switches: projectSwitches(p).text, current: current ? p.name === current.name : p === projects[0] }));
}

// #93: `PUT /projects` changes a project's 跑/改 switches — never its name or root,
// never an unknown field. Only on a server started with `PROJECTS_EDIT=1`, only for a
// server that HAS a table (a default project has no file to change), and written back
// to `<root>/projects.json` in the two-switch form. The change is live at once (each
// request reads the table).
function putProjects(req, res, { rootDir, projects, env }) {
  const refuse = (status, code, action, extra = {}) => sendJson(res, status, { errors: [structuredError({ code, severity: 'block', locatable: false, path: 'PUT /projects', ids: [], fix: { action, ...extra } })] });
  if (!projectsEditable(env)) return refuse(403, 'E_PROJECTS_READ_ONLY', 'this server does not let the page change project permissions (start it with PROJECTS_EDIT=1)');
  if (projects.length === 1 && projects[0].self) return refuse(400, 'E_PROJECTS_FILE', 'this server has no projects.json (a single project); a change goes in the deployment file');
  if (!fs.existsSync(path.join(rootDir, PROJECTS_FILE))) return refuse(400, 'E_PROJECTS_FILE', 'this server has no projects.json; a change goes in the deployment\'s file');
  return readBody(req, 64 * 1024).then((body) => {
    let input;
    try { input = JSON.parse(body); } catch { input = null; }
    if (!input || typeof input !== 'object' || !Array.isArray(input.projects)) return refuse(400, 'E_INVALID_ARGS', 'send {"projects": [{"name", "run", "write"}]}');
    const byName = new Map(projects.map((p) => [p.name, p]));
    const next = [];
    const seen = new Set();
    for (const [i, p] of input.projects.entries()) {
      if (!p || typeof p !== 'object') return refuse(400, 'E_INVALID_ARGS', `projects[${i}] is {name, run, write}`);
      const extra = Object.keys(p).filter((k) => !['name', 'run', 'write'].includes(k));
      if (extra.length) return refuse(400, 'E_INVALID_ARGS', `projects[${i}] may change only run and write (not ${extra.join(', ')})`, { fields: extra });
      if (typeof p.name !== 'string' || !byName.has(p.name)) return refuse(400, 'E_INVALID_ARGS', `projects[${i}].name is one of ${[...byName.keys()].join(', ')} (name and root are not changed here)`, { available: [...byName.keys()] });
      if (seen.has(p.name)) return refuse(400, 'E_INVALID_ARGS', `projects[${i}].name "${p.name}" is listed twice`);
      if (typeof p.run !== 'boolean' || typeof p.write !== 'boolean') return refuse(400, 'E_INVALID_ARGS', `projects[${i}].run and .write are true or false`);
      seen.add(p.name);
      next.push({ name: p.name, run: p.run, write: p.write });
    }
    if (seen.size !== byName.size) return refuse(400, 'E_INVALID_ARGS', `every project of the table is listed (${[...byName.keys()].join(', ')})`, { missing: [...byName.keys()].filter((n) => !seen.has(n)) });
    // write back in the long form (run + write), keeping each project's root as it was
    const file = path.join(rootDir, PROJECTS_FILE);
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return refuse(500, 'E_PROJECTS_FILE', 'the project table cannot be read; fix it by hand'); }
    if (!doc || !Array.isArray(doc.projects)) return refuse(500, 'E_PROJECTS_FILE', 'the project table is malformed; fix it by hand');
    const changed = doc.projects.map((p) => {
      const n = next.find((x) => x.name === p.name);
      return n ? { ...p, run: n.run, write: n.write, ...(Object.hasOwn(p, 'writable') ? { writable: n.run && n.write } : {}) } : p;
    });
    try {
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ ...doc, projects: changed }, null, 2) + '\n');
      fs.renameSync(tmp, file);
    } catch (e) {
      return refuse(500, 'E_PROJECTS_FILE', 'the project table could not be written', { detail: String(e?.message ?? e).slice(0, 200) });
    }
    const after = readProjects(rootDir);
    if (after.error) return sendJson(res, 500, { errors: [after.error] });
    return sendJson(res, 200, { editable: true, projects: projectsView(after.projects) });
  }).catch((e) => refuse(400, 'E_INVALID_ARGS', 'the request body could not be read', { detail: String(e?.message ?? e).slice(0, 200) }));
}

function realRunsAllowed(env = process.env) {
  return env.REAL_RUN === '1';
}

// #103 (shangxinha: 「只同时运行一个流水线…给我调成至少支持同时运行十个版本」): the
// canvas may start several runs at once — up to CANVAS_RUNS (default 10, tunable with
// FORGE_RUN_CONCURRENCY) in this process. A same-flow limit is still the flow's own
// `concurrency` (start node); this is only the server-wide count of canvas runs.
const CANVAS_RUNS_DEFAULT = 10;
function canvasRunsLimit(env = process.env) {
  const n = Number(env.FORGE_RUN_CONCURRENCY);
  return Number.isInteger(n) && n > 0 ? n : CANVAS_RUNS_DEFAULT;
}
const RUN_LOCK = { busy: 0 };

// #36: when every run in the snapshot is closed, the deframer (the function that
// finds message boundaries in a never-ending `/events` stream) can close at once.
// A sub-pipeline node whose child was started with `wait: async` is not closed
// from the parent's point of view, even when the parent's own run.end is written:
// the stream must wait for the child's own end. A child run of a parent that is
// still streaming counts as part of that parent.
// `snap` is a `snapshot()` result: its `runs[].stages[]` cells carry the
// `stage.end` payload (status + submit) the body of `/snapshot` already shows.
export function pipelineAsyncOpen(snap, events) {
  // A run is "open" while its `run.end` has not been written (the same reading as
  // the records list), and a child run is whatever names it in run.start.parent.
  const rows = new Map();
  const row = (id) => { if (!rows.has(id)) rows.set(id, { end: false, started: null, asyncChildren: [] }); return rows.get(id); };
  for (const run of snap?.runs ?? []) row(run.run_id);
  for (const item of project(events, 0)) {
    const r = row(item.run_id);
    if (item.type === 'run.end') r.end = true;
    if (item.type === 'run.start' && item.payload?.parent?.run_id) r.started = String(item.payload.parent.run_id);
    // The async link is in the node's stage.end submit (the snapshot cell shows it).
    // The child's own row exists as soon as the child started, even if nothing in
    // this stream wrote a run.end for it yet.
    if (item.type === 'stage.end' && item.payload?.submit?.outputs?.sub_pipeline?.wait === 'async') {
      const childId = String(item.payload.submit.outputs.sub_pipeline.run_id);
      r.asyncChildren.push(childId);
      row(childId);
    }
  }
  const openAsync = (id) => {
    const r = rows.get(id);
    if (!r) return false;
    for (const childId of r.asyncChildren) {
      const child = rows.get(childId);
      if (child && !child.end) return true;
    }
    for (const [cid, cr] of rows) if (cr.started === id && openAsync(cid)) return true;
    return false;
  };
  // Both ends count: the parent's own run.end and the open child's missing run.end.
  for (const [id] of rows) if (openAsync(id)) return true;
  return false;
}

// #39: the server's clock for `schedule` triggers. Each matching minute starts ONE
// run per flow (a live run of that flow, or a start already made in this minute,
// holds the next one back), the start is a plain `runLinear` call (no second
// execution path) and it is recorded as `run.start.payload.trigger`. The minute a
// flow last fired is kept in `.forge/schedule/<id>.last`, so a restart neither
// repeats it nor makes up the minutes it was down for.
export function startScheduler({ rootDir, now = () => Date.now(), startRun = runLinear, log = () => {}, strictStart = false }) {
  const seen = new Set(); // "<flow id>@<minute>" this process already started
  let lastMinute = Math.floor(now() / 60000);
  const busy = new Set();
  return async function tick() {
    const at = now();
    const minute = Math.floor(at / 60000);
    const flows = scheduledFlows(rootDir).map((f) => ({ ...f, lastFired: readLastFired(rootDir, f.id) ?? 0 }));
    // A restart does not make up a minute it was down for: the clock starts at the
    // tick this process first saw, and only later minutes may match.
    // The first tick of this process only marks the minute: whatever matched earlier
    // was missed while it was down, and is not made up.
    const { starts } = dueStarts({ flows, now: at, lastTick: lastMinute, firedThisMinute: new Set(), open: busy });
    lastMinute = Math.max(minute, lastMinute);
    const fired = [];
    const held = [];
    for (const st of starts) {
      if (busy.has(st.id) || seen.has(`${st.id}@${minute}`)) continue;
      // #43 ②: the flow's concurrency limit holds the schedule back too. A skipped
      // minute is not recorded as fired: the next minute is tried afresh.
      let doc = null;
      try { doc = parseYaml(fs.readFileSync(path.join(rootDir, st.flow), 'utf8')); } catch { doc = null; }
      // #43 ②: strict-start — a flow without a start node is not started, the minute
      // is not recorded as fired, and one line says why.
      if (strictStart === true && doc && !Array.isArray(doc) && !startNodeOf(doc)) {
        held.push({ flow: st.flow, reason: 'E_START_REQUIRED' });
        log(`schedule ${st.flow}: no start node (strict-start); this minute is skipped`);
        continue;
      }
      const limit = doc && !Array.isArray(doc) ? flowConcurrency(doc) : 1;
      const flowId = doc && !Array.isArray(doc) ? (doc.id ?? st.flow) : st.flow;
      const holders = flowLockHolders(rootDir, flowId).filter((h) => !h.stale);
      if (holders.length >= limit) {
        held.push({ flow: st.flow, concurrency: limit, running: holders.map((h) => h.run_id) });
        log(`schedule ${st.flow}: ${holders.length}/${limit} runs already going; this minute is skipped`);
        continue;
      }
      seen.add(`${st.id}@${minute}`);
      writeLastFired(rootDir, st.id, st.at);
      busy.add(st.id);
      const iso = new Date(st.at).toISOString();
      const flowBase = path.basename(st.flow).replace(/\.ya?ml$/, '');
      const runId = `${flowBase}-${iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
      log(`schedule ${st.flow} (${st.cron}) -> run ${runId}`);
      fired.push(runId);
      Promise.resolve()
        .then(() => startRun({ rootDir, flowPath: path.join(rootDir, st.flow), fake: process.env.FORGE_FAKE ?? null, runId, params: st.params, trigger: { type: 'schedule', cron: st.cron, at: iso } }))
        .catch((e) => log(`schedule ${st.flow} failed: ${e?.message ?? e}`))
        .finally(() => busy.delete(st.id));
    }
    return { minute, starts: fired, held };
  };
}

// #82: the routes that write something a person built — refused in a read-only project.
// (Starting a run (`/run`) is not: the deployed project is for looking AND running.)
const WRITE_ROUTES = new Set(['/save-flow', '/node-provider', '/schedule', '/homer/pipeline', '/homer/chat']);

export function createServer({ rootDir, port = 8787, pollMs = 200, uiDir = UI_DIR, allowRun = undefined, scheduler = undefined, strictStart = undefined, homer = undefined, env = process.env, detect = detectRuntimes, queue = undefined }) {
  // #97: waiting runs are started in the background as their flow's room frees up.
  // createServer({ queue: false }) turns the dispatcher off (a test may drive it).
  const queueCtl = queue && typeof queue === 'object' ? queue : queueDispatcher({ rootDir, env });
  // #43 ②: strict-start is its own switch (independent of allowRun): a missing
  // start node is a block in `/validate`, `POST /run` and the schedule tick.
  const strict = strictStart === undefined ? strictStartFrom(false) : strictStart === true;
  // #82 (shangxinha): a serve may know more than one project — the deployed one
  // (read-only) and a working copy (editable). The table is explicit (projects.json;
  // no file: just this root, writable, exactly as before). Every request names its
  // project with `?project=<name>` (the first one when it does not), and every write
  // (any write, a run start included) is refused in a read-only project here, once.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { projects, error: tableError } = readProjects(rootDir);
    if (tableError) return sendJson(res, 500, { errors: [tableError] });
    if (url.pathname === '/projects') {
      if (req.method === 'GET' || req.method === 'HEAD') return sendJson(res, 200, { editable: projectsEditable(env), projects: projectsView(projects) });
      if (req.method === 'PUT' || req.method === 'POST') return putProjects(req, res, { rootDir, projects, env });
      return methodNotAllowed(res, ['GET', 'HEAD', 'PUT']);
    }
    const picked = pickOneProject(projects, url.searchParams.get("project"));
    if (picked.error) return sendJson(res, 400, { errors: [picked.error] });
    const activeProject = picked.project;
    // #93: the two switches decided separately — 跑 for `/run`, 改 for every other
    // write. Looking and downloading are always allowed.
    if (activeProject && req.method !== 'GET' && req.method !== 'HEAD') {
      if (url.pathname === '/run' && !activeProject.run) {
        return sendJson(res, 403, { errors: [projectRefusal(activeProject, 'run', `running a flow in 「${activeProject.name}」`)] });
      }
      if (url.pathname !== '/run' && url.pathname !== '/projects' && !activeProject.write) {
        return sendJson(res, 403, { errors: [projectRefusal(activeProject, 'write', `writing (${req.method} ${url.pathname}) in 「${activeProject.name}」`)] });
      }
    }
    // #98: /healthz, /snapshot and /events are per project like every other route —
    // the canvas's own run list (`/snapshot?project=`) showed the deployed project's
    // runs after a run started in 测试, so the new run never appeared there.
    if (url.pathname === '/healthz') {
      const runs = loadAllRuns(activeProject.root).map((r) => r.id);
      return sendJson(res, 200, { ok: true, runs });
    }
    if (url.pathname === '/snapshot') {
      return sendJson(res, 200, snapshot(merged(loadAllRuns(activeProject.root))));
    }
    if (url.pathname === '/events') {
      const raw = url.searchParams.get('since');
      let since = 0;
      if (raw !== null) {
        if (!/^\d+$/.test(raw)) {
          return sendJson(res, 400, {
            errors: [
              structuredError({ code: 'E_INVALID_QUERY', severity: 'block', locatable: false, path: 'GET /events?since', ids: [], fix: { action: 'pass a non-negative integer since' } }),
            ],
          });
        }
        since = Number(raw);
      }
      const allRuns = loadAllRuns(activeProject.root);
      const wanted = url.searchParams.get('run');
      let run = null;
      if (wanted) {
        run = allRuns.find((r) => r.id === wanted) ?? null;
        if (!run) {
          return sendJson(res, 404, {
            errors: [
              structuredError({ code: 'E_UNKNOWN_RUN', severity: 'block', locatable: false, path: 'GET /events?run', ids: [`run:${wanted}`], fix: { action: 'pass a run id listed by GET /snapshot', available: allRuns.map((r) => r.id) } }),
            ],
          });
        }
      } else {
        // "Newest run" is the run whose manifest records the latest start
        // (agentforge-v2.4 §3.1); filesystem mtime is not used as a proxy.
        const startedAt = (r) => {
          const m = path.join(rootDir, '.forge', 'runs', r.id, 'manifest.json');
          try {
            const j = JSON.parse(fs.readFileSync(m, 'utf8'));
            return Date.parse(j.run_started_at ?? '') || 0;
          } catch {
            return 0;
          }
        };
        run = allRuns.length ? allRuns.reduce((a, b) => (startedAt(b) >= startedAt(a) ? b : a)) : null;
      }
      const initial = [];
      if (run) for (const item of project(run.events, since)) initial.push(item);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      if (initial.length === 0) return res.end();
      let sent = since;
      const push = () => {
        if (!run) return;
        const fresh = loadAllRuns(activeProject.root).find((r) => r.id === run.id);
        if (!fresh) return;
        for (const item of project(fresh.events, sent)) {
          sent = item.seq;
          res.write(`data: ${JSON.stringify(item)}\n\n`);
        }
      };
      push();
      const timer = setInterval(() => {
        // #36: a parent whose pending async sub-pipeline is still running ends its
        // own events, but the view is not closed: the stream stays open for the
        // child, and closes once nothing it covers is still open.
        const now = loadAllRuns(activeProject.root);
        if (pipelineAsyncOpen(snapshot(merged(now)), now.flatMap((r) => r.events))) return;
        push();
      }, pollMs);
      req.on('close', () => clearInterval(timer));
      return;
    }
    // Run records page (#流水线:#16): a read-only view over the same projection.
    // `/healthz`, `/snapshot` and `/events` above keep their exact behaviour.
    // #82: the records routes read the project this request named, not the server's own
    if (recordsRoute(req, res, url, { rootDir: activeProject.root, uiDir, table: projects, project: activeProject, versionRoot: rootDir })) return;
    // The butler (#58, AG-1): answer questions about this checkout from what it
    // holds. Additive and read-only; nothing here writes a flow or starts a run.
    if (url.pathname.startsWith('/homer/')) return homerRoute(req, res, url, { rootDir, homer, env });
    // #70: which pre-supported CLIs this machine has, and a node's own provider.
    if (url.pathname === '/runtime-info' || url.pathname === '/node-provider') {
      return runtimeRoute(req, res, url, { rootDir, detect }).catch((e) => sendJson(res, 500, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: url.pathname, ids: [], fix: { action: 'retry', detail: String(e?.message ?? e).slice(0, 200) } })] }));
    }
    // #94: the memory / roles panels — read-only, from the project this request names.
    // Looking is always allowed, so these answer 200 in a read-only (看 ✓ 跑 ✗ 改 ✗) project.
    if (url.pathname === '/memory') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, ['GET', 'HEAD']);
      return sendJson(res, 200, memoryView(activeProject.root));
    }
    if (url.pathname === '/roles') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, ['GET', 'HEAD']);
      return sendJson(res, 200, { agents: rolesView(activeProject.root) });
    }
    // Canvas "run this flow" (#32 step 3): additive, and off unless enabled.
    if (url.pathname === '/run') {
      return canvasRun(req, res, { rootDir: activeProject.root, allowRun, strictStart: strict, env, queue: queueCtl });
    }
    // #97: /queue — the waiting runs of this project (read-only) and cancelling one.
    if (url.pathname === '/queue') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, ['GET', 'HEAD']);
      return sendJson(res, 200, { queue: queueList(activeProject.root) });
    }
    if (/^\/queue\/[^/]+$/.test(url.pathname)) {
      if (req.method !== 'DELETE' && req.method !== 'POST') return methodNotAllowed(res, ['DELETE', 'POST']);
      const runId = decodeURIComponent(url.pathname.slice('/queue/'.length));
      const got = cancelQueued({ rootDir: activeProject.root, runId });
      if (!got) return sendJson(res, 404, { errors: [structuredError({ code: 'E_NOT_QUEUED', severity: 'block', locatable: false, path: 'DELETE /queue/<run_id>', ids: [`run:${runId}`], fix: { action: 'pass a run id that is waiting in the queue (GET /queue)' } })] });
      return sendJson(res, 200, { cancelled: true, run_id: runId, flow: got.flow_id });
    }
    // Canvas prototype routes (M2-A). They are additive and last: /healthz,
    // /snapshot and /events above are evaluated exactly as before.
    // #82: the canvas reads the project this request names (/blocks, /samples, /validate),
    // not the server's own root
    if (!canvasRoute(req, res, url, { rootDir: activeProject.root, uiDir, strictStart: strict, allowRun })) sendJson(res, 404, { error: 'not found' });
  });
  // #97: the queue dispatcher, on a short tick, for this project's root and every
  // project the table names (each has its own `.forge/queue`). It also fires once
  // right away so a restart picks up whoever was waiting. A closed server stops it.
  if (queue !== false && queueCtl && typeof queueCtl.pass === 'function') {
    const timer = setInterval(() => { queueCtl.pass().catch(() => {}); }, 700);
    timer.unref?.();
    server.on('close', () => clearInterval(timer));
    server.queuePass = () => queueCtl.pass();
    queueCtl.pass().catch(() => {});
  } else if (queue !== false && queueCtl) {
    const timer = setInterval(() => { queueCtl.pass?.().catch?.(() => {}); }, 700);
    timer.unref?.();
    server.on('close', () => clearInterval(timer));
    server.queuePass = () => queueCtl.pass?.();
  }
  // #39: a `schedule` trigger is served by the same process, on a one-minute tick
  // (the tick itself is injectable, so a test advances a clock instead of waiting).
  if (scheduler !== false) {
    const opts = scheduler && typeof scheduler === 'object' ? scheduler : {};
    const tick = startScheduler({ rootDir, ...opts, strictStart: opts.strictStart === undefined ? strict : opts.strictStart });
    const timer = setInterval(() => { tick().catch(() => {}); }, 20000);
    timer.unref?.();
    server.on('close', () => clearInterval(timer));
    server.schedulerTick = tick;
  }
  return server;
}

// ---- run records page (#流水线:#16) --------------------------------------------
// Reads the run list in the order v2.4 §3.1 fixes (`manifest.run_started_at`, never
// mtime), takes every cell from `snapshot()` and every step/seq from `project()`,
// and adds nothing of its own to what an event says.
const RECORDS_UI = { '/records': 'records.html', '/records.html': 'records.html', '/records.js': 'records.js', '/records-live.js': 'records-live.js', '/records-graph.js': 'records-graph.js', '/canvas-layout.js': 'canvas-layout.js', '/records.css': 'records.css' };
const RECORDS_LIMIT = 50;

function manifestStart(rootDir, id) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(rootDir, '.forge', 'runs', id, 'manifest.json'), 'utf8'));
    return j.run_started_at ?? null;
  } catch {
    return null;
  }
}

// One line per run: start time, status and, for a failed run, the code the run
// itself ended with (run.end.payload). No status is inferred from anything else.
export function recordList(rootDir, limit = RECORDS_LIMIT) {
  const all = loadAllRuns(rootDir);
  const byId = new Map(all.map((r) => [r.id, r]));
  const snap = snapshot(merged(all));
  const started = new Map();
  for (const r of all) {
    for (const item of project(r.events, 0)) if (item.type === 'run.start') started.set(item.run_id, item.ts);
  }
  const runs = snap.runs.map((r) => {
    const events = [...project((byId.get(r.run_id) ?? { events: [] }).events, 0)];
    const startEv = events.find((e) => e.type === 'run.start');
    // A rerun names the run it continues in its own `run.start.payload` (#流水线:#18):
    // the row repeats that value as it is, and only when it is there.
    const resumedFrom = startEv?.payload?.resumed_from ?? null;
    // #36: a child run names the parent run/stage/turn that started it; its row
    // carries the link so a page can open the parent, and the parent's row shows
    // the child is still running when its own end does not cover it.
    const parent = startEv?.payload?.parent ?? null;
    const end = [...events].reverse().find((e) => e.type === 'run.end') ?? null;
    const status = end ? (end.payload?.status ?? 'ended') : 'running';
    const startTs = r.run_started_at ?? started.get(r.run_id) ?? manifestStart(rootDir, r.run_id);
    // The failure wording needs the loop's fields too (item 4): the loop id, how often
    // it ran and the bound it hit, straight from run.end.payload — nothing derived.
    const p = end?.payload ?? {};
    // #82 (shangxinha: "看不到对应的流水线是哪一个"): the flow a run started from, as
    // its file's own name (`flows/zz-78-draw.yaml` → `zz-78-draw`) — for the list and
    // for the detail page's title. A run recorded without one stays null.
    const flowPath = typeof startEv?.payload?.flow === 'string' && startEv.payload.flow ? startEv.payload.flow : null;
    const flow = flowPath ? path.basename(flowPath.replace(/\\/g, '/')).replace(/\.ya?ml$/i, '') : null;
    return {
      run_id: r.run_id,
      run_started_at: startTs,
      status,
      flow,
      flow_path: flowPath,
      code: p.code ?? null,
      // Node lifecycle §2: a crash is a run-level word with its reason (the page
      // shows "崩溃：<reason>"); an abort names who stopped it.
      reason: p.reason ?? null,
      stoppedBy: p.stoppedBy ?? null,
      loopId: p.loopId ?? null,
      iterations: p.iterations ?? null,
      fix: p.fix ?? null,
      onExhausted: p.onExhausted ?? null,
      resumedFrom,
      parent,
      lastSeq: r.lastSeq,
      cells: r.stages.length,
    };
  });
  runs.sort((a, b) => String(b.run_started_at ?? '').localeCompare(String(a.run_started_at ?? '')));
  // #97 (shangxinha): a run waiting its turn is a row too, at the top — it has no
  // event file yet, so its status is `queued` (never inferred from a run.end) and
  // its queue_position says how many runs of the same flow are ahead of it.
  const queue = queueList(rootDir).map((q) => ({
    run_id: q.run_id,
    run_started_at: q.created_at ?? null,
    status: 'queued',
    flow: path.basename(String(q.flow_path ?? '').replace(/\\/g, '/')).replace(/\.ya?ml$/i, '') || null,
    flow_path: q.flow_path ?? null,
    code: null,
    reason: null,
    stoppedBy: null,
    loopId: null,
    iterations: null,
    fix: null,
    onExhausted: null,
    resumedFrom: null,
    parent: null,
    lastSeq: 0,
    cells: 0,
    queued: true,
    queue_position: q.queue_position,
  }));
  return { runs: [...queue, ...runs].slice(0, limit), queue: queue.length };
}

// One run in full: the snapshot cells (verbatim) plus the projected events, which
// carry every seq the page links to and the goto/end facts the page prints.
export function recordRun(rootDir, id) {
  const all = loadAllRuns(rootDir);
  const run = all.find((r) => r.id === id);
  if (!run) return null;
  const events = [...project(run.events, 0)];
  const cell = snapshot(merged([run])).runs.find((r) => r.run_id === id) ?? null;
  return { run_id: id, cells: cell?.stages ?? [], events };
}

function recordsRoute(req, res, url, { rootDir, uiDir, project = null, table = null, versionRoot = null }) {
  if (url.pathname === '/records' || RECORDS_UI[url.pathname]) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      methodNotAllowed(res, ['GET', 'HEAD']);
      return true;
    }
    const file = path.join(uiDir, RECORDS_UI[url.pathname]);
    if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': UI_TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    res.end(fs.readFileSync(file));
    return true;
  }
  if (url.pathname === '/records/runs') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET']);
      return true;
    }
    // #97: the version is the SERVER's deployment (the sha directory the process was
    // started from) — not `project.root`, which for the 测试 project is a scratch
    // checkout with no sha name and so reported `unknown` on every project other
    // than the first.
    sendJson(res, 200, { version: deployVersion(versionRoot ?? rootDir), project: project ? { name: project.name, run: project.run, write: project.write } : null, projects: (table ?? [project]).filter(Boolean).map((p) => ({ name: p.name, run: p.run, write: p.write })), ...recordList(rootDir) });
    return true;
  }
  // #97: cancel a waiting run (a queued row on the records page). Nothing was
  // written for it yet, so this only drops its place in the line; a run that has
  // already started (or ended) is not in the queue and answers 404.
  if (/^\/records\/queue\/[^/]+$/.test(url.pathname)) {
    if (req.method !== 'DELETE' && req.method !== 'POST') {
      methodNotAllowed(res, ['DELETE', 'POST']);
      return true;
    }
    const runId = decodeURIComponent(url.pathname.slice('/records/queue/'.length));
    const got = cancelQueued({ rootDir, runId });
    if (!got) {
      sendJson(res, 404, { errors: [structuredError({ code: 'E_NOT_QUEUED', severity: 'block', locatable: false, path: 'DELETE /records/queue/<run_id>', ids: [`run:${runId}`], fix: { action: 'the run is not waiting in the queue (it may have started or ended)' } })] });
      return true;
    }
    sendJson(res, 200, { cancelled: true, run_id: runId, flow: got.flow_id });
    return true;
  }
  // #97: cancel a waiting run (a queued row on the records page). Nothing was
  // written for it yet, so this only drops its place in the line; a run that has
  // already started (or ended) is not in the queue and answers 404.
  if (/^\/records\/queue\/[^/]+$/.test(url.pathname)) {
    if (req.method !== 'DELETE' && req.method !== 'POST') {
      methodNotAllowed(res, ['DELETE', 'POST']);
      return true;
    }
    const runId = decodeURIComponent(url.pathname.slice('/records/queue/'.length));
    const got = cancelQueued({ rootDir, runId });
    if (!got) {
      sendJson(res, 404, { errors: [structuredError({ code: 'E_NOT_QUEUED', severity: 'block', locatable: false, path: 'DELETE /records/queue/<run_id>', ids: [`run:${runId}`], fix: { action: 'the run is not waiting in the queue (it may have started or ended)' } })] });
      return true;
    }
    sendJson(res, 200, { cancelled: true, run_id: runId, flow: got.flow_id });
    return true;
  }
  // #73: ONE file a run left behind, read-only — the records page opens a product with
  // it. Only inside the run's own directory and never its bookkeeping (src/artifacts.js).
  if (url.pathname === '/records/artifact') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      methodNotAllowed(res, ['GET', 'HEAD']);
      return true;
    }
    const runId = url.searchParams.get('run') ?? '';
    const wanted = url.searchParams.get('path') ?? '';
    const got = resolveArtifact(rootDir, runId, wanted);
    if (!got.file) {
      sendJson(res, got.status, { errors: [structuredError({ code: got.code, severity: 'block', locatable: false, path: 'GET /records/artifact', ids: [`run:${runId}`], fix: { action: got.action } })], run: runId, path: wanted });
      return true;
    }
    // #72/#73 (员工一号): an HTML product is untrusted code — the response itself is
    // sandboxed (CSP) so even a same-origin iframe cannot reach this page's data, and the
    // page embeds it with `sandbox="allow-scripts"` and no `allow-same-origin`.
    const kind = previewKind(got.file, got.size);
    const download = url.searchParams.get('download') === '1' || kind === 'download';
    const headers = {
      'Content-Type': got.type,
      'Content-Length': String(got.size),
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${path.basename(got.file).replace(/["\\\r\n]/g, '_')}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'X-Artifact-Path': got.rel,
      'X-Preview': kind,
    };
    if (got.type.startsWith('text/html')) headers['Content-Security-Policy'] = "sandbox allow-scripts; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(got.file).pipe(res);
    return true;
  }
  // #73: the run's REGISTERED products as one tar (员工一号: only what the events
  // register — an archive node's files — with manifest.txt; nothing when there is none).
  if (url.pathname === '/records/artifact-bundle') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      methodNotAllowed(res, ['GET', 'HEAD']);
      return true;
    }
    const runId = url.searchParams.get('run') ?? '';
    if (!validRunId(runId)) {
      sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'GET /records/artifact-bundle', ids: [`run:${runId}`], fix: { action: RUN_ID_HINT, got: String(runId) } })] });
      return true;
    }
    const runDir = path.join(rootDir, '.forge', 'runs', runId);
    if (!fs.existsSync(runDir)) {
      sendJson(res, 404, { errors: [structuredError({ code: 'E_UNKNOWN_RUN', severity: 'block', locatable: false, path: 'GET /records/artifact-bundle', ids: [`run:${runId}`], fix: { action: 'no run directory with this id' } })] });
      return true;
    }
    const got = buildBundle(rootDir, runId, runEvents(runDir));
    if (got.error) return sendJson(res, got.error.code === 'E_BUNDLE_TOO_LARGE' ? 413 : 404, { errors: [got.error] });
    res.writeHead(200, {
      'Content-Type': 'application/x-tar',
      'Content-Length': String(got.tar.length),
      'Content-Disposition': `attachment; filename="run-${runId}.tar"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'X-Bundle-Files': String(got.files.length),
      ...(got.skipped.length ? { 'X-Bundle-Skipped': String(got.skipped.length) } : {}),
    });
    if (req.method === 'HEAD') return res.end();
    res.end(got.tar);
    return true;
  }
  const m = /^\/records\/run\/([^/]+)$/.exec(url.pathname);
  if (m) {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET']);
      return true;
    }
    const id = decodeURIComponent(m[1]);
    // #85: a directory left by an id that is not a run id (a Chinese name from before
    // the rule) cannot be opened — say why, in the words the CLI uses, not a bare 404
    if (!validRunId(id)) {
      sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'GET /records/run/<id>', ids: [`run:${id}`], fix: { action: RUN_ID_HINT, got: String(id) } })] });
      return true;
    }
    const body = recordRun(rootDir, id);
    if (!body) {
      sendJson(res, 404, {
        errors: [structuredError({ code: 'E_UNKNOWN_RUN', severity: 'block', locatable: false, path: 'GET /records/run', ids: [`run:${id}`], fix: { action: 'pass a run id listed by GET /records/runs', available: recordList(rootDir).runs.map((r) => r.run_id) } })],
      });
      return true;
    }
    // #82: the same flow name the list shows, read from this run's own run.start —
    // one rule, so the list and the page never disagree about which flow a run is
    const startEv = body.events.find((e) => e.type === 'run.start');
    const flowPath = typeof startEv?.payload?.flow === 'string' && startEv.payload.flow ? startEv.payload.flow : null;
    const flow = flowPath ? path.basename(flowPath.replace(/\\/g, '/')).replace(/\.ya?ml$/i, '') : null;
    sendJson(res, 200, { version: deployVersion(versionRoot ?? rootDir), project: project ? { name: project.name, run: project.run, write: project.write } : null, flow, flow_path: flowPath, ...body });
    return true;
  }
  return false;
}

// #68: one agent node, as its files describe it. `nodeRuntime` is the node's own
// `runtime:` (as the canvas currently holds it); the AgentSpec's runtime/model are a
// fallback for fields the node does not set, and the source of each is named.
export function agentInfo(rootDir, { uses, nodeId = '', nodeRuntime = null }) {
  const out = { node: nodeId || null, uses: uses || null };
  const m = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(uses ?? ''));
  if (!m) { out.blockMissing = 'the node names no block:<id>@<v>'; return out; }
  const blockFile = `blocks/${m[1]}/v${m[2]}.yaml`;
  let block = null;
  try { block = parseYaml(fs.readFileSync(path.join(rootDir, blockFile), 'utf8'), blockFile); } catch { block = null; }
  if (!block) { out.blockMissing = `${blockFile} is not there`; return out; }
  out.block = { file: blockFile, id: block.id ?? m[1], version: block.version ?? Number(m[2]), title: block.title ?? null };
  const am = /^([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(block.agent ?? ''));
  if (!am) return out;
  const specFile = `agents/${am[1]}.yaml`;
  let spec = null;
  try { spec = parseYaml(fs.readFileSync(path.join(rootDir, specFile), 'utf8'), specFile); } catch { spec = null; }
  if (!spec) { out.agentMissing = `${specFile} is not there`; return out; }
  out.agent = {
    file: specFile,
    name: spec.name ?? am[1],
    version: spec.version ?? Number(am[2]),
    responsibility: spec.responsibility ?? null,
    tools: spec.tools && typeof spec.tools === 'object' ? { allow: Array.isArray(spec.tools.allow) ? spec.tools.allow : undefined, deny: Array.isArray(spec.tools.deny) ? spec.tools.deny : undefined } : undefined,
  };
  const rid = spec.responsibility;
  if (typeof rid === 'string') {
    const roleFile = `roles/${rid}.yaml`;
    let role = null;
    try { role = parseYaml(fs.readFileSync(path.join(rootDir, roleFile), 'utf8'), roleFile); } catch { role = null; }
    if (role && typeof role === 'object') {
      out.role = {
        file: roleFile,
        id: role.id ?? rid,
        mission: typeof role.mission === 'string' ? role.mission : undefined,
        criteria: Array.isArray(role.criteria) ? role.criteria : undefined,
        may: Array.isArray(role.may) ? role.may : undefined,
        may_not: Array.isArray(role.may_not) ? role.may_not : undefined,
      };
    } else {
      out.roleMissing = `${roleFile} is not there`;
    }
  }
  // the executor/model in effect, with where each comes from
  const rt = nodeRuntime && typeof nodeRuntime === 'object' ? nodeRuntime : {};
  const specRuntime = spec.runtime && typeof spec.runtime === 'object' ? spec.runtime : {};
  const pick = (key) => {
    if (typeof rt[key] === 'string' && rt[key]) return { value: rt[key], from: 'node' };
    if (typeof specRuntime[key] === 'string' && specRuntime[key]) return { value: specRuntime[key], from: 'agent' };
    return null;
  };
  // #68 review: when the executor comes from the spec's `runner:`, say so — the panel
  // shows the word `runner` beside it, so it cannot be read as `runtime.executor`
  const executor = pick('executor') ?? (typeof specRuntime.runner === 'string' && specRuntime.runner ? { value: specRuntime.runner, from: 'agent', via: 'runner' } : null);
  const model = (() => {
    if (typeof rt.model === 'string' && rt.model) return { value: rt.model, from: 'node' };
    const sm = spec.model && typeof spec.model === 'object' ? spec.model : null;
    if (sm && typeof sm.model === 'string' && sm.model) return { value: sm.model, from: 'agent', provider: typeof sm.provider === 'string' ? sm.provider : undefined, via: 'model' };
    if (typeof specRuntime.model === 'string' && specRuntime.model) return { value: specRuntime.model, from: 'agent' };
    return null;
  })();
  const keep = (x) => (x ? { ...x, source: x.from === 'node' ? '节点上写的' : 'AgentSpec 里写的' } : { default: true, source: '平台默认' });
  out.executor = keep(executor);
  out.model = keep(model);
  // the fixed prompt prefix of the executor in effect
  const ex = executor?.value ?? 'opencode';
  const promptFile = `prompts/${ex}.md`;
  if (fs.existsSync(path.join(rootDir, promptFile))) {
    out.prompt = { file: promptFile, executor: ex, text: fs.readFileSync(path.join(rootDir, promptFile), 'utf8') };
  } else {
    out.promptMissing = `${promptFile} is not there (executor ${ex})`;
  }
  // the memory notes that reach this stage: L1 of this node, the AgentSpec's group, and
  // the project's own (L3 — not written by this step; the panel labels it as such)
  const notes = loadNotesUncached(rootDir);
  const group = typeof spec.group === 'string' ? spec.group : null;
  out.group = group;
  out.memory = notes
    .filter((n) => (n.meta?.layer === 'L1' && n.meta?.owner === nodeId) || (n.meta?.layer === 'L2' && group && n.meta?.owner === group) || (n.meta?.layer === 'L3' && n.meta?.owner === 'project'))
    .map((n) => ({ id: n.id, layer: n.meta?.layer ?? null, scope: n.meta?.scope ?? null, body: n.body, fromThisStep: !(n.meta?.layer === 'L3' && n.meta?.owner === 'project') }));
  return out;
}

// `/ui/…` serves exactly these files; `canvas-live.js` is the pure progress module the
// canvas page imports (#流水线:#17).
const uiPaths = new Set(['/', '/index.html', '/canvas.html', '/canvas.js', '/canvas.css', '/canvas-live.js', '/canvas-layout.js', '/flow-yaml.js', '/canvas-form.js', '/canvas-panel.js', '/flow-schema.js', '/blocks.json', '/samples.json']);

// Every flow the canvas offers as a sample (#42): `flows/*.yaml` first, then each
// `examples/<name>/flows/*.yaml`; `file` is the path from the project root.
export function sampleFlows(rootDir) {
  const out = [];
  const add = (dir, rel) => {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      out.push({ name: `${rel}/${f}`, file: `${rel}/${f}`, yaml: fs.readFileSync(path.join(dir, f), 'utf8') });
    }
  };
  add(path.join(rootDir, 'flows'), 'flows');
  const examples = path.join(rootDir, 'examples');
  if (fs.existsSync(examples)) {
    for (const ex of fs.readdirSync(examples).sort()) add(path.join(examples, ex, 'flows'), `examples/${ex}/flows`);
  }
  return out;
}

function canvasRoute(req, res, url, { rootDir, uiDir, strictStart = undefined, allowRun = undefined }) {
  if (url.pathname === '/ui' || url.pathname.startsWith('/ui/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      methodNotAllowed(res, ['GET', 'HEAD']);
      return true;
    }
    const rest = url.pathname.slice(3) || '';
    if (rest && !uiPaths.has(rest)) return sendJson(res, 404, { error: 'not found' });
    const name = rest === '' || rest === '/' || rest === '/index.html' ? 'index.html' : rest.slice(1);
    const file = path.join(uiDir, name);
    if (!uiPaths.has('/' + name) || !fs.existsSync(file)) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': UI_TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    return res.end(fs.readFileSync(file));
  }
  if (url.pathname === '/samples') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    // #42: the same list the generated `ui/samples.json` holds — the project's own
    // `flows/` plus each example's `examples/<name>/flows/`. The served canvas reads
    // this route (not the JSON file), so the two must agree.
    // #92: a project root that is not there (or cannot be read) is an ERROR that names
    // it — never a 200 with an empty list, which a page shows as "no flows at all"
    try {
      // a project root that is not a readable directory is an error, not "no flows"
      if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) throw new Error(`the project directory ${path.resolve(rootDir)} does not exist`);
      return sendJson(res, 200, { samples: sampleFlows(rootDir) });
    } catch (e) {
      return sendJson(res, 500, { errors: [structuredError({ code: 'E_SAMPLES_UNAVAILABLE', severity: 'block', locatable: false, path: 'GET /samples', ids: [], fix: { action: 'the project directory could not be read; check it exists and its flows/ and examples/ are readable', root: path.resolve(rootDir), detail: String(e?.message ?? e).slice(0, 200) } })] });
    }
  }
  if (url.pathname === '/blocks') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET']);
      return true;
    }
    return sendJson(res, 200, scanBlocks(rootDir));
  }
  // AG-4 (#流水线:#60): a flow the butler generated becomes a file — only after it
  // passes the same validator `forge validate` uses, only under flows/ (never the
  // examples), and never over an existing file unless the caller says `overwrite`.
  if (url.pathname === '/save-flow') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    return readBody(req).then((body) => {
      let input = null;
      try { input = JSON.parse(body); } catch { input = null; }
      const bad = (status, action, where = 'POST /save-flow') => sendJson(res, status, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: where, ids: [], fix: { action } })] });
      if (!input || typeof input !== 'object' || Array.isArray(input)) return bad(400, 'send {"flow": "<yaml>", "path": "flows/<name>.yaml", "overwrite": false}');
      if (typeof input.flow !== 'string' || !input.flow.trim()) return bad(400, 'flow is the YAML text', 'POST /save-flow flow');
      if (pathProblem(input.path) !== null) return bad(400, 'path is a project-relative file name', 'POST /save-flow path');
      const rel = String(input.path).replace(/\\/g, '/');
      if (!/^flows\/[^/]+\.ya?ml$/.test(rel)) return bad(400, 'a generated flow is saved under flows/<name>.yaml (examples are not writable here)', 'POST /save-flow path');
      const target = path.resolve(rootDir, rel);
      const within = path.relative(path.resolve(rootDir), target);
      if (within.startsWith('..') || path.isAbsolute(within)) return bad(400, 'path must stay inside the project root', 'POST /save-flow path');
      let doc;
      try { doc = parseYaml(input.flow, rel); } catch (e) {
        return sendJson(res, 422, { saved: null, errors: [structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: false, path: rel, ids: [], fix: { action: 'fix-syntax', detail: String(e?.message ?? e).slice(0, 300) } })] });
      }
      const errors = validateFlow(doc, { file: rel, p0: true, projectDir: rootDir, strictStart: strictStart === true });
      if (errors.length) return sendJson(res, 422, { saved: null, errors });
      if (fs.existsSync(target) && input.overwrite !== true) {
        return sendJson(res, 409, { saved: null, exists: true, errors: [structuredError({ code: 'E_FILE_EXISTS', severity: 'block', locatable: false, path: rel, ids: [], fix: { action: 'a flow file with this name exists; choose another name, or save with overwrite: true', path: rel } })] });
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, input.flow.endsWith('\n') ? input.flow : `${input.flow}\n`);
      return sendJson(res, 200, { saved: rel, errors: [], runnable: runsAllowed(allowRun) });
    }).catch((e) => sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /save-flow', ids: [], fix: { action: 'the request body could not be read', detail: String(e?.message ?? e).slice(0, 200) } })] }));
  }
  // #68 (shangxinha, step 1): what an agent node IS, read-only, for the canvas's
  // "这个 agent" block — block → agents/<name>.yaml → roles/<responsibility>.yaml, the
  // executor/model in effect and where each comes from, prompts/<executor>.md, and the
  // memory notes that reach this stage. Every value comes from a file that already
  // exists; a field a file does not set is left out (never filled with a default).
  if (url.pathname === '/agent-info') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const uses = url.searchParams.get('uses') ?? '';
    const nodeId = url.searchParams.get('node') ?? '';
    const nodeRuntime = (() => { try { const j = url.searchParams.get('runtime'); return j ? JSON.parse(j) : null; } catch { return null; } })();
    return sendJson(res, 200, agentInfo(rootDir, { uses, nodeId, nodeRuntime }));
  }
  if (url.pathname === '/validate') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST']);
      return true;
    }
    let aborted = false;
    req.on('aborted', () => {
      aborted = true;
    });
    readBody(req)
      .then((body) => {
        if (aborted) return;
        let input;
        try {
          input = JSON.parse(body);
        } catch {
          input = null;
        }
        const rejectPath = input && input.path !== undefined && pathProblem(input.path) !== null;
        if (!input || typeof input.flow !== 'string' || rejectPath) {
          return sendJson(res, 400, {
            errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /validate', ids: [], fix: { action: 'send {"flow":"<yaml>","path":"<optional path>"}' } })],
          });
        }
        const file = input.path ?? 'ui-export.yaml';
        // The server's strict-start switch (createServer({strictStart}), else
        // FORGE_STRICT_START) is handed down to this route.
        const strict = strictStart === true;
        const out = validateText(input.flow, { file, projectDir: rootDir, validate: validateFlow, strictStart: strict });
        // Same output shape as `forge validate --json`: the whole report, warnings
        // too (#43 ②). The route's status stays 200 — the report carries the
        // severities, as it always has.
        sendJson(res, 200, { errors: out.errors });
      })
      .catch((e) => {
        if (aborted) return;
        if (e.code === 'E_TOO_LARGE') {
          res.setHeader('Connection', 'close');
          return sendJson(res, 413, {
            errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /validate', ids: [], fix: { action: 'send a smaller body', detail: 'payload too large', maxBytes: MAX_VALIDATE_BYTES } })],
          });
        }
        sendJson(res, 500, {
          errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /validate', ids: [], fix: { action: 'retry', detail: e.message } })],
        });
      });
    return true;
  }
  return false;
}

// GET /runtime-info[?flow=flows/x.yaml]
//   `executors`: one answer per pre-supported CLI — whether it is installed here, its
//   version, the models it can be asked for (`opencode models`; null = type it in), and
//   for claude the local settings' model mapping. With `flow`, also `nodes`: one per
//   agent node — the executor it resolves to, where that comes from, its model, and the
//   status of its provider on this machine. Never a key.
// GET /node-provider?node=ID          the same status for one node
// POST /node-provider {node, flow, executor, model?, base_url, auth, key}
//   writes .forge/credentials/NODE.json (0600) and answers the status — the key is
//   never echoed back, not even one character of it; for opencode it adds
//   `injected: false` and a note (that file is stored but never reaches a run).
// DELETE /node-provider?node=ID      delete the file; answers {configured: false}
const OPENCODE_PROVIDER_NOTE = 'opencode reads a config file, not an environment switch: a provider stored for it is not injected into a run (the node record says so)';

async function runtimeRoute(req, res, url, { rootDir, detect }) {
  const bad = (status, action, where, extra = {}) => sendJson(res, status, { ...extra, errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: where, ids: [], fix: { action } })] });
  const agentNodesOf = (flowRel) => {
    if (typeof flowRel !== 'string' || !isFlowPath(flowRel)) return null;
    const abs = path.resolve(rootDir, flowRel);
    const rel = path.relative(path.resolve(rootDir), abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(abs)) return null;
    let doc = null;
    try { doc = parseYaml(fs.readFileSync(abs, 'utf8'), abs); } catch { return null; }
    if (!doc || Array.isArray(doc) || !Array.isArray(doc.nodes)) return null;
    // the same nodes the run hands to a runtime: no `type`, no plain `run`
    return doc.nodes.filter((n) => n && typeof n.id === 'string' && n.type === undefined && typeof n.run !== 'string');
  };
  if (url.pathname === '/runtime-info') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const executors = await detect({ cwd: rootDir });
    const flow = url.searchParams.get('flow');
    const body = { executors };
    if (flow) {
      const nodes = agentNodesOf(flow);
      body.flow = flow;
      body.nodes = (nodes ?? []).map((n) => {
        const e = resolveExecutor({ nodes: [n] }, rootDir, n.id);
        return { node: n.id, executor: e.executor, from: e.from, model: e.model ?? null, provider: providerStatus(rootDir, n.id) };
      });
      if (!nodes) body.flowMissing = 'flow must name an existing flows/<name>.yaml (or examples/<name>/flows/<name>.yaml)';
    }
    return sendJson(res, 200, body);
  }
  if (req.method === 'GET') {
    const node = url.searchParams.get('node') ?? '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(node)) return bad(400, 'node is an agent node id', 'GET /node-provider node');
    return sendJson(res, 200, { node, ...providerStatus(rootDir, node) });
  }
  if (req.method === 'DELETE') {
    const node = url.searchParams.get('node') ?? '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(node)) return bad(400, 'node is an agent node id', 'DELETE /node-provider node');
    return sendJson(res, 200, { node, ...clearProvider(rootDir, node) });
  }
  if (req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST', 'DELETE']);
  let input;
  try { input = JSON.parse(await readBody(req, 64 * 1024)); } catch { return bad(400, 'send {"node": "<agent node id>", "flow": "flows/<name>.yaml", "executor", "base_url", "auth", "key"}', 'POST /node-provider'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return bad(400, 'send a JSON object', 'POST /node-provider');
  const node = input.node;
  if (typeof node !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(node)) return bad(400, 'node is an agent node id', 'POST /node-provider node');
  const nodes = agentNodesOf(input.flow);
  if (!nodes) return bad(400, 'flow must name an existing flows/<name>.yaml (or examples/<name>/flows/<name>.yaml)', 'POST /node-provider flow');
  if (!nodes.some((n) => n.id === node)) return bad(400, `flow ${input.flow} has no agent node ${JSON.stringify(node)}`, 'POST /node-provider node', { nodes: nodes.map((n) => n.id) });
  try {
    const status = writeProvider(rootDir, node, input);
    // #70 review (员工一号): opencode's provider is stored but never injected at run
    // time (opencode reads a config file); the answer says so where the save lands.
    return sendJson(res, 200, { node, ...status, ...(status.executor === 'opencode' ? { injected: false, note: OPENCODE_PROVIDER_NOTE } : {}) });
  } catch (e) {
    return bad(400, String(e?.message ?? e).slice(0, 300), 'POST /node-provider');
  }
}

// `path` is display-only: it is copied into the returned error objects and
// never used as a file name (the temp file has a random name under
// os.tmpdir()). It still must not be absurd: NUL, CR/LF, a `..` segment or
// more than MAX_PATH_CHARS bytes are 400. `/` and absolute-looking paths are
// allowed so the CLI and this route can be compared on the same string.
export const MAX_PATH_CHARS = 1024;

export function pathProblem(p) {
  if (typeof p !== 'string' || p === '') return 'must be a non-empty string';
  if (p.includes('\0') || /[\r\n]/.test(p)) return 'must not contain NUL or line breaks';
  if (p.replace(/\\/g, '/').split('/').includes('..')) return 'must not contain ..';
  if (Buffer.byteLength(p, 'utf8') > MAX_PATH_CHARS) return `must be at most ${MAX_PATH_CHARS} bytes`;
  return null;
}

function methodNotAllowed(res, allow) {
  res.writeHead(405, { 'Content-Type': 'application/json', Allow: allow.join(', ') });
  res.end(
    JSON.stringify({
      errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'method', ids: [], fix: { action: 'use an allowed method', allow } })],
    }) + '\n',
  );
}

// ---- the butler (#58) --------------------------------------------------------
//   GET  /homer/context   this version's facts: sha, port, node kinds, examples, runs
//   GET  /homer/ask?session=<id>   the conversation (or the latest one)
//   POST /homer/ask       {question, run?, session?} → {answer, sources, runtime}
//   GET  /homer/chat      the sessions
//   POST /homer/pipeline  {kind?: "question"|"pipeline", question, session?} →
//                         {answer, yaml, flow, errors, ...}: a flow the butler proposes,
//                         validated by the same rules `forge validate` uses; nothing is
//                         written and nothing runs. `kind` is "pipeline" (the default) for
//                         the generation box, or "question" — the chat's /homer/ask body
//                         with a flow-maker instruction added — so the chat can answer a
//                         "build me a flow" question with the same result
// The model runs with a 10 min cap (#62); unavailable is a stated failure, never an answer.
const HOMER_DEPS = () => ({ deployVersion, recordList, recordRun });

// 10 min is the model call's own limit; this is the route's backstop (HOMER_HTTP_MS, tests).
// 员工一号 2026-12-04: the page gives up at 95 s (ui/canvas.js), so the server's own
// backstop only needs to be a little later: it answers before the page's deadline.
// A flow request in the chat: an imperative that names a flow ("建/做/生成/写…一条流程")
// and 流程 or 流水线. "这个流水线怎么跑" is not one (询问, no flow verb).
// 弄/搞/来个 are as common as 建/做 ("帮我弄一个抓新闻的流程") and are still a
// flow verb in front of 流程/流水线, so the narrow test does not miss them.
export function wantsFlow(question) {
  const q = String(question ?? '');
  if (!/(流程|流水线)/.test(q)) return false;
  // opening with a question word asks, whatever verb follows ("为什么生成的流程超时") —
  // except 能不能/可不可以, which also open a request ("能不能帮我建一条…的流程"); those are
  // judged below like the other 询问 words.
  if (/^\s*(为什么|怎么|如何|是否|哪些|什么)/.test(q)) return false;
  // a question about a flow is not a request for one ("为什么生成的流程超时",
  // "生成的流程为什么超时", "清单里有哪些流程"). The 询问 word is judged by where it sits:
  // at or before the verb, or closing its clause — a question; inside what the person
  // wants built ("给我建一个怎么抓新闻的流程") — part of the request.
  // 能不能/可不可以 ask too ("生成的流程能不能每天自动跑"), unless a build verb comes after
  const ASK = /(为什么|怎么|如何|是否|哪些|什么|能不能|可不可以)/;
  const BUILD = /(建|创建|新建|做|生成|写|搭|构造|设计|弄|搞|来个)/;
  const PUNCT = /[，,。！？；;]/;
  const verbAt = q.search(/(建|创建|新建|做|生成|写|搭|构造|设计|弄|搞|来个)/);
  let at = null;
  for (let m, re = new RegExp(ASK.source, 'g'); (m = re.exec(q)); ) {
    if (at === null) at = m.index;
    let end = m.index;
    while (end < q.length && !PUNCT.test(q[end])) end++;
    // "为什么生成的流程超时": a build verb follows the question word in the same clause
    if (BUILD.test(q.slice(m.index + m[0].length, verbAt >= 0 ? verbAt : q.length)) && !PUNCT.test(q.slice(m.index, verbAt))) return false;
    if (!q.slice(m.index + m[0].length, end).trim()) return false;
  }
  if (at !== null) {
    // a 询问 word right after the flow ends its sentence ("生成的流程为什么超时"): a question
    const flowEnd = Math.max(q.indexOf('流程') >= 0 ? q.indexOf('流程') + 2 : -1, q.indexOf('流水线') >= 0 ? q.indexOf('流水线') + 3 : -1);
    if (at >= flowEnd && !PUNCT.test(q.slice(flowEnd, at))) return false;
    // "…写一个流程，顺便说说它怎么跑": after the flow, a clause about the flow itself asks
    const flowAt = Math.min(...[q.indexOf('流程'), q.indexOf('流水线')].filter((x) => x >= 0));
    if (at > flowAt) {
      const between = q.slice(flowAt, at);
      const sep = Math.max(-1, ...[...between.matchAll(/[，,。！？；;]/g)].map((m) => m.index));
      if (sep >= 0 && /^(?:它|这个流程|这条流程|这个流水线|这条流水线|流程|流水线)$/.test(between.slice(sep + 1).replace(/[\s，,。！？；;:：]/g, ''))) return false;
    }
  }
  return /(帮我|帮忙|给我|替我|请|能不能|可不可以)?\s*(建|创建|新建|做|生成|写|搭|构造|设计|弄|搞|来个)一?\s*(条|个|套|份)?[^。！？\n]{0,20}(流程|流水线)/.test(q)
    || /^(建|创建|新建|做|生成|写|搭|弄|搞)/.test(q.trim());
}

const pipelineMs = (env) => (Number(env?.HOMER_HTTP_MS) > 0 ? Number(env.HOMER_HTTP_MS) : 10 * 60_000 + 10_000);
function withDeadline(promise, ms, onLate) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(onLate()), ms);
    Promise.resolve(promise).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(onLate()); });
  });
}

function homerRoute(req, res, url, { rootDir, homer = {}, env = process.env }) {
  const deps = { ...HOMER_DEPS(), ...(homer?.deps ?? {}) };
  const ask = homer?.ask ?? askHomer;
  const context = homer?.context ?? buildHomerContext;
  const pipeline = homer?.pipeline ?? proposeFlow;
  const port = req.socket?.localPort ?? null;
  try {
    if (url.pathname === '/homer/context') {
      if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
      const c = context(rootDir, deps);
      sendJson(res, 200, { ...c, port });
      return true;
    }
    if (url.pathname === '/homer/chat') {
      if (req.method === 'GET') {
        const session = url.searchParams.get('session');
        if (session) return sendJson(res, 200, { session: sessionFileSafe(session), entries: readChat(rootDir, session) }), true;
        return sendJson(res, 200, { sessions: listChat(rootDir) }), true;
      }
      if (req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST']);
      // POST /homer/chat {session?}: start a session, recorded with its first line
      return readBody(req).then((body) => {
        let input = {};
        try { input = body ? JSON.parse(body) : {}; } catch { input = null; }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /homer/chat', ids: [], fix: { action: 'body is {"session": "<id>"} or empty' } })] });
        const session = sessionFileSafe(input.session ?? `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
        appendChat(rootDir, session, { kind: 'session.start' });
        return sendJson(res, 200, { session, entries: readChat(rootDir, session) });
      }).then(() => true);
    }
    if (url.pathname === '/homer/pipeline') {
      const bad = (status, action, where = 'POST /homer/pipeline') => (sendJson(res, status, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: where, ids: [], fix: { action } })] }), true);
      if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
      return readBody(req).then(async (body) => {
        let input = {};
        try { input = body ? JSON.parse(body) : {}; } catch { input = null; }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return bad(400, 'body is {"question": "<what the flow should do>", "session": "<id, optional>"}');
        if (input.kind !== undefined && input.kind !== 'question' && input.kind !== 'pipeline') return bad(400, 'kind is "question" or "pipeline" (or left out: pipeline)', 'POST /homer/pipeline kind');
        if (typeof input.question !== 'string' || !input.question.trim()) return bad(400, 'question is the flow the person asked for (non-empty text)', 'POST /homer/pipeline question');
        if (input.run !== undefined && input.kind === 'question' && typeof input.run !== 'string') return bad(400, 'run is a run id (string) or left out', 'POST /homer/pipeline run');
        let session = listChat(rootDir)[0]?.session ?? DEFAULT_SESSION;
        if (input.session !== undefined) { try { session = sessionFileSafe(input.session); } catch { return bad(400, 'session is 1-60 of [A-Za-z0-9._-]', 'POST /homer/pipeline session'); } }
        const startedAt = Date.now();
        appendChat(rootDir, session, { kind: 'pipeline.question', question: input.question, via: input.kind ?? 'pipeline' });
        // 员工一号 1d91e9ce / 5fb9323e: the HTTP answer is bounded here too — a backend
        // that never settles (or throws) cannot leave the page spinning. The model
        // call's own deadline answers first with its reason; this is the backstop.
        // (the call is made inside an async function first: a backend that throws
        // synchronously is a refusal at the deadline, not an unhandled throw)
        const call = async () => pipeline({ rootDir, question: input.question, deps, kind: input.kind ?? 'pipeline', run: input.run ?? null });
        const out = await withDeadline(call(), pipelineMs(env), () => ({
          errors: [structuredError({ code: 'E_HOMER_UNAVAILABLE', severity: 'block', locatable: false, path: 'POST /homer/pipeline', ids: [], fix: { action: timeoutSentence(pipelineMs(env)), detail: `${timeoutSentence(pipelineMs(env))}（server limit ${Math.round(pipelineMs(env) / 1000)} s）` } })],
        }));
        const took = Date.now() - startedAt;
        if (out?.errors && !out.yaml) {
          appendChat(rootDir, session, { kind: 'pipeline.error', errors: out.errors, duration_ms: took });
          return sendJson(res, 502, out);
        }
        appendChat(rootDir, session, { kind: 'pipeline.answer', yaml: out.yaml ?? null, valid: !(out.errors ?? []).length, errors: out.errors ?? [], duration_ms: took });
        return sendJson(res, 200, { ...out, kind: input.kind ?? 'pipeline', session, duration_ms: took });
      }).catch((e) => sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /homer/pipeline', ids: [], fix: { action: 'the request body could not be read', detail: String(e?.message ?? e).slice(0, 200) } })] }));
    }
    if (url.pathname === '/homer/ask') {
      const bad = (status, action, where = 'POST /homer/ask') => (sendJson(res, status, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: where, ids: [], fix: { action } })] }), true);
      if (req.method === 'GET') {
        // the conversation the UI shows: ?session=<id>, else the latest session; rows
        // written by the generation box (`via: chat`) are left out — the box is re-run
        // for those on load, so one question is not shown twice (员工一号's 2)
        const session = url.searchParams.get('session') ?? listChat(rootDir)[0]?.session ?? DEFAULT_SESSION;
        sendJson(res, 200, { session, entries: readChat(rootDir, session).filter((e) => e.via !== 'chat') });
        return true;
      }
      if (req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST']);
      readBody(req).then(async (body) => {
        let input = null;
        try { input = JSON.parse(body); } catch { input = null; }
        if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.question !== 'string' || !input.question.trim()) return bad(400, 'send {"question": "<text>", "run": "<run id, optional>", "session": "<id, optional>"}');
        if (input.run !== undefined && typeof input.run !== 'string') return bad(400, 'run is a run id (string) or left out', 'POST /homer/ask run');
        let session = DEFAULT_SESSION;
        try { session = sessionFileSafe(input.session ?? (listChat(rootDir)[0]?.session ?? DEFAULT_SESSION)); } catch { return bad(400, 'session is 1-60 of [A-Za-z0-9._-]', 'POST /homer/ask session'); }
        if (input.session) { try { sessionFileSafe(input.session); } catch { return bad(400, 'session is 1-60 of [A-Za-z0-9._-]', 'POST /homer/ask session'); } }
        // #61 (员工一号): a chat question that asks for a flow is routed to the generation
        // path and answered with the same result. The test is deliberately narrow — a
        // flow verb plus 流程/流水线 — because a wrong guess turns an ordinary answer
        // into a generation; a miss only says "use the box below".
        if (wantsFlow(input.question)) {
          const call = async () => pipeline({ rootDir, question: input.question, deps, kind: 'question' });
          const made = await withDeadline(call(), pipelineMs(env), () => ({
            errors: [structuredError({ code: 'E_HOMER_UNAVAILABLE', severity: 'block', locatable: false, path: 'POST /homer/pipeline', ids: [], fix: { action: timeoutSentence(pipelineMs(env)), detail: `${timeoutSentence(pipelineMs(env))}（server limit ${Math.round(pipelineMs(env) / 1000)} s）` } })],
          }));
          // the chat's conversation keeps the question (no answer row: the client renders
          // the flow itself; a page reload re-runs the routing from this row's `via`)
          appendChat(rootDir, session, { kind: 'question', question: input.question, run: input.run ?? null, via: 'chat' });
          if (made?.errors && !made.yaml) {
            appendChat(rootDir, session, { kind: 'error', errors: made.errors });
            return sendJson(res, 502, { ...made, kind: 'flow', session });
          }
          appendChat(rootDir, session, { kind: 'answer', answer: made.answer ?? '', sources: made.sources ?? [], runtime: made.runtime ?? null, yaml: made.yaml ?? null, valid: !(made.errors ?? []).length, errors: made.errors ?? [], via: 'chat' });
          return sendJson(res, 200, { ...made, kind: 'flow', session });
        }
        const startedAt = Date.now();
        appendChat(rootDir, session, { kind: 'question', question: input.question, run: input.run ?? null });
        const out = await ask({ rootDir, question: input.question, run: input.run ?? null, deps });
        const duration = Date.now() - startedAt;
        if (out?.errors) {
          appendChat(rootDir, session, { kind: 'error', code: out.errors[0]?.code ?? 'E_HOMER_UNAVAILABLE', question: input.question, run: input.run ?? null, duration_ms: duration });
          return sendJson(res, 200, { session, errors: out.errors });
        }
        appendChat(rootDir, session, { kind: 'answer', question: input.question, answer: out.answer, run: out.run ?? input.run ?? null, duration_ms: out.runtime?.duration_ms ?? duration, sources: out.sources ?? [], usage: out.runtime?.usage ?? null, promptCurrent: out.promptCurrent !== false });
        return sendJson(res, 200, { session, answer: out.answer, sources: out.sources ?? [], runtime: { ...(out.runtime ?? {}), duration_ms: out.runtime?.duration_ms ?? duration }, promptCurrent: out.promptCurrent !== false });
      }).catch((e) => sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /homer/ask', ids: [], fix: { action: 'the request body could not be read', detail: String(e?.message ?? e).slice(0, 200) } })] }));
      return true;
    }
  } catch (e) {
    sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'homer', ids: [], fix: { action: String(e?.message ?? e).slice(0, 200) } })] });
    return true;
  }
  return false;
}

function sendJson(res, code, body) {
  if (res.headersSent) return;
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body) + '\n');
}

// A flow file a run may name (#42): the project's own `flows/` or an example's
// `examples/<name>/flows/` — the same two places the canvas offers as samples.
function isFlowPath(rel) {
  return /^flows[\\/].+\.ya?ml$/.test(rel) || /^examples[\\/][^\\/]+[\\/]flows[\\/].+\.ya?ml$/.test(rel);
}

// POST /run {"flowPath": "flows/x.yaml", "params": {"k": "v"}}
// `flowPath` must be a flow file inside the project; the parameters go through the
// same resolveParams as `forge run --param`; the run uses the fake executor only —
// a real model is a CLI decision a person makes (and answers for).
// #97: the run id a queued canvas run will have when its turn comes. The same shape
// the run writer uses (timestamp + random suffix), fixed now so /records can list
// the waiting run and link to the same id the started run will carry.
function newRunId() {
  return new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14) + '-' + Math.random().toString(16).slice(2, 6);
}

// #97: put a canvas run in its flow's line. Returns {run_id, queue_position} or
// {error}. The line is per flow dir under `.forge/queue/<flow-id>/`; the run id is
// the file's name, created with O_EXCL so two requests cannot get the same one.
function queueNewRun({ rootDir, flowId, flowPath, params, executorChosen }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const runId = newRunId();
    const entry = { run_id: runId, flow_id: flowId, flow_path: flowPath, params, executor: executorChosen, created_at: new Date().toISOString(), pid: process.pid };
    const got = enqueueRun({ rootDir, flowId, entry });
    if (!got.ok) continue;
    const position = queueList(rootDir).filter((q) => q.flow_id === flowId).findIndex((q) => q.run_id === runId) + 1;
    return { run_id: runId, queue_position: position };
  }
  return { error: structuredError({ code: 'E_QUEUE_BUSY', severity: 'block', locatable: false, path: 'POST /run', ids: [], fix: { action: 'retry the request (the run id collided)' } }) };
}

// The limit a flow declares now (start node `concurrency`, default DEFAULT_CONCURRENCY
// = 10); a flow that cannot be read while dispatching only allows one.
function flowLimitOf(rootDir, flowPath) {
  try {
    const doc = parseYaml(fs.readFileSync(path.resolve(rootDir, flowPath), 'utf8'), flowPath);
    return doc && !Array.isArray(doc) ? flowConcurrency(doc) : 1;
  } catch {
    return 1;
  }
}

// #97: start waiting runs whose flow has room again. One pass takes at most one run
// per flow (oldest first) and only when the flow is under its own limit. A run that
// fails before it was written (beforeWrite: drift, a missing block, …) is not retried
// in a loop; the next waiting run of that flow gets its turn instead. `starting`
// holds the ids this process took but has not yet written a lock for.
export function queueDispatcher({ rootDir, env = process.env }) {
  const starting = new Set();
  const failed = new Map(); // run_id -> { error, flow, at } — for the records page
  const skipped = new Map(); // flow key -> Set(run_id) that failed before writing
  const pass = async () => {
    // Every project the table names has its own queue; the root itself always does.
    const { projects } = readProjects(rootDir);
    const roots = [...new Set([rootDir, ...projects.map((p) => p.root)])];
    for (const projectRoot of roots) {
      const queueRootDir = path.join(projectRoot, '.forge', 'queue');
      let flowDirs;
      try { flowDirs = fs.readdirSync(queueRootDir).sort(); } catch { continue; }
      for (const flowDir of flowDirs) {
        const dir = path.join(queueRootDir, flowDir);
        let names;
        try { names = fs.readdirSync(dir); } catch { continue; }
        names = names.filter((n) => n.endsWith('.json')).sort();
        if (!names.length) continue;
        const first = readQueueEntryById(projectRoot, names[0].replace(/\.json$/, ''));
        if (!first) continue;
        const limit = flowLimitOf(projectRoot, first.flow_path);
        // A run waiting in the line counts against its flow's limit even before it
        // has a lock; only the ones actually going are counted here, and the
        // dispatcher takes the head as soon as the lock count is under the limit.
        const running = flowLockHolders(projectRoot, first.flow_id).filter((h) => !h.stale).length;
        const key = `${projectRoot}\u0000${first.flow_id}`;
        const skip = skipped.get(key) ?? new Set();
        const entry = takeNextQueued({ rootDir: projectRoot, flowId: first.flow_id, limit, running, starting, skip });
        if (entry) {
          // #97: a waiting run holds a canvas-wide slot too while it runs.
          RUN_LOCK.busy += 1;
          skipped.delete(key);
          void startQueued({ rootDir: projectRoot, entry, env, failed, starting, onBeforeWrite: () => {
            const st = skipped.get(key) ?? new Set();
            st.add(entry.run_id);
            skipped.set(key, st);
          } });
        }
      }
    }
  };
  return { pass, starting, failed };
}

async function startQueued({ rootDir, entry, env, failed, starting, onBeforeWrite = null }) {
  try {
    const flowAbs = path.resolve(rootDir, entry.flow_path);
    const agentBins = entry.executor === 'real' ? agentBinsFromEnv(env) : {};
    const executorChosen = entry.executor === 'real' ? 'real' : 'demo';
    let result;
    try {
      result = await runLinear({ rootDir, flowPath: flowAbs, runId: entry.run_id, params: entry.params ?? {}, fake: entry.executor === 'real' ? null : 'ok', agentBins, trigger: { type: 'canvas', at: entry.created_at, executor: executorChosen, queued: true }, forceFake: executorChosen === 'demo' });
    } finally {
      RUN_LOCK.busy -= 1;
    }
    if (result?.beforeWrite) {
      failed.set(entry.run_id, { error: result.error ?? null, flow: entry.flow_id, at: new Date().toISOString() });
      if (onBeforeWrite) onBeforeWrite();
    }
  } catch (e) {
    failed.set(entry.run_id, { error: { message: String(e?.message ?? e) }, flow: entry.flow_id, at: new Date().toISOString() });
    if (onBeforeWrite) onBeforeWrite();
  } finally {
    starting.delete(entry.run_id);
  }
}

function canvasRun(req, res, { rootDir, allowRun, strictStart = false, env = process.env, queue = null }) {
  if (!runsAllowed(allowRun)) {
    return sendJson(res, 404, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /run', ids: [], fix: { action: 'POST /run is disabled on this server; start it with allowRun: true or FORGE_ALLOW_RUN=1 (local development only)' } })] });
  }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const bad = (status, action, where = 'POST /run') => sendJson(res, status, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: where, ids: [], fix: { action } })] });
  readBody(req).then(async (body) => {
    let input;
    try { input = JSON.parse(body); } catch { input = null; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return bad(400, 'send {"flowPath": "<path inside the project>", "params": {...}, "executor": "demo" | "real"}');
    if (input.runtime !== undefined) return bad(400, 'a node executor is the flow file\'s business (runtime:), not this request', 'POST /run runtime');
    if (input.executor !== undefined && input.executor !== 'demo' && input.executor !== 'real') return bad(400, 'executor is demo (the fake executor) or real (each node\'s own executor)', 'POST /run executor');
    if (input.executor === 'real' && !realRunsAllowed(env)) {
      return sendJson(res, 403, { errors: [structuredError({ code: 'E_REAL_RUN_DISABLED', severity: 'block', locatable: false, path: 'POST /run', ids: [], fix: { action: 'this server does not run real executors from the canvas (start it with REAL_RUN=1 to allow it); use 演示, or run the flow with forge run from a terminal' } })] });
    }
    if (typeof input.flowPath !== 'string' || !input.flowPath) return bad(400, 'flowPath is a path relative to the project root', 'POST /run flowPath');
    if (path.isAbsolute(input.flowPath) || input.flowPath.includes('\0') || input.flowPath.replace(/\\/g, '/').split('/').includes('..')) return bad(400, 'flowPath must stay inside the project root', 'POST /run flowPath');
    const flowAbs = path.resolve(rootDir, input.flowPath);
    const rel = path.relative(path.resolve(rootDir), flowAbs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return bad(400, 'flowPath must stay inside the project root', 'POST /run flowPath');
    if (!isFlowPath(rel.split(path.sep).join('/'))) return bad(400, 'flowPath names a flow file: flows/<name>.yaml (or examples/<name>/flows/<name>.yaml)', 'POST /run flowPath');
    if (!fs.existsSync(flowAbs)) return bad(400, 'that flow file does not exist', 'POST /run flowPath');
    const params = input.params === undefined ? {} : input.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return bad(400, 'params is a map name → value', 'POST /run params');
    // #43 ②: with strict-start a flow without a start node is an invalid INPUT (400),
    // not a conflict — checked before the locks, like every other shape problem.
    if (strictStart === true) {
      let sdoc = null;
      try { sdoc = parseYaml(fs.readFileSync(flowAbs, 'utf8'), flowAbs); } catch { sdoc = null; }
      const startErrs = sdoc && !Array.isArray(sdoc) ? validateFlow(sdoc, { file: rel.split(path.sep).join('/'), p0: false, projectDir: rootDir, strictStart: true }).filter((e) => e.code === 'E_START_REQUIRED') : [];
      if (startErrs.length) return sendJson(res, 400, { errors: startErrs });
    }
    // #42: the concurrency guard is asked only once the request itself is sound, so
    // a malformed path/params is always the 400 that says so.
    // #97: when the canvas-wide slots are busy the run waits in its flow's queue
    // instead of being refused; the slot count is RUN_LOCK.busy.
    const runsLimit = canvasRunsLimit(env);
    // #97 (shangxinha 2026-12-16): the flow's own limit (start node `concurrency`,
    // default 10) no longer answers 409 — a run that cannot start yet takes a place
    // in its flow's line. Another flow is unaffected; a run already waiting is not
    // started twice.
    let doc = null;
    try { doc = parseYaml(fs.readFileSync(flowAbs, 'utf8'), flowAbs); } catch { doc = null; }
    const limit = doc && !Array.isArray(doc) ? flowConcurrency(doc) : 1;
    const flowId = doc && !Array.isArray(doc) ? (doc.id ?? rel) : rel;
    const liveHolders = flowLockHolders(rootDir, flowId).filter((h) => !h.stale);
    if (RUN_LOCK.busy >= runsLimit || liveHolders.length >= limit) {
      const queued = queueNewRun({ rootDir, flowId, flowPath: rel.split(path.sep).join('/'), params, executorChosen: input.executor === 'real' ? 'real' : 'demo' });
      if (queued.error) return sendJson(res, queued.error.code === 'E_QUEUE_FULL' ? 429 : 500, { errors: [queued.error] });
      // Same shape as a direct start, so the page links to the same run id: the
      // waiting run is the row in /records (status queued) until its turn comes.
      return sendJson(res, 202, { run_id: queued.run_id, queued: true, queue_position: queued.queue_position, flow: flowId });
    }
    RUN_LOCK.busy += 1;
    try {
      // demo: THE fake executor — every agent node included (#91: no model is called
      // in a 演示 run, whatever a node's agent spec says); real: each node's own
      // executor (#90 — nothing here grants a node more permission than its flow file
      // says).
      // The real path names each node's program the way the CLI is tested: a node the
      // person pinned with `--agent-bin <stage>=<path>` (the CLI's own option), from
      // an env this server is started with — never a program found on a path nobody
      // chose (and never the machine's real claude in a test).
      const agentBins = input.executor === 'real' ? agentBinsFromEnv(env) : {};
      const executorChosen = input.executor === 'real' ? 'real' : 'demo';
      const result = await runLinear({ rootDir, flowPath: flowAbs, params, fake: input.executor === 'real' ? null : 'ok', agentBins, trigger: { type: 'canvas', at: new Date().toISOString(), executor: executorChosen }, forceFake: executorChosen === 'demo' });
      // Only a refusal BEFORE the run started is a 400 with no run: once a run id
      // exists, a failing step is that run's own result (200 with its exit code).
      if (result.beforeWrite) {
        return sendJson(res, 400, { errors: [result.error ?? structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /run', ids: [], fix: { action: 'the run was refused before it started' } })] });
      }
      return sendJson(res, 200, { run_id: result.runId, exit_code: result.exitCode, ...(result.error ? { errors: [result.error] } : {}) });
    } finally {
      RUN_LOCK.busy -= 1;
    }
  }).catch((e) => {
    if (RUN_LOCK.busy > 0) RUN_LOCK.busy -= 1;
    sendJson(res, 400, { errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: 'POST /run', ids: [], fix: { action: 'the request body could not be read', detail: String(e?.message ?? e).slice(0, 200) } })] });
  });
}
