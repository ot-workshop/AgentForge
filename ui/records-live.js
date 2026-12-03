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

// #32 ④: per-step facts from the two payloads: the deadline, and what a judge or
// script/call step reported (judge.rule/fact, outputs summary).
export function stageFactsLine(startPayload, endPayload) {
  const out = [];
  if (startPayload && startPayload.timeout_s !== undefined) out.push(startPayload.timeout_s === null ? '时限：执行器默认' : `时限 ${startPayload.timeout_s}s`);
  const sub = submitFactsLine(endPayload?.submit);
  if (sub) out.push(sub);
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
