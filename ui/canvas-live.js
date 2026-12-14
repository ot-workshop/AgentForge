// Pure helpers for the canvas's execution progress (#流水线:#17). No DOM in here:
// the page (ui/canvas.js) calls these and only paints what they return. Keeping them
// separate is also what lets `node --test` check the rules without a browser.
//
// Every rule below reads the server's own words: `/snapshot`'s `runs[].stages[]`
// (`key / stage / iteration / status / lastSeq`) and the projected `run.end`. Nothing
// here derives a status, invents an error code or re-sorts by file time.

// `/snapshot` lists runs newest first by `run_started_at`; a `?run=` value wins only
// when it names a run that exists.
export function pickRun(runs, wanted) {
  const list = Array.isArray(runs) ? runs : [];
  if (wanted && list.some((r) => r?.run_id === wanted)) return wanted;
  return list[0]?.run_id ?? null;
}

// The node's current round: the cell with the highest `iteration` for that stage id.
// Every round of the stage stays in `cells` for the inspector.
export function cellForNode(cells, nodeId) {
  const mine = (Array.isArray(cells) ? cells : []).filter((c) => c && c.stage === nodeId);
  if (!mine.length) return null;
  return mine.reduce((a, b) => (b.iteration >= a.iteration ? b : a));
}

// Colour class per `/snapshot` status. An unknown status gets no class rather than a
// made-up one; the badge still shows the word itself.
const STATUS_CLASS = { pending: 'pending', running: 'running', ok: 'ok', failed: 'failed' };
export function statusClass(status) {
  return STATUS_CLASS[status] ?? '';
}

// One line for the selected run's ending, from its `run.end` payload only.
export function endLine(runEndPayload) {
  const p = runEndPayload;
  if (!p) return '运行中（还没有 run.end）';
  if (p.status === 'ok') return '已结束：ok';
  if (p.status === 'failed') return `已结束：failed${p.code ? ` · ${p.code}` : ' · 无 code'}`;
  return `已结束：${p.status ?? '?'}`;
}

// What a failed node's tooltip adds: the run's own code when it has one, otherwise an
// explicit "no code" — never an invented one.
export function failureNote(cellStatus, runEndPayload) {
  if (cellStatus !== 'failed') return null;
  if (runEndPayload?.status === 'failed' && runEndPayload.code) return `错误码 ${runEndPayload.code}（run.end.payload.code）`;
  return '未结束/无 code（run.end 里没有 code）';
}

// Fold projected events into a page state (`{ lastSeq, runEnd }`) by seq: an event at
// or below the page's last seq is dropped, so a re-read never repeats a step.
export function mergeEvents(state, items) {
  const s = { lastSeq: state?.lastSeq ?? 0, runEnd: state?.runEnd ?? null };
  const list = [...(items ?? [])].sort((a, b) => a.seq - b.seq);
  for (const ev of list) {
    if (!ev || typeof ev.seq !== 'number' || ev.seq <= s.lastSeq) continue;
    s.lastSeq = ev.seq;
    if (ev.type === 'run.end') s.runEnd = ev;
  }
  return s;
}

// Sidebar rows for one run: one line per cell, the server's key/status/lastSeq.
export function roundLines(cells) {
  return (Array.isArray(cells) ? cells : []).map((c) => ({ key: c.key, status: c.status, lastSeq: c.lastSeq }));
}

// #96 B: the fan-out node's job — the instances of `nodeId` in the selected run's
// cells (`/snapshot`'s stages[]): cells whose stage is `<nodeId>~<n>`. Returns
// { status, key, iteration, total, done, ok, failed, running, cells } or null when
// the node has no cell in this run. All values are the server's own words.
export function jobForNode(cells, nodeId) {
  const main = cellForNode(cells, nodeId);
  if (!main) return null;
  const prefix = `${nodeId}~`;
  const insts = (Array.isArray(cells) ? cells : [])
    .filter((c) => c && typeof c.stage === 'string' && c.stage.startsWith(prefix) && /^\d+$/.test(c.stage.slice(prefix.length)))
    .map((c) => ({ name: c.stage, n: Number(c.stage.slice(prefix.length)), status: c.status, iteration: c.iteration ?? 1, key: c.key, lastSeq: c.lastSeq }))
    .sort((a, b) => a.n - b.n);
  // a node with no instance cell is not a job (every ordinary node)
  if (!insts.length) return null;
  const ok = insts.filter((c) => c.status === 'ok').length;
  const failed = insts.filter((c) => c.status === 'failed').length;
  const running = insts.filter((c) => c.status === 'running').length;
  return { status: main.status, key: main.key, iteration: main.iteration ?? 1, total: insts.length, done: ok + failed, ok, failed, running, cells: insts };
}

// One line for a job: `3/4 完成` (0/0 when the node has no instances yet).
export function jobProgressText(job) {
  if (!job) return '';
  return `${job.done}/${job.total} 完成`;
}
