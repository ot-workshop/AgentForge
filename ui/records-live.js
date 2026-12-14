// Pure rules for the run-records page's status badges (#流水线:#22, node lifecycle
// §2 "页面呈现"). No DOM in here: ui/records.js only paints what these return, and
// `node --test` checks the rules without a browser.
//
// Every word below comes from an event payload, never from inferred state:
//   step:   stage.end.payload.status + payload.error.code
//   run:    run.end.payload.status / code / reason / stoppedBy
//   tools:  stage.end.payload.tools (already cut to 256 and masked by src/tools.js)

// Four step endings, four words. Timeout and abort are both `failed` at the
// payload level; they are told apart ONLY by `payload.error.code` (§2), and a
// failed step with another code shows that code as the body of the failure.
export function stepBadge(cell, endEvent) {
  const status = cell?.status ?? 'pending';
  if (status === 'pending') return { label: '等待', cls: 'pending', code: null, detail: 'stage.start 还没有出现' };
  if (status === 'running') return { label: '运行中', cls: 'running', code: null, detail: 'stage.start 已出现，stage.end 还没有' };
  if (status === 'ok') return { label: '成功', cls: 'ok', code: null, detail: 'stage.end.payload.status=ok' };
  const p = endEvent?.payload ?? {};
  const code = p.error?.code ?? null;
  if (status === 'failed' && code === 'E_RUNTIME_TIMEOUT') {
    const s = p.error?.fix?.timeout_s;
    return { label: '超时', cls: 'timeout', code, detail: `stage.end.payload.error.code=${code}${s != null ? `，时限 ${s} 秒` : ''}` };
  }
  if (status === 'failed' && code === 'E_STAGE_ABORTED') {
    const by = p.stoppedBy?.name ?? null;
    return { label: '被中止', cls: 'aborted', code, detail: `stage.end.payload.error.code=${code}${by ? `，由 ${by} 停止` : ''}` };
  }
  if (status === 'failed') return { label: '失败', cls: 'failed', code, detail: code ? `stage.end.payload.error.code=${code}` : 'stage.end.payload.status=failed（无 code）' };
  return { label: status, cls: '', code, detail: `stage.end.payload.status=${status}` };
}

// The run-level ending. A crash has no stage.end (A5.8), so it is shown at the run
// level only: "崩溃（原因）" from run.end.payload.reason.
export function runBadge(endEvent, events = []) {
  if (!endEvent) return { label: '进行中', cls: 'running', code: null, detail: null };
  const p = endEvent.payload ?? {};
  const code = p.code ?? null;
  if (p.status === 'crashed') return { label: `崩溃${p.reason ? `：${p.reason}` : ''}`, cls: 'crashed', code, detail: p.reason ? 'run.end.payload.reason' : 'run.end.payload.status=crashed（无 reason）' };
  if (p.status === 'aborted') {
    const by = p.stoppedBy?.name ?? null;
    return { label: `被中止${by ? `（${by}）` : ''}`, cls: 'aborted', code, detail: by ? 'run.end.payload.stoppedBy.name' : 'run.end.payload.status=aborted' };
  }
  if (p.status === 'failed') return { label: '失败', cls: 'failed', code, detail: code ? null : 'run.end.payload.status=failed（无 code）' };
  if (p.status === 'ok') return { label: '成功', cls: 'ok', code: null, detail: null };
  return { label: p.status ?? '已结束', cls: '', code, detail: null };
}

// Node lifecycle §7 on the records page: the stage's tool-call list, as the event
// carries it. Nothing is re-masked or re-cut here — `src/tools.js` already did that
// before the event was written, and a page that re-derived it could disagree with
// the log. A `stage.end` without the field (any run written before §7) shows
// nothing rather than an invented empty list; `[]` (abort, or a Submit with no
// tools) shows "无（空数组）".
export function toolSummary(endEvent) {
  const tools = endEvent?.payload?.tools;
  if (!Array.isArray(tools)) return null;
  return {
    count: tools.length,
    items: tools.map((t) => ({
      name: t?.name ?? '',
      args: t?.args ?? '',
      result: t?.result ?? '',
      duration_ms: typeof t?.duration_ms === 'number' ? t.duration_ms : null,
      ok: typeof t?.ok === 'boolean' ? t.ok : null,
    })),
  };
}

// #32 ④: the run's parameters, as recorded on run.start (a text line, never parsed).
export function runParamsLine(events) {
  const start = [...(events ?? [])].find((e) => e.type === 'run.start');
  const p = start?.payload?.params;
  if (!p || typeof p !== 'object') return '';
  const keys = Object.keys(p);
  if (!keys.length) return '参数：无';
  return `参数：${keys.map((k) => `${k}=${JSON.stringify(p[k])}`).join(' · ')}`;
}

