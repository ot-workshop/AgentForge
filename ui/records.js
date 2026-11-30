// 运行记录页 (#流水线:#16). Everything on this page is what the server already
// projects: `/records/runs` (snapshot order + run.end payload), `/records/run/<id>`
// (snapshot cells + every projected event with its seq) and `/events?run=&since=`
// for a live run. No number on this page is computed from anything newer or older
// than those three responses.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const state = { version: null, runId: null, events: new Map(), source: null, lastSeq: 0 };

  async function getJson(url) {
    const r = await fetch(url, { headers: { accept: 'application/json' } });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  }

  // "为什么失败" comes from the run's own run.end payload, never from inferred state.
  function endText(end) {
    if (!end) return { label: '进行中', cls: 'running' };
    const p = end.payload ?? {};
    if (p.status === 'ok') return { label: '成功', cls: 'ok' };
    if (p.code === 'E_LIMIT_UNBOUNDED') return { label: '失败：达到循环上限，已按停止策略收尾', cls: 'failed', code: p.code };
    if (p.status === 'failed') return { label: '失败', cls: 'failed', code: p.code ?? null };
    return { label: p.status ?? '已结束', cls: '', code: p.code ?? null };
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
      const t = endText(run.status === 'running' ? null : { payload: { status: run.status, code: run.code } });
      const tr = document.createElement('tr');
      tr.className = run.status === 'running' ? 'running' : t.cls === 'failed' ? 'failed' : '';
      tr.innerHTML = `<td>${esc(run.run_started_at ?? '未知')}</td>` +
        `<td class="status-${esc(run.status)}">${esc(t.label)}</td>` +
        `<td>${esc(t.code ?? run.code ?? '')}</td>` +
        `<td>${esc(run.cells)}</td>` +
        `<td><a href="/records#${encodeURIComponent(run.run_id)}">${esc(run.run_id)}</a></td>`;
      tbody.appendChild(tr);
    }
    $('list-empty').hidden = rows.length > 0;
    $('list-pane').hidden = false;
    $('detail-pane').hidden = true;
    const wanted = decodeURIComponent(location.hash.slice(1));
    if (wanted) showDetail(wanted);
  }

  function renderCells(cells) {
    const tbody = $('steps').querySelector('tbody');
    tbody.innerHTML = '';
    for (const c of cells) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${esc(c.stage)}</td><td>@${esc(c.iteration)}</td>` +
        `<td class="status-${esc(c.status)}">${esc(c.status)}</td>` +
        `<td><span class="seq" title="事件 seq ${esc(c.lastSeq)}，见 /events?run=${esc(state.runId)}">${esc(c.lastSeq)}</span></td>`;
      tbody.appendChild(tr);
    }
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
    const t = endText(end);
    $('detail-state').textContent = end ? `${t.label}${t.code ? ` · ${t.code}` : ''}` : '进行中（实时更新）';
    if (!end) connectLive(runId);
  }

  function route() {
    const id = decodeURIComponent(location.hash.slice(1));
    if (id) return showDetail(id);
    return showList();
  }

  window.addEventListener('hashchange', route);
  route();
})();
