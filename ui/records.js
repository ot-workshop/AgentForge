// 运行记录页 (#流水线:#16). Everything on this page is what the server already
// projects: `/records/runs` (snapshot order + run.end payload), `/records/run/<id>`
// (snapshot cells + every projected event with its seq) and `/events?run=&since=`
// for a live run. No number on this page is computed from anything newer or older
// than those three responses.
import { stepBadge, runBadge, toolSummary, runParamsLine, stageFactsLine, submitFactsLine, reusedBadge, reusedLine, permissionsBadge, runUsageLine, usageLine, startParams, stageProducts, finalProducts, artifactUrl, artifactPreview, bundleUrl, hasRegisteredProducts, jobOf, jobProgressText } from './records-live.js';
import { runGraph, GRAPH_W, GRAPH_H } from './records-graph.js';

// 员工一号 2026-12-03: the page used to be ONE self-invoking closure. Any error thrown
// while painting (e.g. a non-node passed to appendChild) became an unhandled
// rejection inside it and the module still evaluated, so the page looked empty with
// nothing in the console. The body is now exported as `createPage(document)`: the
// module itself runs on the browser's real document, and a test can hand it a fake
// one that follows the browser's rule (appendChild takes a Node, nothing else).
export function createPage(doc) {
  const $ = (id) => doc.getElementById(id);
  const elt = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = String(text); return e; };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // #82: which project this page is looking at (?project=<name>; none = the first)
  const project = (() => { try { return new URLSearchParams(location.search).get('project'); } catch { return null; } })();
  const withProject = (url) => (project ? url + (url.includes('?') ? '&' : '?') + 'project=' + encodeURIComponent(project) : url);
  // #101: every link on this page that goes back to a run (or to the list) keeps the
  // project it is looking at — a link without `?project=` opens the first project and
  // says "找不到这次运行" for a run of another one.
  const recordsHref = (hash = '') => '/records' + (project ? '?project=' + encodeURIComponent(project) : '') + hash;
  const state = { version: null, runId: null, events: new Map(), source: null, lastSeq: 0 };

  async function getJson(url) {
    const r = await fetch(withProject(url), { headers: { accept: 'application/json' } });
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
    // #82: with more than one project the page says which one it shows (a 项目 column
    // and the switcher); with one, nothing new is drawn — today's page, unchanged
    const projects = Array.isArray(body.projects) && body.projects.length > 1 ? body.projects : [];
    const current = body.project?.name ?? null;
    const pick = $('project-pick');
    if (pick && projects.length) {
      pick.innerHTML = projects.map((p) => `<option value="${esc(p.name)}"${p.name === current ? ' selected' : ''}>${esc(p.name)}（看 ✓ 跑 ${p.run ? '✓' : '✗'} 改 ${p.write ? '✓' : '✗'}）</option>`).join('');
      $('project-row').hidden = false;
      if (pick._bound !== true && typeof pick.addEventListener === 'function') {
        pick.addEventListener('change', () => {
          const q = new URLSearchParams(location.search);
          q.set('project', pick.value);
          location.search = q.toString();
        });
        pick._bound = true;
      }
      if ($('col-project')) $('col-project').hidden = false;
      if ($('project-note')) $('project-note').textContent = body.project ? `当前：${current}（看 ✓ 跑 ${body.project.run ? '✓' : '✗'} 改 ${body.project.write ? '✓' : '✗'}）` : '';
    }
    const rows = body.runs ?? [];
    const tbody = $('runs').querySelector('tbody');
    tbody.innerHTML = '';
    for (const run of rows) {
      // #97 (shangxinha): a run waiting its turn has no events yet — its own row
      // says so (排队中, 第 N 位) and can be stopped from here.
      const queued = run.status === 'queued';
      const t = queued
        ? { label: `排队中${run.queue_position ? `（第 ${run.queue_position} 位）` : ''}`, cls: 'queued', code: null }
        : endText(run.status === 'running' ? null : { payload: { status: run.status, code: run.code, reason: run.reason, loopId: run.loopId, iterations: run.iterations, fix: run.fix } });
      const tr = doc.createElement('tr');
      tr.className = queued ? 'queued' : run.status === 'running' ? 'running' : ['failed', 'timeout', 'aborted', 'crashed'].includes(t.cls) ? t.cls : '';
      // A rerun row says what it continues, from its own run.start.payload (#流水线:#18);
      // a run without that value shows nothing extra.
      const res = run.resumedFrom;
      const resumed = res ? ` <span class="muted">（续跑自 ${esc(res.run_id)}@${esc(res.stage)}@${esc(res.iteration)}）</span>` : '';
      // #82 (shangxinha: "看不到对应的流水线是哪一个"): the flow a run started from, as
      // its file's own name; a run recorded without one says so instead of blank
      const flowCell = run.flow
        ? `<span title="${esc(run.flow_path ?? run.flow)}">${esc(run.flow)}</span>`
        : '<span class="muted">（未记录）</span>';
      const projectCell = projects.length ? `<td>${esc(current ?? '')}</td>` : '';
      tr.innerHTML = `<td>${esc(run.run_started_at ?? '未知')}</td>` +
        `${projectCell}` +
        `<td>${flowCell}</td>` +
        `<td class="status-${esc(t.cls)}">${esc(t.label)}</td>` +
        `<td>${esc(t.code ?? run.code ?? '')}</td>` +
        `<td>${esc(run.cells)}</td>` +
        `<td><a href="${esc(recordsHref('#' + encodeURIComponent(run.run_id)))}">${esc(run.run_id)}</a>${resumed}` +
        (queued ? ` <button class="queue-cancel" data-run="${esc(run.run_id)}" title="中止排队（不会运行）">中止排队</button>` : '') +
        `</td>`;
      tbody.appendChild(tr);
    }
    $('list-empty').hidden = rows.length > 0;
    $('list-pane').hidden = false;
    $('detail-pane').hidden = true;
    // #97: one click stops a run that is still waiting its turn (nothing has run
    // yet; the row leaves the list and the line moves up). A started run is not
    // queued and its cancel button is not drawn.
    const tbodyEl = $('runs').querySelector('tbody');
    const onCancel = async (ev) => {
      const btn = ev?.target?.closest?.('.queue-cancel');
      if (!btn) return;
      ev.preventDefault?.();
      const id = btn.getAttribute?.('data-run');
      if (!id) return;
      btn.disabled = true;
      const r = await fetch(withProject('/records/queue/' + encodeURIComponent(id)), { method: 'DELETE' });
      if (r.ok) return showList();
      btn.disabled = false;
      btn.textContent = '取消失败（重试）';
    };
    if (tbodyEl && tbodyEl._queueBound !== true && typeof tbodyEl.addEventListener === 'function') {
      tbodyEl.addEventListener('click', onCancel);
      tbodyEl._queueBound = true;
    }
    const wanted = decodeURIComponent(location.hash.slice(1));
    if (wanted) showDetail(wanted);
  }

  // The events of one cell, in seq order. `stage.start` and `stage.end` are the only
  // two events the server writes for it; their payloads are shown as they are.
  function cellEvents(c, events = state.events) {
    return [...events.values()].filter((e) => e.stage === c.stage && e.iteration === c.iteration).sort((a, b) => a.seq - b.seq);
  }

  // #45: the picture of one run, from the cells + events the page already has. It
  // is redrawn on every fold (live runs included) and a click on a square scrolls to
  // that step's row below and flashes it for two seconds.
  const REUSED_HINT = '这个步骤的结果来自之前的运行（cache: reuse），没有重新执行';
  function renderGraph(cells, events = state.events) {
    const svg = $('graph');
    if (!svg || typeof svg.replaceChildren !== 'function') return null;
    const g = runGraph(cells ?? [], [...events.values()]);
    // the drawing has its own size; the sheet makes it fit the pane (a narrow window
    // shrinks it instead of cutting it off)
    svg.setAttribute('viewBox', `0 0 ${Math.max(200, g.size.w)} ${Math.max(120, g.size.h)}`);
    svg.removeAttribute?.('width');
    svg.removeAttribute?.('height');
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs = {}) => {
      const n = doc.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      return n;
    };
    svg.replaceChildren();
    for (const e of g.edges) {
      for (const s of e.segs ?? []) {
        const cls = `edge${e.back ? ' back' : ''}`;
        svg.appendChild(mk('line', { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, class: cls }));
      }
      // one arrow at the end of the last segment (the same marker the canvas uses);
      // the dashed class is the canvas's own `back` flag for this edge

      const last = (e.segs ?? []).at(-1);
      if (last) svg.appendChild(mk('line', { x1: last.x2 - 0.01, y1: last.y2, x2: last.x2, y2: last.y2, class: 'edge', 'marker-end': 'url(#garrow)' }));
    }
    for (const n of g.nodes) {
      const grp = mk('g', { class: `node ${n.status}`, 'data-step': n.id, tabindex: '0' });
      const title = mk('title');
      title.textContent = `${n.id} · ${n.badge?.label ?? n.status}${n.code ? ` · ${n.code}` : ''}${n.title ? ` — ${n.title}` : ''}`;
      grp.appendChild(title);
      grp.appendChild(mk('rect', { x: n.x, y: n.y, width: GRAPH_W, height: GRAPH_H }));
      const label = n.label.length > 22 ? `${n.label.slice(0, 21)}…` : n.label;
      const t = mk('text', { x: n.x + 10, y: n.y + 20, class: 'label' });
      t.textContent = `${label}${n.sub}`;
      grp.appendChild(t);
      // the failure's code, written on the square (the badge decided it)
      if (n.code) {
        const c = mk('text', { x: n.x + 10, y: n.y + 38, class: 'code' });
        c.textContent = n.code;
        grp.appendChild(c);
      }
      if (n.reused) {
        const r = mk('text', { x: n.x + 10, y: n.y + 54, class: 'sub' });
        r.textContent = `复用 · ${n.reused.label}`;
        const rt = mk('title');
        rt.textContent = n.reused.detail ?? REUSED_HINT;
        r.appendChild(rt);
        grp.appendChild(r);
      }
      // #51: a full-permissions step (or one whose flag was ignored) says so on the square
      if (n.permissions) {
        const r = mk('text', { x: n.x + 10, y: n.y + (n.reused ? 70 : 54), class: n.permissions.label === '已全放开' ? 'sub perm-full' : 'sub' });
        r.textContent = n.permissions.label;
        const rt = mk('title');
        rt.textContent = n.permissions.detail;
        r.appendChild(rt);
        grp.appendChild(r);
      }
      // #57: a square opens its detail beside the graph (the row below stays in place)
      grp.addEventListener('click', () => selectNode(n.id));
      grp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectNode(n.id); } });
      svg.appendChild(grp);
    }
    // the arrow marker (once per paint)
    const defs = mk('defs');
    const marker = mk('marker', { id: 'garrow', viewBox: '0 0 10 10', refX: 10, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    marker.appendChild(mk('path', { d: 'M0,0 L10,5 L0,10 z', fill: '#8a929c' }));
    defs.appendChild(marker);
    svg.insertBefore(defs, svg.firstChild);
    const legend = $('graph-legend');
    if (legend) legend.innerHTML = ['ok:成功', 'failed:失败', 'timeout:超时', 'aborted:被中止', 'crashed:崩溃', 'running:运行中', 'pending:未开始']
      .map((s) => { const [c, l] = s.split(':'); return `<span class="sw status-${c}"></span>${l}`; }).join('');
    return g;
  }

  // #57 (shangxinha e0076d0a): picking a node opens its detail beside the graph — the
  // BlueKing shape: the outline stays in view, the step's own facts are shown in
  // sections (status/duration/usage, inputs, outputs, failure and fix, raw events),
  // never by scrolling the reader to a long table row.
  function renderNodeDetail(stepKey, { cells = state.cells ?? [], events = state.events } = {}) {
    const host = $('node-detail');
    if (!host || typeof host.replaceChildren !== 'function') return null;
    host.replaceChildren();
    host.hidden = false;
    const c = cells.find((x) => x.key === stepKey);
    if (!c) { host.hidden = true; return null; }
    const evs = cellEvents(c, events);
    const start = evs.find((e) => e.type === 'stage.start');
    const end = [...evs].reverse().find((e) => e.type === 'stage.end');
    const badge = stepBadge(c, end);
    const d = doc.createElement('div');
    d.className = 'nd-body';
    const head = doc.createElement('div');
    head.className = 'nd-head';
    head.innerHTML = `<b>${esc(c.stage)}@${esc(c.iteration ?? 1)}</b> <span class="status-${esc(badge.cls)}">${esc(badge.label)}</span>` +
      (badge.code ? ` <code>${esc(badge.code)}</code>` : '') +
      ` <a href="#${esc(state.runId)}" class="nd-close" title="收起">×</a>`;
    d.appendChild(head);
    const section = (title, html) => {
      if (!html) return;
      const h = doc.createElement('h4');
      h.textContent = title;
      d.appendChild(h);
      const pre = doc.createElement('div');
      pre.className = 'nd-sec';
      pre.innerHTML = html;
      d.appendChild(pre);
    };
    // the step's facts: deadline, duration and the runtime's own words (usage included)
    const rt = end?.payload?.submit?.runtime;
    const facts = [];
    if (start?.payload?.timeout_s !== undefined) facts.push(start.payload.timeout_s === null ? '时限：执行器默认' : `时限 ${start.payload.timeout_s}s`);
    if (rt?.duration_ms !== undefined) facts.push(`耗时 ${rt.duration_ms} ms`);
    if (rt?.name) facts.push(`程序 ${esc(rt.name)}${rt.version ? ` ${esc(rt.version)}` : ''}${rt.model ? ` · 模型 ${esc(rt.model)}` : ''}`);
    const usage = usageLine(rt);
    if (usage) facts.push(`用量 ${esc(usage)}`);
    section('状态', facts.map((x) => `<div>${x}</div>`).join(''));
    const judge = end?.payload?.submit?.judge;
    if (judge) section('判定', `<div>规则 <code>${esc(JSON.stringify(judge.rule ?? null))}</code></div><div>依据 <code>${esc(JSON.stringify(judge.fact ?? null))}</code></div>`);
    if (start) section('入参', `<pre>${esc(JSON.stringify(start.payload ?? {}, null, 2))}</pre>`);
    const out = end?.payload?.submit ?? null;
    if (out?.outputs && typeof out.outputs === 'object') section('出参', `<pre>${esc(JSON.stringify(out.outputs, null, 2))}</pre>`);
    const err = end?.payload?.error;
    if (err) {
      const fix = err.fix ?? {};
      section('失败原因与修法', `<div><code>${esc(err.code ?? '')}</code> ${esc(fix.action ?? '')}</div>` +
        // #72: a runtime that answered "I could not write it" (claude's non-interactive
        // mode) says so on the step itself — `fix.note` and its own words in `fix.answer`
        (fix.note ? `<div class="muted">${esc(fix.note === 'no-write' ? '运行时明确拒绝了写文件（no-write）：它没有写出这一步的产物，页面上的文件来自别处或没有' : `note: ${fix.note}`)}</div>` : '') +
        (fix.answer ? `<div>运行时原话：</div><pre>${esc(String(fix.answer))}</pre>` : '') +
        (fix.problems ? `<div>${(fix.problems ?? []).map((x) => `<div><code>${esc(x.path)}</code> ${esc(x.message)}</div>`).join('')}</div>` : '') +
        (fix.declared || fix.produced ? `<div>声明 ${esc((fix.declared ?? []).join(', ') || '—')} · 产出 ${esc((fix.produced ?? []).join(', ') || '—')}</div>` : '') +
        (fix.detail ? `<pre>${esc(String(fix.detail))}</pre>` : ''));
    }
    if (end?.payload?.tools && Array.isArray(end.payload.tools)) {
      const ts = toolSummary(end);
      section('工具', !ts ? '' : ts.count === 0 ? '<div class="muted">无（空数组）</div>' :
        `<table class="nd-tools"><thead><tr><th>工具</th><th>参数</th><th>结果</th><th>耗时</th></tr></thead><tbody>` +
        ts.items.map((x) => `<tr><td>${esc(x.name)}</td><td class="raw">${esc(x.args)}</td><td class="raw">${esc(x.result)}</td><td>${esc(x.duration_ms ?? '')}</td></tr>`).join('') + '</tbody></table>');
    }
    // 员工一号 0b7923cc: 失败/中止的步骤给一条可复制的重跑命令（只展示，不执行）
    const stopped = end && end.payload && (end.payload.status === 'failed' || end.payload.status === 'aborted');
    if (stopped && state.runId) {
      const cmd = `forge rerun --run ${state.runId} --from ${c.stage}`;
      const h = doc.createElement('h4');
      h.textContent = '重跑（由人执行）';
      d.appendChild(h);
      const box = doc.createElement('div');
      box.className = 'nd-sec';
      const row = doc.createElement('div');
      row.className = 'nd-rerun';
      const code = doc.createElement('code');
      code.textContent = cmd;
      const copy = doc.createElement('button');
      copy.type = 'button';
      copy.className = 'nd-copy';
      copy.textContent = '复制';
      copy.addEventListener?.('click', () => {
        try { void navigator?.clipboard?.writeText?.(cmd); copy.textContent = '已复制'; } catch { copy.textContent = '请手动选中复制'; }
      });
      row.append(code, copy);
      box.append(row);
      d.appendChild(box);
    }
    section('原始事件', evs.map((e) => `<details><summary>#${esc(e.seq)} ${esc(e.type)}</summary><pre>${esc(JSON.stringify(e.payload ?? {}, null, 2))}</pre></details>`).join(''));
    host.appendChild(d);
    host.querySelector?.('.nd-close')?.addEventListener?.('click', (ev) => { ev.preventDefault(); closeNodeDetail(); });
    return d;
  }

  function selectNode(stepKey) {
    picked = stepKey;
    return openDetail(stepKey);
  }

  function openDetail(stepKey, opts) {
    for (const grp of $('graph')?.querySelectorAll?.('g.node.sel') ?? []) grp.classList.remove('sel');
    for (const grp of $('graph')?.querySelectorAll?.('g.node') ?? []) if (grp.dataset?.step === stepKey) grp.classList.add('sel');
    return renderNodeDetail(stepKey, opts);
  }

  function closeNodeDetail() {
    picked = null;
    const host = $('node-detail');
    if (!host) return;
    host.replaceChildren();
    host.hidden = true;
    for (const grp of $('graph')?.querySelectorAll?.('g.node.sel') ?? []) grp.classList.remove('sel');
  }

  function flashRow(stepKey) {
    const tbody = $('steps')?.querySelector?.('tbody');
    const rows = tbody?.children ?? [];
    for (const tr of rows) {
      if (!tr || !tr.dataset || tr.dataset.step !== stepKey) continue;
      tr.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      tr.classList.add('flash');
      tr.style.background = '#fff7cc';
      setTimeout(() => { tr.classList.remove('flash'); tr.style.background = ''; }, 2000);
      return true;
    }
    return false;
  }

  // the step whose detail the reader opened (kept across redraws; the live tick
  // redraws the cells every 2 s, and an open detail must not vanish under the reader)
  let picked = null;

  function renderCells(cells, events = state.events) {
    const tbody = $('steps').querySelector('tbody');
    tbody.innerHTML = '';
    // #96 B: a fan-out node is a job — its instance cells (`<id>~<n>`) are folded
    // under the main node's row (one toggle; the instances' own rows are not listed
    // at the top level). The main row keeps the job's status and count.
    const jobs = new Map();
    for (const c of cells) {
      if (typeof c.stage !== 'string') continue;
      const m = /^(.*)~(\d+)$/.exec(c.stage);
      if (!m) continue;
      if (!jobs.has(m[1])) jobs.set(m[1], new Map());
      jobs.get(m[1]).set(Number(m[2]), c);
    }
    const instCells = new Set();
    for (const byN of jobs.values()) for (const c of byN.values()) instCells.add(c.key ?? `${c.stage}@${c.iteration ?? 1}`);
    for (const c of cells) {
      if (instCells.has(c.key ?? `${c.stage}@${c.iteration ?? 1}`)) continue;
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
      const perms = permissionsBadge(end);
      const tools = toolRow(c, end);
      const facts = stageFacts(c, start, end);
      // #51: the facts line also names the permissions when the step reported them
      if (end?.payload?.submit?.runtime?.permissions) {
        const cell = facts && facts.querySelector?.('span.muted');
        if (perms && cell) cell.append(` · ${perms.label}：${perms.detail}`);
      }
      const tr = doc.createElement('tr');
      // #45: the graph's square and this row are the same step
      if (tr.dataset) tr.dataset.step = `${c.stage}@${c.iteration ?? 1}`;
      tr.innerHTML = `<td>${esc(c.stage)}</td><td>@${esc(c.iteration)}</td>` +
        `<td class="status-${esc(badge.cls)}" title="${esc(badge.detail ?? '')}">${esc(badge.label)}${reused ? ` <small class="reused" title="${esc(reused.detail)}">· ${esc(reused.label)}</small>` : ''}${perms ? ` <small class="perm${perms.label === '已全放开' ? ' perm-full' : ''}" title="${esc(perms.detail)}">· ${esc(perms.label)}</small>` : ''}</td>` +
        `<td><span class="seq" title="事件 seq ${esc(c.lastSeq)}，见 /events?run=${esc(state.runId)}">${esc(c.lastSeq)}</span></td>` +
        `<td>${io(start)}</td><td>${io(end)}</td>`;
      tbody.appendChild(tr);
      // #57: the row is still the verbatim table; clicking its status cell opens the
      // same detail (the graph's square and the row are the same step)
      tr.querySelector?.('td')?.addEventListener?.('click', () => selectNode(`${c.stage}@${c.iteration ?? 1}`));
      // appendChild takes a Node in a real browser; a plain step has '' (facts or
      // tools inserted as HTML text) — inserting that text, never appending it
      if (facts && typeof facts === 'string') tbody.insertAdjacentHTML('beforeend', facts);
      else if (facts) tbody.appendChild(facts);
      if (tools && typeof tools === 'string') tbody.insertAdjacentHTML('beforeend', tools);
      else if (tools) tbody.appendChild(tools);
      // #96 B: the job under this node — 「3/4 完成」 and a toggle to unfold each instance
      const insts = jobs.get(c.stage);
      if (insts) {
        const job = jobOf(cells, c.stage);
        const open = Boolean(state.jobsOpen?.[c.stage]);
        const trJob = doc.createElement('tr');
        trJob.className = 'job-row';
        trJob.dataset.job = c.stage;
        const toggle = `<button type="button" class="job-toggle" data-job="${esc(c.stage)}">${open ? '收起' : '展开'}实例</button>`;
        trJob.innerHTML = `<td></td><td colspan="5"><span class="job-count">job ${esc(c.stage)}：${esc(jobProgressText(job))}</span> ` +
          (job?.failed ? `<span class="status-failed">失败 ${esc(job.failed)}</span> ` : '') + toggle + `</td>`;
        tbody.appendChild(trJob);
        trJob.querySelector?.('.job-toggle')?.addEventListener?.('click', () => {
          state.jobsOpen = { ...(state.jobsOpen ?? {}), [c.stage]: !open };
          renderCells(cells, events);
        });
        if (open) {
          for (const [n, ic] of [...insts.entries()].sort((a, b) => a[0] - b[0])) {
            const evs = cellEvents(ic, events);
            const iEnd = [...evs].reverse().find((e) => e.type === 'stage.end');
            const ib = stepBadge(ic, iEnd);
            const trI = doc.createElement('tr');
            trI.className = 'job-instance';
            if (trI.dataset) trI.dataset.step = `${ic.stage}@${ic.iteration ?? 1}`;
            trI.innerHTML = `<td>${esc(ic.stage)}</td><td>@${esc(ic.iteration ?? 1)}</td>` +
              `<td class="status-${esc(ib.cls)}" title="${esc(ib.detail ?? '')}">${esc(ib.label)}${ib.code ? ` <code>${esc(ib.code)}</code>` : ''}</td>` +
              `<td><span class="seq" title="事件 seq ${esc(ic.lastSeq)}">${esc(ic.lastSeq)}</span></td>` +
              `<td>${io(evs.find((e) => e.type === 'stage.start'))}</td><td>${io(iEnd)}</td>`;
            tbody.appendChild(trI);
            trI.querySelector?.('td')?.addEventListener?.('click', () => selectNode(`${ic.stage}@${ic.iteration ?? 1}`));
          }
        }
      }
    }
    // re-open the detail the reader had open (a redraw replaces the rows, not the pick)
    if (picked && cells.some((c) => c.key === picked)) openDetail(picked, { cells, events });
  }

  // #32 ④: what the step ran with and what it said it decided — the deadline
  // (stage.start.payload.timeout_s), a judge's rule/fact, a script/call's outputs.
  function stageFacts(c, start, end) {
    const line = stageFactsLine(start?.payload, end?.payload);
    if (!line) return '';
    const tr = doc.createElement('tr');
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
      const li = doc.createElement('li');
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

  // #67 (shangxinha): the three blocks under the run's one-line facts, from events only.
  if (typeof $('bundle-link')?.addEventListener === 'function') {
    $('bundle-link').addEventListener('click', (ev) => { if ($('bundle-link').classList?.contains?.('disabled')) ev?.preventDefault?.(); });
  }
  // #73: 「下载全部产物」 — the run's registered products as one tar; with none, the
  // button is inert and says so (员工一号: no empty archive).
  function renderBundleLink(events) {
    const a = $('bundle-link');
    if (!a) return;
    const has = hasRegisteredProducts(events);
    a.href = has ? withProject(bundleUrl(state.runId) ?? '#') : '#';
    a.download = has ? `run-${state.runId}.tar` : '';
    if (a.classList) { if (has) a.classList.remove('disabled'); else a.classList.add('disabled'); }
    a.setAttribute('aria-disabled', has ? 'false' : 'true');
    const note = $('bundle-note');
    if (note) note.textContent = has
      ? '只含本次运行登记的产物；包内 manifest.txt 列出每个文件与大小'
      : '这次运行没有登记产物';
  }

  function renderRunFacts() {
    const events = [...state.events.values()].sort((a, b) => a.seq - b.seq);
    renderBundleLink(events);
    const params = startParams(events);
    const pBody = $('facts-params')?.querySelector('tbody');
    if (pBody) {
      pBody.innerHTML = '';
      for (const row of params) {
        const tr = doc.createElement('tr');
        const name = doc.createElement('td'); name.textContent = row.name;
        const value = doc.createElement('td'); value.className = 'value';
        value.textContent = typeof row.value === 'string' ? row.value : JSON.stringify(row.value);
        tr.append(name, value);
        pBody.appendChild(tr);
      }
      const empty = $('facts-params')?.querySelector('.empty');
      if (empty) empty.hidden = params.length > 0;
    }
    const copy = $('copy-params');
    if (copy && !copy.dataset.wired) {
      copy.dataset.wired = '1';
      copy.addEventListener('click', () => {
        const text = startParams([...state.events.values()].sort((a, b) => a.seq - b.seq)).map((r) => `${r.name}=${typeof r.value === 'string' ? r.value : JSON.stringify(r.value)}`).join('\n');
        try { navigator.clipboard?.writeText(text); copy.textContent = '已复制'; setTimeout(() => (copy.textContent = '复制'), 1200); } catch { /* no clipboard: the table is selectable */ }
      });
    }
    const products = stageProducts(events);
    const tBody = $('facts-products')?.querySelector('tbody');
    if (tBody) {
      tBody.innerHTML = '';
      for (const row of products) {
        const tr = doc.createElement('tr');
        if (!row.ok) tr.className = 'not-ok';
        // one row per product the event records: the path and kind it wrote for a step;
        // #69: a step that wrote none still gets a row, saying 「（无产物）」
        // #71: 「有 outputs、没写文件」的那一步在「（无产物）」旁边说清：值交给了下游
        // #74: a product a reused step registered is the ORIGINAL run's file
        const cells = [row.stage, productName(row) + (row.from_run ? ` · 来自运行 ${row.from_run}` : ''), row.kind];
        for (const v of cells) {
          const td = doc.createElement('td');
          // a missing field shows nothing (an empty cell), never a substituted string
          if (v !== null && v !== undefined) td.textContent = String(v);
          tr.appendChild(td);
        }
        // #73: a file a step wrote opens from here (text in place, HTML sandboxed)
        tr.appendChild(openCell(row.none ? null : row.path));
        tBody.appendChild(tr);
      }
      const empty = $('facts-products')?.querySelector('.empty');
      if (empty) empty.hidden = products.length > 0;
      $('facts-products')?.setAttribute('data-rows', String(products.length));
    }
    const final = finalProducts(events);
    const ul = $('facts-final')?.querySelector('ul');
    if (ul) {
      ul.innerHTML = '';
      for (const f of final) {
        const li = doc.createElement('li');
        const bits = [f.stage, f.name, f.kind, f.path].filter((v) => v !== null && v !== undefined);
        li.textContent = bits.join(' · ') + (f.from_run ? ` · 来自运行 ${f.from_run}` : '') + (f.value !== undefined ? ` · ${JSON.stringify(f.value)}` : '');
        li.title = f.from;
        // #73: the final product opens the same way
        if (f.path) li.appendChild(openLink(f.path, ` · 打开`));
        ul.appendChild(li);
      }
      const empty = $('facts-final')?.querySelector('.empty');
      if (empty) empty.hidden = final.length > 0;
    }
  }

  // #73: 「打开」 — the table's last cell is a button that loads the file into the drawer
  // (#artifact-drawer); the final-product list carries the same link.
  function openCell(p) {
    const td = doc.createElement('td');
    if (!p) return td;
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'open-artifact';
    b.textContent = '打开';
    b.addEventListener('click', () => openArtifact(p));
    td.appendChild(b);
    return td;
  }
  function openLink(p, text) {
    const a = doc.createElement('a');
    a.href = '#';
    a.className = 'open-artifact';
    a.textContent = text;
    a.addEventListener('click', (ev) => { ev?.preventDefault?.(); openArtifact(p); });
    return a;
  }
  // Load one product through GET /records/artifact and show it in the drawer. An error
  // (404, too large, not a product) is shown as the interface said it — never silent.
  function openArtifact(p) {
    const drawer = $('artifact-drawer');
    const body = $('artifact-body');
    const note = $('artifact-note');
    const nameEl = $('artifact-name');
    const dl = $('artifact-download');
    if (!drawer || !body) return null;
    const runId = state.runId;
    const url = artifactUrl(runId, p, { project });
    drawer.hidden = false;
    if (nameEl) nameEl.textContent = p;
    body.replaceChildren();
    if (dl) { dl.href = artifactUrl(runId, p, { download: true, project }); dl.download = p.split('/').pop() ?? 'download'; }
    const kind = artifactPreview(p);
    if (note) { note.hidden = kind !== 'html'; note.textContent = 'HTML 预览在沙箱中，脚本不会访问本页面数据。'; }
    if (typeof fetch !== 'function') return url;
    fetch(url, { headers: { accept: '*/*' } }).then(async (r) => {
      const text = () => r.text().catch(() => '');
      if (!r.ok) {
        const t = await text();
        let why = t;
        try { why = JSON.parse(t)?.errors?.[0]?.fix?.action ?? t; } catch { /* not JSON */ }
        body.replaceChildren(elt('p', 'artifact-error', `打不开（HTTP ${r.status}）：${why}`));
        return;
      }
      const size = Number(r.headers?.get?.('content-length') ?? 0);
      const shown = artifactPreview(p, size);
      drawPreview(body, p, r, shown, () => text());
    }).catch((e) => { body.replaceChildren(elt('p', 'artifact-error', `打不开：${e?.message ?? e}`)); });
    return url;
  }
  function drawPreview(body, p, r, shown, text) {
    if (shown === 'text') {
      text().then((t) => body.replaceChildren(elt('pre', 'artifact-text', t)));
      return;
    }
    if (shown === 'html') {
      // sandboxed twice: this attribute (no allow-same-origin) and the response's CSP
      const frame = doc.createElement('iframe');
      frame.className = 'artifact-frame';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.src = r.url ?? artifactUrl(state.runId, p, { project });
      body.replaceChildren(frame);
      return;
    }
    body.replaceChildren(elt('p', 'muted', r.headers?.get?.('x-preview') === 'download' ? '这个文件太大或不是文本，只能下载（见下方「下载」）。' : '这个类型只提供下载（见下方「下载」）。'));
  }

  // #71: one product row's 「产物」 cell — the path it wrote, or 「（无产物）」, which for a
  // step that handed values downstream (and wrote no file) says so. The row is
  // stageProducts' (ui/records-live.js): `none` (no artifacts) and `outputsOnly`.
  function productName(row) {
    if (!row.none) return row.path;
    const outputsOnly = row.outputKeys ? row.outputKeys.length > 0 : (row.outputsOnly ?? false);
    return outputsOnly ? '（无产物）这一步只把值交给下游，没有写出文件' : '（无产物）';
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
      renderGraph(cells);
      renderRunFacts();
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
    renderGraph(state.cells ?? []);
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
    const src = new EventSource(withProject(`/events?run=${encodeURIComponent(runId)}&since=${state.lastSeq}`));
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
    const back = $('back-to-list');
    if (back) back.href = recordsHref('');
    // #82: which flow the run started from, in the title (shangxinha could not tell)
    $('detail-title').textContent = status === 200 && body.flow ? `运行 ${runId} · 流水线 ${body.flow}` : `运行 ${runId}`;
    if (status !== 200) {
      $('detail-state').textContent = `找不到这次运行（${(body.errors ?? [])[0]?.code ?? status}）`;
      renderCells([]);
      renderGraph([], new Map());
      renderTimeline();
      return;
    }
    $('version').textContent = body.version ?? state.version ?? '未知';
    state.cells = body.cells ?? [];
    for (const ev of body.events ?? []) { state.events.set(ev.seq, ev); if (ev.seq > state.lastSeq) state.lastSeq = ev.seq; }
    renderCells(state.cells);
    renderGraph(state.cells);
    renderRunFacts();
    renderTimeline();
    const end = [...state.events.values()].find((e) => e.type === 'run.end');
    const t = endText(end, [...state.events.values()]);
    $('detail-state').textContent = end ? `${t.label}${t.code ? ` · ${t.code}` : ''}` : '进行中（实时更新）';
    // #55: the run's usage total sits with the run's other one-line facts
    $('detail-why').textContent = [reusedLine(end), runParamsLine([...state.events.values()]), runUsageLine([...state.events.values()]), end && t.detail ? `依据：${t.detail}` : ''].filter(Boolean).join(' · ');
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
  // #73: the drawer's close button
  if (typeof $('artifact-close')?.addEventListener === 'function') {
    $('artifact-close').addEventListener('click', () => { const d = $('artifact-drawer'); if (d) d.hidden = true; });
  }

  return {
    renderCells, renderGraph, flashRow, renderNodeDetail, selectNode, closeNodeDetail, renderRunFacts,
    // #97: the records list (the same one the page shows on open; a test calls it directly)
    renderList: showList,
    // 0b7923cc: 重跑命令要写清是哪次运行；测试用它设置页面自己的 state（与 loadRun 同一处）
    __setRunId: (id) => { state.runId = id; },
    // #73: a test's window on the page's own state (the live tick calls the same pair)
    __setEvents: (events) => { state.events = new Map(events.map((e) => [e.seq, e])); state.lastSeq = Math.max(0, ...events.map((e) => e.seq)); },
    __setCells: (cells) => { state.cells = cells; },
  };
}

const page = typeof document === 'undefined' ? null : createPage(document);

// `node --test` reaches the paint path through this: the same renderCells the page
// uses, handed its own event set. Nothing runs at import time without a DOM.
export const renderCellsForTest = (cells, events, { doc = null } = {}) => {
  const map = new Map();
  for (const ev of events) map.set(ev.seq, ev);
  const p = doc ? createPage(doc) : page;
  return p.renderCells(cells, map);
};

// #45: the same graph paint path, for a test: it hands `renderGraph` the cells and
// the event map and returns the graph it painted (null without a DOM).
export const renderGraphForTest = (cells, events, { doc = null } = {}) => {
  const map = new Map();
  for (const ev of events) map.set(ev.seq, ev);
  const p = doc ? createPage(doc) : page;
  return p.renderGraph(cells, map);
};

// #57: the picked step's detail, for a test — the same function the graph calls.
export const renderNodeDetailForTest = (stepKey, cells, events, { doc = null } = {}) => {
  const map = new Map();
  for (const ev of events) map.set(ev.seq, ev);
  const p = doc ? createPage(doc) : page;
  return p.renderNodeDetail(stepKey, { cells, events: map });
};