// #67 (shangxinha): the three blocks a reader wants without opening every step.
// All from events, never from the file system — an old record shows what it wrote.
//   1. 启动参数  — run.start.payload.params as rows (a missing one is not shown)
//   2. 各节点产物 — stage.end: submit.artifacts (path + kind) and submit.outputs
//                   (name + declared type when the step wrote one); only fields the
//                   event has are shown, nothing is filled in
//   3. 最终产物  — the last ok terminal step's artifacts/outputs, else run.end's own
//                   record of output files when it names any
export function startParams(events) {
  const start = [...(events ?? [])].find((e) => e.type === 'run.start');
  const p = start?.payload?.params;
  if (!p || typeof p !== 'object') return [];
  return Object.keys(p).map((k) => ({ name: k, value: p[k] }));
}

// The products each step wrote — the `submit.artifacts` half only: what the event
// records with a path and a kind. The declared outputs (`submit.outputs`) are not
// products in this table; the record page names them in the step's own row.
export function stageProducts(events) {
  const rows = [];
  const list = [...(events ?? [])].filter((e) => e.type === 'stage.end');
  const lastOk = new Map();
  for (const e of list) if (e.payload?.status === 'ok') lastOk.set(e.stage, e);
  for (const e of list) {
    const s = e.payload?.submit ?? {};
    const ok = lastOk.get(e.stage) === e;
    const arts = Array.isArray(s.artifacts) ? s.artifacts : [];
    // #69 (员工一号's review): a step that wrote no product still gets a row, said as
    // 「（无产物）」 in the page — the reader sees that it ran and left nothing
    // #71: when that step DID hand outputs on (`submit.outputs` has keys), the row says
    // so too — the values went to downstream steps and no file was written. A step with
    // an artifact gets neither field (nothing to explain).
    if (!arts.length) {
      const outputs = s.outputs && typeof s.outputs === 'object' && !Array.isArray(s.outputs) ? Object.keys(s.outputs) : [];
      rows.push({ stage: e.stage, iteration: e.iteration, ok, path: null, kind: null, none: true, outputKeys: outputs, outputsOnly: outputs.length > 0 });
      continue;
    }
    for (const a of arts) rows.push({ stage: e.stage, iteration: e.iteration, ok, path: a?.path ?? null, kind: a?.kind ?? null });
  }
  return rows;
}

// The run's final products: the terminal step (the last ok one) — its artifacts and
// outputs; a run.end that names output files is used when no step has any.
// #74: the run's products are what its last ok step DECLARED — a step that ran the
// executor itself (plan.md) or an archive node (the files it registered, `from_run` for
// a reused one) — else the run's own `run.end` fields.
export function finalProducts(events) {
  const list = [...(events ?? [])];
  const end = list.find((e) => e.type === 'run.end');
  const ends = list.filter((e) => e.type === 'stage.end' && e.payload?.status === 'ok');
  const last = ends[ends.length - 1];
  const out = [];
  if (last) {
    const s = last.payload?.submit ?? {};
    for (const a of Array.isArray(s.artifacts) ? s.artifacts : []) out.push({ stage: last.stage, kind: a.kind ?? null, path: a.path ?? null, name: a.name ?? null, from_run: a.from_run ?? null, from: 'stage.end.submit.artifacts' });
    if (s.outputs && typeof s.outputs === 'object') for (const k of Object.keys(s.outputs)) out.push({ stage: last.stage, kind: null, path: null, name: k, from: 'stage.end.submit.outputs' });
  }
  if (!out.length && end?.payload && typeof end.payload === 'object') {
    for (const k of ['outputs', 'artifacts', 'files']) if (end.payload[k] !== undefined) out.push({ stage: null, kind: 'run.end', path: null, name: k, from: `run.end.payload.${k}`, value: end.payload[k] });
  }
  return out;
}

// #55: the tokens and cost a step's runtime reported, as numbers it wrote (nothing
// is estimated). '输入 29,581 · 输出 1,780 · 缓存读 205,440 · 费用 $0.0492 · 154 s';
// empty when the runtime reported no usage (an older record, or opencode here).
export function usageLine(runtime) {
  const u = runtime?.usage;
  if (!u || typeof u !== 'object') return '';
  const fmt = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : null);
  const parts = [];
  const pair = (label, n) => { const v = fmt(n); if (v !== null) parts.push(`${label} ${v}`); };
  pair('输入', u.input_tokens);
  pair('输出', u.output_tokens);
  pair('缓存读', u.cache_read_tokens);
  pair('缓存写', u.cache_creation_tokens);
  pair('思考', u.reasoning_tokens);
  if (typeof u.total_cost_usd === 'number' && Number.isFinite(u.total_cost_usd)) parts.push(`费用 $${u.total_cost_usd.toFixed(4)}`);
  const d = fmt(runtime?.duration_ms);
  if (d !== null) parts.push(`${d} ms`);
  return parts.join(' · ');
}

