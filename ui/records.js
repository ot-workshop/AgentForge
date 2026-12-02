// 运行记录页 (#流水线:#16). Everything on this page is what the server already
// projects: `/records/runs` (snapshot order + run.end payload), `/records/run/<id>`
// (snapshot cells + every projected event with its seq) and `/events?run=&since=`
// for a live run. No number on this page is computed from anything newer or older
// than those three responses.
import { stepBadge, runBadge, toolSummary, runParamsLine, stageFactsLine, submitFactsLine, reusedBadge, reusedLine } from './records-live.js';

const page = (() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const state = { version: null, runId: null, events: new Map(), source: null, lastSeq: 0 };

  async function getJson(url) {
    const r = await fetch(url, { headers: { accept: 'application/json' } });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  }

  // "为什么失败" comes from the run's own run.end payload, never from inferred state.
  // The run's own ending, word for word from `run.end.payload` (#流水线:#16 item 4):
  // `E_LIMIT_UNBOUNDED` is the one code that says which loop and which stop it hit, so
  // the two shapes it can take are told apart by the fields present, never by guessing:
  //   failed + E_LIMIT_UNBOUNDED            <- the loop had a bound and ran out, no stop
  //   ok     + info log loop-exhausted      <- the loop had a bound and took on_exhausted
  //   failed + fix.max_iterations == null   <- the loop never had a bound
  function endText(end, events = []) {
    if (!end) return { label: '进行中', cls: 'running' };
    const p = end.payload ?? {};
    // Node lifecycle §2: aborted / crashed are run-level words of their own; the
    // loop wording below is for `failed`/`ok` only.
    if (p.status === 'crashed' || p.status === 'aborted') return runBadge(end, events);
    if (p.code === 'E_LIMIT_UNBOUNDED') {
      const loop = p.loopId ? `循环 ${p.loopId}` : '循环';
      const limit = p.fix?.max_iterations;
      if (limit == null) return { label: `失败：${loop} 未设上限`, cls: 'failed', code: p.code, detail: 'run.end.payload.fix.max_iterations 为空' };
      return {
        label: `失败：${loop} 已达到上限（${limit} 次）且没有停止策略`,
        cls: 'failed',
        code: p.code,
        detail: `run.end.payload: iterations=${p.iterations ?? '?'} / fix.max_iterations=${limit} / fix.action=${p.fix?.action ?? '?'}`,
      };
    }
    if (p.status === 'ok') {
      const log = [...events].reverse().find((e) => e.type === 'log' && e.payload?.kind === 'loop-exhausted');
      if (log) return { label: `达到次数上限（${log.payload.iterations} 次），已按停止策略收尾（${log.payload.onExhausted}）`, cls: 'ok', code: null, detail: 'run.end.payload.status=ok，前一事件是 log loop-exhausted' };
      return { label: '成功', cls: 'ok' };
    }
    if (p.status === 'failed') return { label: '失败', cls: 'failed', code: p.code ?? null, detail: p.code ? null : 'run.end.payload.status=failed（无 code）' };
    return { label: p.status ?? '已结束', cls: '', code: p.code ?? null };
  }

  // One `stage.start`/`stage.end` pair as the page shows it: the payloads verbatim
  // (#流水线:#16 item 3). Long values are not cut: the cell shows a short digest with a
  // "查看原文" toggle that reveals the exact event payload.
  function digest(obj) {
    const s = JSON.stringify(obj ?? {});
    return s.length > 120 ? `${s.slice(0, 120)}… (${s.length} 字符)` : s;
  }

  function details(text) {
    return `<details><summary>查看原文</summary><pre class="raw">${esc(text)}</pre></details>`;
  }

  async function showList() {
    stopLive();
    const { body } = await getJson('/records/runs');
    state.version = body.version ?? null;
    $('version').textContent = body.version ?? '未知';
    const rows = body.runs ?? [];
    const tbody = $('runs').querySelector('tbody');
    tbody.innerHTML = '';
    for (const run of rows) {
      const t = endText(run.status === 'running' ? null : { payload: { status: run.status, code: run.code, reason: run.reason, loopId: run.loopId, iterations: run.iterations, fix: run.fix } });
      const tr = document.createElement('tr');
      tr.className = run.status === 'running' ? 'running' : ['failed', 'timeout', 'aborted', 'crashed'].includes(t.cls) ? t.cls : '';
      // A rerun row says what it continues, from its own run.start.payload (#流水线:#18);
      // a run without that value shows nothing extra.
      const res = run.resumedFrom;
      const resumed = res ? ` <span class="muted">（续跑自 ${esc(res.run_id)}@${esc(res.stage)}@${esc(res.iteration)}）</span>` : '';
      tr.innerHTML = `<td>${esc(run.run_started_at ?? '未知')}</td>` +
        `<td class="status-${esc(t.cls)}">${esc(t.label)}</td>` +
        `<td>${esc(t.code ?? run.code ?? '')}</td>` +
        `<td>${esc(run.cells)}</td>` +
        `<td><a href="/records#${encodeURIComponent(run.run_id)}">${esc(run.run_id)}</a>${resumed}</td>`;
      tbody.appendChild(tr);
    }
    $('list-empty').hidden = rows.length > 0;
    $('list-pane').hidden = false;
    $('detail-pane').hidden = true;
    const wanted = decodeURIComponent(location.hash.slice(1));
    if (wanted) showDetail(wanted);
  }

  // The events of one cell, in seq order. `stage.start` and `stage.end` are the only
  // two events the server writes for it; their payloads are shown as they are.
  function cellEvents(c, events = state.events) {
    return [...events.values()].filter((e) => e.stage === c.stage && e.iteration === c.iteration).sort((a, b) => a.seq - b.seq);
  }

  function renderCells(cells, events = state.events) {
    const tbody = $('steps').querySelector('tbody');
    tbody.innerHTML = '';
    for (const c of cells) {
      const evs = cellEvents(c, events);
      const start = evs.find((e) => e.type === 'stage.start');
      const end = [...evs].reverse().find((e) => e.type === 'stage.end');
      const io = (ev) => {
        if (!ev) return '<span class="muted">（还没有这条事件）</span>';
        const text = JSON.stringify(ev.payload ?? {}, null, 0);
        return `<span class="seq" title="${esc(text)}">#${esc(ev.seq)}</span> <span class="raw">${esc(digest(ev.payload))}</span> ${details(JSON.stringify(ev.payload ?? {}, null, 2))}`;
      };
      const badge = stepBadge(c, end);
      const reused = reusedBadge(end);
      const tools = toolRow(c, end);
      const facts = stageFacts(c, start, end);
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${esc(c.stage)}</td><td>@${esc(c.iteration)}</td>` +
        `<td class="status-${esc(badge.cls)}" title="${esc(badge.detail ?? '')}">${esc(badge.label)}${reused ? ` <small class="reused" title="${esc(reused.detail)}">· ${esc(reused.label)}</small>` : ''}</td>` +
        `<td><span class="seq" title="事件 seq ${esc(c.lastSeq)}，见 /events?run=${esc(state.runId)}">${esc(c.lastSeq)}</span></td>` +
        `<td>${io(start)}</td><td>${io(end)}</td>`;
      tbody.appendChild(tr);
      if (facts) tbody.appendChild(facts);
      if (tools) tbody.appendChild(tools);
    }
  }

  // #32 ④: what the step ran with and what it said it decided — the deadline
  // (stage.start.payload.timeout_s), a judge's rule/fact, a script/call's outputs.
  function stageFacts(c, start, end) {
    const line = stageFactsLine(start?.payload, end?.payload);
    if (!line) return '';
    const tr = document.createElement('tr');
    tr.className = 'facts';
    tr.dataset.for = `${c.stage}@${c.iteration}`;
    tr.innerHTML = `<td></td><td colspan="5"><span class="muted">${esc(line)}</span></td>`;
    return tr;
  }

  // §7 tool list of one cell: one small table under the cell's row, values as the
  // event wrote them (already masked and cut to 256 by src/tools.js). A `null` from
  // toolSummary means the field was not there (older run) and nothing is shown; an
  // empty array is said out loud so "no tools" and "not recorded" differ on sight.
  function toolRow(c, end) {
    const t = toolSummary(end);
    if (!t) return '';
    const span = 6;
    const open = `<tr class="tools" data-for="${esc(c.stage)}@${esc(c.iteration)}"><td></td><td colspan="${span - 1}">`;
    const notice = '工具（stage.end.payload.tools；256 字符截断、密钥形状已遮）：';
    if (t.count === 0) return `${open}<span class="muted">${notice}无（空数组）</span></td></tr>`;
    const rows = t.items.map((x) => `<tr><td>${esc(x.name)}</td><td class="raw">${esc(x.args)}</td><td class="raw">${esc(x.result)}</td>` +
      `<td>${esc(x.duration_ms ?? '')}${x.duration_ms != null ? ' ms' : ''}</td>` +
      `<td class="status-${x.ok === true ? 'ok' : x.ok === false ? 'failed' : 'pending'}">${x.ok === true ? '成功' : x.ok === false ? '失败' : '未记'}</td></tr>`).join('');
    return `${open}<div class="muted">${notice}${t.count} 条</div>` +
      `<table class="tools-table"><thead><tr><th>工具</th><th>参数</th><th>结果</th><th>耗时</th><th>成功</th></tr></thead><tbody>${rows}</tbody></table></td></tr>`;
  }

  function gotoText(ev) {
    const p = ev.payload ?? {};
    return `回到 ${p.to}（第 ${p.iteration} 次）`;
  }

  function renderTimeline() {
    const events = [...state.events.values()].sort((a, b) => a.seq - b.seq);
    const ol = $('timeline');
    ol.innerHTML = '';
    for (const ev of events) {
      const li = document.createElement('li');
      const seq = `<span class="seq" title="${esc(JSON.stringify(ev.payload ?? {}))}">#${esc(ev.seq)}</span> `;
      if (ev.type === 'flow.goto') li.innerHTML = seq + esc(gotoText(ev));
      else if (ev.type === 'run.end') {
        const t = endText(ev);
        li.innerHTML = seq + `<b>run.end</b> ${esc(t.label)}${t.code ? ` · <code>${esc(t.code)}</code>` : ''}` +
          `<div class="raw">${esc(JSON.stringify(ev.payload ?? {}))}</div>`;
      } else if (ev.type === 'log') li.innerHTML = seq + `<b>log</b> <span class="raw">${esc(JSON.stringify(ev.payload ?? {}))}</span>`;
      else if (!ev.stage) li.innerHTML = seq + esc(ev.type);
      else li.innerHTML = seq + `${esc(ev.stage)}@${esc(ev.iteration)} <b>${esc(ev.type)}</b>`;
      ol.appendChild(li);
    }
  }

  function applyEvent(ev) {
    if (state.events.has(ev.seq)) return false;
    state.events.set(ev.seq, ev);
    if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
    if (ev.type === 'stage.start' || ev.type === 'stage.end') {
      const key = `${ev.stage}@${ev.iteration}`;
      const cells = state.cells ?? [];
      let cell = cells.find((c) => c.key === key);
      if (!cell) { cell = { key, stage: ev.stage, iteration: ev.iteration, status: 'pending', lastSeq: 0 }; cells.push(cell); }
      cell.lastSeq = ev.seq;
      cell.status = ev.type === 'stage.start' ? 'running' : (ev.payload?.status ?? 'ended');
      state.cells = cells;
      renderCells(cells);
      $('detail-state').textContent = `进行中，已收到 ${state.events.size} 条事件（最新 seq ${state.lastSeq}）`;
    }
    if (ev.type === 'run.end') {
      const t = endText(ev);
      $('detail-state').textContent = `${t.label}${t.code ? ` · ${t.code}` : ''}`;
    }
    return true;
  }

  // The live loop. `/events` closes an empty result set at once (A2.4b), so a stream
  // that stops is a normal poll tick, never an error: each tick re-reads the run from
  // `/records/run/<id>` (the same projection the page already shows) and folds events
  // in by seq, so a step is never shown twice and none is skipped.
  const TICK_MS = 2000;
  let pollTimer = null;

  function stopLive() {
    if (state.source) { state.source.close(); state.source = null; }
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  function scheduleTick(runId) {
    if (state.runId !== runId) return;
    pollTimer = setTimeout(() => tick(runId), TICK_MS);
  }

  function fold(body) {
    let grew = false;
    for (const ev of body.events ?? []) {
      if (state.events.has(ev.seq)) continue;
      state.events.set(ev.seq, ev);
      if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
      grew = true;
    }
    if (body.cells) state.cells = body.cells.map((c) => ({ ...c }));
    return grew;
  }

  async function tick(runId) {
    if (state.runId !== runId) return;
    const { status, body } = await getJson(`/records/run/${encodeURIComponent(runId)}`);
    if (state.runId !== runId) return;
    if (status !== 200) { scheduleTick(runId); return; }
    fold(body);
    renderCells(state.cells ?? []);
    renderTimeline();
    const end = [...state.events.values()].find((e) => e.type === 'run.end');
    if (end) { $('detail-state').textContent = endText(end).label; return; }
    const t = endText(null);
    $('detail-state').textContent = `${t.label}，已收到 ${state.events.size} 条事件（最新 seq ${state.lastSeq}）`;
    scheduleTick(runId);
  }

  function connectLive(runId) {
    stopLive();
    // One long stream on top of the ticks: where the server keeps it open it adds
    // events immediately; where it closes, the ticks above carry on.
    const src = new EventSource(`/events?run=${encodeURIComponent(runId)}&since=${state.lastSeq}`);
    state.source = src;
    src.onmessage = (m) => {
      let ev;
      try { ev = JSON.parse(m.data); } catch { return; }
      if (state.events.has(ev.seq)) return;
      state.events.set(ev.seq, ev);
      if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
      renderTimeline();
      const end = [...state.events.values()].find((e) => e.type === 'run.end');
      if (end) { stopLive(); $('detail-state').textContent = endText(end).label; }
    };
    // Closed stream (zero frames) or a dropped connection: not an error, the ticks
    // own the catch-up. No reconnect loop here — it would duplicate the ticks.
    src.onerror = () => src.close();
    scheduleTick(runId);
  }

  async function showDetail(runId) {
    stopLive();
    state.runId = runId;
    state.events = new Map();
    state.lastSeq = 0;
    state.cells = null;
    const { status, body } = await getJson(`/records/run/${encodeURIComponent(runId)}`);
    $('detail-pane').hidden = false;
    $('list-pane').hidden = true;
    $('detail-title').textContent = `运行 ${runId}`;
    if (status !== 200) {
      $('detail-state').textContent = `找不到这次运行（${(body.errors ?? [])[0]?.code ?? status}）`;
      renderCells([]);
      renderTimeline();
      return;
    }
    $('version').textContent = body.version ?? state.version ?? '未知';
    state.cells = body.cells ?? [];
    for (const ev of body.events ?? []) { state.events.set(ev.seq, ev); if (ev.seq > state.lastSeq) state.lastSeq = ev.seq; }
    renderCells(state.cells);
    renderTimeline();
    const end = [...state.events.values()].find((e) => e.type === 'run.end');
    const t = endText(end, [...state.events.values()]);
    $('detail-state').textContent = end ? `${t.label}${t.code ? ` · ${t.code}` : ''}` : '进行中（实时更新）';
    $('detail-why').textContent = [reusedLine(end), runParamsLine([...state.events.values()]), end && t.detail ? `依据：${t.detail}` : ''].filter(Boolean).join(' · ');
    if (!end) connectLive(runId);
  }

  function route() {
    const id = decodeURIComponent(location.hash.slice(1));
    if (id) return showDetail(id);
    return showList();
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('hashchange', route);
    route();
  }
  return { renderCells };
})();

// `node --test` reaches the paint path through this: the same renderCells the page
// uses, handed its own event set. Nothing runs at import time without a DOM.
export const renderCellsForTest = (cells, events) => {
  const map = new Map();
  for (const ev of events) map.set(ev.seq, ev);
  return page.renderCells(cells, map);
};