// #55: one run's total: the sum over its steps of what they reported, with how many
// steps reported (a step that reported nothing is not counted as zero).
export function usageTotals(events = []) {
  const totals = { steps: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_cost_usd: 0, with_cost: 0 };
  for (const ev of events) {
    if (ev?.type !== 'stage.end') continue;
    const u = ev.payload?.submit?.runtime?.usage;
    if (!u || typeof u !== 'object') continue;
    totals.steps += 1;
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'reasoning_tokens']) if (typeof u[k] === 'number' && Number.isFinite(u[k])) totals[k] += u[k];
    if (typeof u.total_cost_usd === 'number' && Number.isFinite(u.total_cost_usd)) { totals.total_cost_usd += u.total_cost_usd; totals.with_cost += 1; }
  }
  return totals;
}

// #55: the run's own one-line total: '用量 输入 31,361 · 输出 2,329 · 缓存读 292,992 ·
// 费用 $0.0984（2 步报用量）'; '' when no step reported usage.
export function runUsageLine(events = []) {
  const t = usageTotals(events);
  if (!t.steps) return '';
  const fmt = (n) => n.toLocaleString('en-US');
  const parts = [];
  if (t.input_tokens) parts.push(`输入 ${fmt(t.input_tokens)}`);
  if (t.output_tokens) parts.push(`输出 ${fmt(t.output_tokens)}`);
  if (t.cache_read_tokens) parts.push(`缓存读 ${fmt(t.cache_read_tokens)}`);
  if (t.cache_creation_tokens) parts.push(`缓存写 ${fmt(t.cache_creation_tokens)}`);
  if (t.reasoning_tokens) parts.push(`思考 ${fmt(t.reasoning_tokens)}`);
  if (t.with_cost) parts.push(`费用 $${t.total_cost_usd.toFixed(4)}`);
  return `用量 ${parts.join(' · ')}（${t.steps} 步报用量）`;
}

// #32 ④: per-step facts from the two payloads: the deadline, and what a judge or
// script/call step reported (judge.rule/fact, outputs summary); #55 adds the usage.
export function stageFactsLine(startPayload, endPayload) {
  const out = [];
  if (startPayload && startPayload.timeout_s !== undefined) out.push(startPayload.timeout_s === null ? '时限：执行器默认' : `时限 ${startPayload.timeout_s}s`);
  const sub = submitFactsLine(endPayload?.submit);
  if (sub) out.push(sub);
  const usage = usageLine(endPayload?.submit?.runtime);
  if (usage) out.push(`用量 ${usage}`);
  return out.join(' · ');
}

// A submit's own verdict/result words (#29/#30/#32), from fields it already writes.
export function submitFactsLine(submit) {
  if (!submit || typeof submit !== 'object') return '';
  const j = submit.judge;
  if (j) {
    const rule = j.rule === undefined ? '' : typeof j.rule === 'string' ? j.rule : JSON.stringify(j.rule);
    const fact = j.fact === undefined ? '' : typeof j.fact === 'string' ? j.fact : JSON.stringify(j.fact);
    // (the rule and the fact are objects in the payload: shown as JSON, never parsed)
    return ['判定', rule && `规则 ${rule}`, fact && `依据 ${fact}`].filter((x) => x !== '').join(' ');
  }
  if (submit.outputs && typeof submit.outputs === 'object') {
    return `输出 ${Object.entries(submit.outputs).map(([k, v]) => `${k}:${v && typeof v === 'object' ? (Array.isArray(v) ? `list(${v.length})` : `map(${Object.keys(v).length})`) : typeof v}`).join(' · ')}`;
  }
  return '';
}

// #40: a step that was reused instead of run says so, and names the step it took
// its products from; the run line counts them. Every word comes from the event.
export function reusedBadge(endEvent) {
  const r = endEvent?.payload?.reused;
  if (!r || typeof r !== 'object') return null;
  const from = [r.from_run, r.stage, r.iteration != null ? `@${r.iteration}` : ''].filter((x) => x !== undefined && x !== null && x !== '').join(' ');
  return { label: '复用', from, detail: from ? `复用自 ${from}` : '复用' };
}

// #51: a step that ran with claude's full permissions says so, and so does one that
// asked for them on an executor that does not support them (which granted nothing).
export function permissionsBadge(endEvent) {
  const p = endEvent?.payload?.submit?.runtime?.permissions;
  if (p === 'full') return { label: '已全放开', detail: '本步的模型可读写本机任意文件、可出网（runtime.full_permissions）' };
  if (typeof p === 'string' && p.startsWith('ignored')) return { label: '权限选项已忽略', detail: 'runtime.full_permissions 只对 claude-code 生效，这一步按默认权限运行' };
  return null;
}

export function reusedLine(runEndEvent) {
  const n = runEndEvent?.payload?.reusedSteps;
  return typeof n === 'number' && n > 0 ? `复用 ${n} 步` : '';
}

// ---- #73: opening a run's product from the records page ------------------------------
// A product path in an event is usually relative to the project
// (`.forge/runs/<run>/node/<stage>@<n>/plan.md`); the artifact route takes either shape,
// so the page sends it as recorded. The rest is pure so `node --test` can check it.
// #82: with more than one project, every route that reads a run names the project
// (`?project=<name>`); with one (or none named) the URL is exactly as before.
export function projectQuery(project) {
  return project && typeof project === 'string' ? `${project.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}` : '';
}
export function artifactUrl(runId, p, { download = false, project = null } = {}) {
  if (!runId || typeof p !== 'string' || !p) return null;
  return `/records/artifact?run=${encodeURIComponent(runId)}&path=${encodeURIComponent(p)}${download ? '&download=1' : ''}${project ? `&project=${encodeURIComponent(project)}` : ''}`;
}

// #73: the run's registered products as one tar (only what the events register — an
// archive node's files). With no product there is nothing to export: no button. The
// SAME rule the bundle uses (`registeredProducts` in src/bundle.js): an archive step's
// artifacts, or a step's file other than the runtime's own plan.md.
export function bundleUrl(runId) {
  if (!runId) return null;
  return `/records/artifact-bundle?run=${encodeURIComponent(runId)}`;
}
export function hasRegisteredProducts(events) {
  for (const e of events ?? []) {
    if (e?.type !== 'stage.end') continue;
    const byArchive = e.payload?.archive === true;
    const arts = Array.isArray(e.payload?.submit?.artifacts) ? e.payload.submit.artifacts : [];
    for (const a of arts) {
      if (!a || typeof a.path !== 'string' || !a.path) continue;
      // a design-style step's plan.md alone is every old flow's product, not a bundle
      if (!byArchive && /(^|\/)plan\.md$/.test(a.path.replace(/\\/g, '/'))) continue;
      return true;
    }
  }
  return false;
}

// How the drawer shows one file: text in a <pre>, HTML in a sandboxed iframe, anything
// else as a download. The size (from the response, when known) decides the over-size case.
const TEXT_EXT = /\.(md|markdown|txt|json|yaml|yml|csv|log)$/i;
const HTML_EXT = /\.(html?|svg)$/i;
export function artifactPreview(p, size = 0) {
  if (typeof p !== 'string' || !p) return 'download';
  if (Number.isFinite(size) && size > 2 * 1024 * 1024) return 'download';
  if (HTML_EXT.test(p)) return 'html';
  if (TEXT_EXT.test(p)) return 'text';
  return 'download';
}

// #96 B: one job from `/snapshot`'s cells — the fan-out node's cell `stage` and its
// instance cells `stage~1`, `stage~2`… (instance names hold the `~`; iteration 1).
// Returns null when `stage` has no cell, or when it has no instance cell at all
// (a plain node is not a job). All values are the run's own words.
export function jobOf(cells, stage) {
  const list = Array.isArray(cells) ? cells : [];
  const main = list.find((c) => c && c.stage === stage);
  if (!main) return null;
  const prefix = `${stage}~`;
  const insts = list
    .filter((c) => c && typeof c.stage === 'string' && c.stage.startsWith(prefix) && /^\d+$/.test(c.stage.slice(prefix.length)))
    .map((c) => ({ name: c.stage, n: Number(c.stage.slice(prefix.length)), status: c.status, iteration: c.iteration ?? 1, key: c.key }))
    .sort((a, b) => a.n - b.n);
  if (!insts.length) return null;
  const ok = insts.filter((c) => c.status === 'ok').length;
  const failed = insts.filter((c) => c.status === 'failed').length;
  const running = insts.filter((c) => c.status === 'running').length;
  return { stage, status: main.status, key: main.key, iteration: main.iteration ?? 1, total: insts.length, done: ok + failed, ok, failed, running, cells: insts };
}

// The job's one-line progress: `3/4 完成`.
export function jobProgressText(job) {
  if (!job) return '';
  return `${job.done}/${job.total} 完成`;
}
