// AgentForge canvas (M2-A prototype). Interaction only: drag blocks onto the
// canvas, connect ports, export YAML. Execution stays in the existing
// orchestrator; validation goes through the repository's own validator
// (`forge serve` -> POST /validate, or `./bin/forge.js validate <file>`).
import { emptyFlow, parseFlow, exportFlow, semantics } from './flow-yaml.js';
import { NODE_W, NODE_H, layout as layoutFlow, routeEdges, bounds as graphBounds, panBy, zoomAt as zoomAround, fitView, allInside, minimap as minimapView, minimapPan, clampZoom, toGraph, ZOOM_MIN, ZOOM_MAX } from './canvas-layout.js';
// Pure progress rules (no DOM): tested by node --test in test/canvas-live.test.js.
import { pickRun, cellForNode, statusClass, endLine, failureNote, mergeEvents, roundLines, jobForNode, jobProgressText } from './canvas-live.js';
// #32 step 2: the node panel is built from the catalog's form model.
import { panelSpec, paramsObject, undeclaredRefs, getPath } from './canvas-panel.js';
import { nodeKind, formModel, groupControls, testControls } from './canvas-form.js';
import { setPath } from './canvas-panel.js';

// Node size and the default placement live in the pure layout module (#42 ③) so a
// test can assert the drawing without a browser.


const el = (id) => document.getElementById(id);
const canvas = el('canvas');
const nodesLayer = el('nodes');
const svg = el('edges');
const output = el('output');

const state = {
  flow: emptyFlow(),
  sel: null, // { kind: 'node', id } | { kind: 'edge', index }
  zoom: 1,
  // #96: the viewport over the graph — screen = pan + graph·zoom. Dragging the empty
  // canvas moves `pan`; the wheel / ± zoom around a point; 适应全图 sets both.
  pan: { x: 0, y: 0 },
  // #96 B: which job blocks are unfolded on the canvas (node id → true)
  jobsOpen: {},
  blocks: [],
  warnings: [],
  linking: null, // { from, x, y }
  nextId: 1,
  // Read-only execution progress (#流水线:#17). Cells come from `/snapshot` verbatim;
  // the page never derives a status. `runs` is in `/snapshot` order.
  runs: [],
  runId: null,
  // the events the live tick has folded so far (seq -> event), for the panel's own
  // facts (a rerun's `run.start.payload.resumed_from`); the progress panel read
  // `state.events` before this field existed and threw on every render (#54)
  events: new Map(),
  // #59 (AG-2): which right-column tab the reader has (选中 / 流程 / 管家) and whether
  // the column is folded away; the butler's conversation, as the server keeps it
  tab: 'selection',
  panelCollapsed: false,
  homer: { session: null, entries: [], sending: false, since: null, error: null },
  // #94: the 记忆 tab's two reads (GET /memory, GET /roles) — fetched when the tab is
  // opened, reloaded when the project changes; never written
  memory: { loaded: false, loading: false, data: null, error: null },
  roles: { loaded: false, loading: false, data: null, error: null },
  dirty: false,
  saveStatus: null,
  pipeline: { sending: false, startedAt: null, status: null, errors: [], shape: [], yaml: null, suggested: false, saved: null, saveMsg: null, overwrite: false },
  // #32 step 3: the flow file and the run-panel values (a run's values, not the
  // flow's defaults); `save-path` is the project-relative path the page will run.
  flowFile: null,
  runValues: {},
  runExecutor: 'demo',
  cells: [], // runs[].stages[] of `runId`, as /snapshot gave them
  runEnd: null, // the run's run.end projection, when it has ended
  lastSeq: 0,
  liveTimer: null,
  liveSource: null,
};

const STATUS_LABEL = { pending: '未开始', running: '运行中', ok: '成功', failed: '失败' };

// ---------- small helpers ----------
function link(href, text) {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = text;
  return a;
}

function say(text, isErr = false) {
  output.textContent = text;
  output.classList.toggle('err', !!isErr);
}

function elt(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function banner(text) {
  const b = el('banner');
  b.hidden = !text;
  b.textContent = text ?? '';
}

// #82 (shangxinha): the canvas looks at one project (?project=<name>); with more than
// one it shows a switcher in the header and names the project on the requests that
// read or write the project's files. One project (no table): nothing changes.
const projectName = (() => { try { return new URLSearchParams(location.search).get('project'); } catch { return null; } })();
const withProject = (url) => (projectName ? url + (url.includes('?') ? '&' : '?') + 'project=' + encodeURIComponent(projectName) : url);
// #101 (shangxinha: 「运行 … 找不到这次运行（E_UNKNOWN_RUN）」): the records page reads runs of
// ONE project (the first one when no `?project=` is given). The canvas is looking at
// `projectName`; its links and hints to /records must name it, or a run started in 测试
// opens the 正式 project's records and says the run does not exist.
const recordsUrl = (runId = null, hash = false) => {
  const base = '/records' + (projectName ? '?project=' + encodeURIComponent(projectName) : '') + (hash && runId ? '#' + encodeURIComponent(runId) : '');
  return base;
};

async function renderProjectPick() {
  const row = document.getElementById('project-row');
  const pick = document.getElementById('project-pick');
  if (!row || !pick) return;
  let body = null;
  try { body = await (await fetch('/projects')).json(); } catch { return; }
  const list = Array.isArray(body?.projects) ? body.projects : [];
  if (list.length < 2) return;
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const current = list.find((p) => p.name === projectName) ?? list[0];
  // #93: the picker says each project's switches in words, and the row beside it says
  // the current project's — 「看 ✓ 跑 ✗ 改 ✗」 — never a bare 「只读」 that hides why.
  const sw = (p) => `看 ✓ 跑 ${p.run ? '✓' : '✗'} 改 ${p.write ? '✓' : '✗'}`;
  pick.innerHTML = list.map((p) => '<option value="' + esc(p.name) + '"' + (p.name === current.name ? ' selected' : '') + '>' + esc(p.name) + '（' + esc(sw(p)) + '）</option>').join('');
  row.hidden = false;
  const note = document.getElementById('project-note');
  if (note) note.textContent = sw(current);
  let btn = document.getElementById('project-perms');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'project-perms';
    btn.type = 'button';
    btn.textContent = '项目权限';
    btn.addEventListener('click', () => renderProjectPerms());
    row.append(btn);
  }
  btn.hidden = false;
  const perms = document.getElementById('project-perms-box');
  if (perms && !perms.hidden) renderProjectPerms();
  pick.addEventListener('change', () => {
    const q = new URLSearchParams(location.search);
    q.set('project', pick.value);
    location.search = q.toString();
  });
}

async function serverAvailable() {
  if (location.protocol === 'file:') return false;
  try {
    const r = await fetch(withProject('/blocks'), { headers: { Accept: 'application/json' } });
    return r.ok;
  } catch {
    return false;
  }
}

// ---------- block library ----------
async function loadBlocks() {
  let data = null;
  let why = null;
  try {
    const r = await fetch(withProject('/blocks'));
    if (r.ok) data = await r.json();
    else why = `HTTP ${r.status}`;
  } catch (e) {
    data = null;
    why = e?.message ?? String(e);
  }
  if (!data) {
    // file:// page: use the copy generated by `node tools/canvas-sync.mjs`.
    try {
      data = await (await fetch('./blocks.json')).json();
      why = null;
    } catch {
      data = { blocks: [], warnings: [] };
      why = why ?? '没有 serve，也没有 blocks.json';
    }
  }
  state.blocks = data.blocks ?? [];
  state.warnings = [...(data.warnings ?? []), ...(why ? [`块库读取失败：${why}`] : [])];
  renderPalette();
}

// #43 ①: a block's display name — its `title:` from blocks/<id>/v<n>.yaml, else its
// id. The id is never replaced (edges, entry and the YAML keep it).
function blockTitle(b) {
  return (b && typeof b.title === 'string' && b.title.trim()) ? b.title.trim() : (b?.id ?? '');
}

// #74: an archive node is not a block — it has no `uses`, so the block library cannot
// offer it. It is offered here, next to the blocks, as one more thing to drag in.
export const ARCHIVE_REF = 'archive:collect';
function addArchiveNode(x, y) {
  let id = 'collect';
  let n = 1;
  while (state.flow.nodes.some((x2) => x2.id === id)) id = `collect-${n++}`;
  const node = { id, type: 'archive', include: ['**/*.html'], ui: { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) } };
  state.flow.nodes.push(node);
  if (!state.flow.entry) state.flow.entry = id;
  markDirty();
  return node;
}

function renderPalette() {
  const list = el('blocks');
  list.replaceChildren();
  for (const b of state.blocks) {
    const li = elt('li');
    li.draggable = true;
    li.dataset.ref = b.ref;
    // #43 ①: the display name is the block's `title:` (falling back to its id); the
    // ref stays the identity a drag carries and the YAML keeps.
    li.append(elt('span', 'name', blockTitle(b)), elt('small', '', `${b.ref} · ${b.agent ?? '—'} · in ${Object.keys(b.inputs ?? {}).join(',') || '—'}`));
    li.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', b.ref);
      e.dataTransfer.effectAllowed = 'copy';
    });
    list.append(li);
  }
  // #74: 「归档」 sits at the end of the library — it starts no process; it registers
  // the files other nodes of the run wrote (its panel has one field, `include`).
  {
    const li = elt('li');
    li.draggable = true;
    li.dataset.ref = ARCHIVE_REF;
    li.className = 'archive-entry';
    li.append(elt('span', 'name', '归档'), elt('small', '', 'type: archive · 收集其它节点写出的文件，不跑进程'));
    li.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', ARCHIVE_REF);
      e.dataTransfer.effectAllowed = 'copy';
    });
    li.addEventListener('dblclick', () => { const n = addArchiveNode(40 + state.flow.nodes.length * 210, 60); state.sel = { kind: 'node', id: n.id }; render(); });
    list.append(li);
  }
  if (!state.blocks.length) list.append(elt('li', 'muted', '块库为空'));
  const warn = el('block-warn');
  warn.hidden = !state.warnings.length;
  warn.textContent = state.warnings.length ? `块库提示（不影响画布）：\n${state.warnings.join('\n')}` : '';
}

// ---------- layout ----------
function nodeBox(id) {
  const n = state.flow.nodes.find((x) => x.id === id);
  if (!n) return null;
  return { x: n.ui.x, y: n.ui.y, w: NODE_W, h: NODE_H };
}

function autoLayout() {
  // #42 ③: the view's default placement — one row per depth from the entry, straight
  // down the page. #96: a layer of many nodes wraps into a grid of up to MAX_PER_ROW
  // (layoutFlow's default), so the drawing stays within a reasonable width.
  // Positions stay in memory; nothing writes them into YAML (#42 ②).
  const { pos } = layoutFlow({ nodes: state.flow.nodes, edges: state.flow.edges }, state.flow.entry);
  for (const n of state.flow.nodes) if (pos[n.id]) n.ui = { x: pos[n.id].x, y: pos[n.id].y };
}

// #96: the viewport (pan / zoom) — every function here only changes `state.pan` and
// `state.zoom`, never a node's ui.x / ui.y.
const MIN_ZOOM_BUTTON = 0.4; // the ± buttons stop here; 适应全图 may go to ZOOM_MIN (0.15)

function canvasSize() {
  const r = canvas.getBoundingClientRect();
  return { w: Math.max(0, r.width), h: Math.max(0, r.height) };
}

function resetView() {
  state.zoom = 1;
  state.pan = { x: 0, y: 0 };
}

// Graph positions as the router and fit view read them: {id: {x, y}}.
function graphPos() {
  const pos = {};
  for (const n of state.flow.nodes) if (n.ui) pos[n.id] = { x: n.ui.x, y: n.ui.y };
  return pos;
}

function fitAll() {
  const view = canvasSize();
  if (!view.w || !view.h) return;
  const fit = fitView(graphBounds(graphPos()), view);
  state.zoom = fit.zoom;
  state.pan = fit.pan;
}

// Check if all nodes are inside the viewport with the current pan/zoom (pure geometry).
function allNodesVisible() {
  return allInside(graphPos(), state.pan, state.zoom, canvasSize());
}

function setZoom(next, at) {
  const view = canvasSize();
  const anchor = at ?? { x: view.w / 2, y: view.h / 2 };
  const r = zoomAround(state.pan, state.zoom, next, anchor, { min: ZOOM_MIN, max: ZOOM_MAX });
  state.zoom = r.zoom;
  state.pan = r.pan;
}

// #96: the minimap in the canvas corner — the graph's box and the current viewport.
function renderMinimap() {
  const box = el('minimap');
  if (!box) return;
  const view = canvasSize();
  const map = { w: box.clientWidth, h: box.clientHeight };
  box.replaceChildren();
  if (!view.w || !view.h || !map.w || !map.h) return;
  const pos = graphPos();
  const m = minimapView(pos, state.pan, state.zoom, view, map);
  if (!m.box) return;
  for (const [id, p] of Object.entries(pos)) {
    const d = elt('div', 'mm-node');
    d.style.left = `${Math.round(m.offset.x + p.x * m.scale)}px`;
    d.style.top = `${Math.round(m.offset.y + p.y * m.scale)}px`;
    d.style.width = `${Math.max(2, Math.round(NODE_W * m.scale))}px`;
    d.style.height = `${Math.max(2, Math.round(NODE_H * m.scale))}px`;
    box.append(d);
  }
  const vp = elt('div', 'mm-view');
  vp.style.left = `${Math.round(m.viewport.x)}px`;
  vp.style.top = `${Math.round(m.viewport.y)}px`;
  vp.style.width = `${Math.round(m.viewport.w)}px`;
  vp.style.height = `${Math.round(m.viewport.h)}px`;
  box.append(vp);
}

function place(id, x, y) {
  const n = state.flow.nodes.find((x2) => x2.id === id);
  if (!n) return;
  n.ui = { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
}

function ensureLayout() {
  for (const n of state.flow.nodes) if (!n.ui) n.ui = null;
  if (state.flow.nodes.some((n) => !n.ui)) autoLayout();
}

// #65 (shangxinha 37b5982d): every edit on the canvas lives in memory until it is saved.
// markDirty() is called by the editors below; renderSave() shows the state; save() writes
// through POST /save-flow — the same validated path the generated flows use.
function markDirty() {
  state.dirty = state.openedSignature !== undefined && flowSignature(state.flow) !== state.openedSignature;
  renderSave();
}

function renderSave() {
  const btn = el('btn-save');
  const st = el('save-state');
  if (!btn) return;
  const out = el('save-status');
  if (btn) {
    btn.disabled = !state.flowFile || state.saving === true;
    btn.title = state.flowFile ? `写回 ${state.flowFile}（先校验）` : '先在上方选一个样例或用「高级 → 运行用路径」指定 flows/*.yaml';
  }
  if (st) st.hidden = !state.dirty;
  // #65: the unsaved mark is read from state only — never left over from a previous flow
  if (st && st.hidden !== !state.dirty) st.hidden = !state.dirty;
  if (out) {
    const m = state.saveStatus;
    if (out.hidden !== !m) out.hidden = !m;
    if (m) out.textContent = m.text ?? '';
  }
}

async function saveCanvasFlow(overwrite = false) {
  if (!state.flowFile) { say('先选一个样例，或在「高级 → 运行用路径」里指定 flows/<名字>.yaml，再保存。', true); return; }
  const text = exportFlow(state.flow);
  state.saving = true;
  state.saveStatus = { text: `正在保存 ${state.flowFile}…` };
  renderSave();
  let r = null;
  let j = null;
  try {
    r = await fetch(withProject('/save-flow'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flow: text, path: state.flowFile, overwrite }) });
    j = await r.json().catch(() => null);
  } catch {
    state.saving = false;
    state.saveStatus = { text: '没有连接服务：保存需要 forge serve 在跑。', err: true };
    renderSave();
    return;
  }
  state.saving = false;
  if (r.status === 200 && j?.saved) {
    state.dirty = false;
    state.openedSignature = flowSignature(state.flow);
    state.saveStatus = { text: `已保存 ${j.saved}：校验通过。` };
    say(`已保存 ${j.saved}（校验通过）。`);
    // 员工一号 review: the run uses the file, so read the list again — the saved
    // version is now what "选择样例…" offers and what a run will load
    try {
      const samples = await fetch(withProject('/samples')).then((x) => (x.ok ? x.json() : null));
      if (samples) refreshSamples(samples.samples ?? []);
    } catch { /* the file is saved; the sample list is a convenience */ }
  } else if (r.status === 409) {
    state.saveStatus = { text: `${state.flowFile} 已经存在。点「覆盖」才会替换它。`, conflict: true };
    const row = el('save-row');
    if (row && !el('btn-save-overwrite')) {
      const ov = document.createElement('button');
      ov.id = 'btn-save-overwrite';
      ov.type = 'button';
      ov.textContent = '覆盖';
      ov.addEventListener('click', async () => { ov.remove(); await saveCanvasFlow(true); });
      row.append(ov);
    }
  } else if (r.status === 422) {
    const errs = j?.errors ?? [];
    state.saveStatus = { text: `没有保存：校验没过（${errs.length} 条），见下方输出。`, err: true };
    say(`没有保存（校验没过，${errs.length} 条）：\n${errs.map((e) => `${e.code} ${e.path ?? ''}${e.fix?.action ? ` — ${e.fix.action}` : ''}`).join('\n')}`, true);
    highlightErrors(errs);
  } else {
    state.saveStatus = { text: `${j?.errors?.[0]?.code ?? `HTTP_${r.status}`}：${j?.errors?.[0]?.fix?.action ?? '保存失败'}`, err: true };
  }
  const ov = el('btn-save-overwrite');
  if (ov && r.status !== 409) ov.remove();
  renderSave();
}

// ---------- rendering ----------
function render() {
  // #93 (shangxinha: 「我根本看不到权限差异的配置」): the project table's two switches,
// shown and — on a server started with PROJECTS_EDIT=1 — changed here. A page that can
// widen its own permissions is no permission, so a server without that switch says so.
async function renderProjectPerms() {
  const box = document.getElementById('project-perms-box');
  if (!box) return;
  let body = null;
  try { body = await (await fetch('/projects')).json(); } catch { body = null; }
  box.replaceChildren();
  box.hidden = false;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'small';
  close.textContent = '关闭';
  close.addEventListener('click', () => { box.hidden = true; });
  const table = document.createElement('table');
  table.className = 'perms-table';
  const head = document.createElement('tr');
  for (const h of ['项目', '目录', '看', '跑', '改']) head.append(elmOf('th', h));
  table.append(head);
  const edits = [];
  for (const p of body?.projects ?? []) {
    const tr = document.createElement('tr');
    tr.append(elmOf('td', p.name), elmOf('td', p.root));
    tr.append(elmOf('td', '✓'));
    for (const k of ['run', 'write']) {
      const td = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(p[k]);
      cb.disabled = !body?.editable;
      cb.dataset.project = p.name;
      cb.dataset.switch = k;
      cb.addEventListener('change', () => { cb.dataset.touched = '1'; });
      td.append(cb);
      tr.append(td);
    }
    table.append(tr);
    edits.push(p.name);
  }
  const note = elmOf('p', body?.editable ? '看永远允许；跑 = 能否在画布上运行；改 = 能否保存流程、改凭据、定时任务、管家写文件。保存后立即生效。' : '这台服务不允许在页面上改权限（启动时没开 PROJECTS_EDIT=1）：下面是当前配置，改它要动部署目录里的 projects.json。');
  note.className = 'hint';
  const save = document.createElement('button');
  save.type = 'button';
  save.textContent = '保存';
  save.disabled = !body?.editable;
  save.addEventListener('click', async () => {
    const projects = [...box.querySelectorAll('input[data-project]')].reduce((m, cb) => {
      const cur = m.get(cb.dataset.project) ?? { name: cb.dataset.project, run: false, write: false };
      cur[cb.dataset.switch] = cb.checked;
      m[cb.dataset.project] = cur;
      return m;
    }, {});
    const r = await fetch('/projects', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projects: Object.values(projects) }) });
    const j = await r.json().catch(() => null);
    if (!r.ok) { note.textContent = `没有保存：${(j?.errors ?? []).map((e) => `${e.code} ${e.fix?.action ?? ''}`).join('；') || r.status}`; note.className = 'hint err'; return; }
    note.textContent = '已保存。';
    render();
    renderProjectPick();
  });
  box.append(close, table, note, save);
}

function elmOf(tag, text) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = String(text);
  return e;
}

// #89: the run bar is outside the tabs — repaint it with everything else
  renderRunBar();
  ensureLayout();
  const z = state.zoom;
  const tf = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${z})`;
  nodesLayer.style.transform = tf;
  nodesLayer.style.transformOrigin = '0 0';
  svg.style.transform = tf;
  svg.style.transformOrigin = '0 0';
  const level = el('zoom-level');
  if (level) level.textContent = `${Math.round(z * 100)}%`;
  renderNodes();
  renderEdges();
  renderMinimap();
  renderInspector();
  renderProgressPanel();
  renderSave();
}

function renderNodes() {
  nodesLayer.replaceChildren();
  // #32 step 3: a node whose inputs name a parameter the flow does not declare is
  // marked (same red frame the validator's errors use), with the reason on hover.
  const undeclared = new Map(undeclaredRefs(state.flow).map((x) => [x.node, x.missing]));
  for (const n of state.flow.nodes) {
    const node = elt('div', 'node');
    if (state.sel?.kind === 'node' && state.sel.id === n.id) node.classList.add('sel');
    node.dataset.id = n.id;
    if (undeclared.has(n.id)) {
      node.style.outline = '2px solid #b91c1c';
      node.title = `未声明的参数：${undeclared.get(n.id).map((k) => 'params.' + k).join('、')}（Flow 参数里没有声明）`;
    }
    node.style.left = `${n.ui.x}px`;
    node.style.top = `${n.ui.y}px`;
    const head = elt('header');
    // #43 ①: a node shows its block's Chinese name; the id stays the identity (and
    // the fallback, and the tooltip).
    const blk = n.uses ? state.blocks.find((b) => b.ref === n.uses) : null;
    const idSpan = elt('span', 'id', blk ? blockTitle(blk) : n.id);
    idSpan.title = `${n.id}${blk ? ` · ${blk.ref}` : ''}`;
    head.append(idSpan);
    if (state.flow.entry === n.id) head.append(elt('span', 'badge entry', 'entry'));
    const prog = runCellFor(n.id);
    if (prog) {
      // The marker is the node's cell in the selected run: `key` and `status` are the
      // server's words, only the colour class is the page's.
      node.classList.add('run', `run-${statusClass(prog.cell.status)}`);
      node.dataset.runKey = prog.cell.key;
      const b = elt('span', `badge run ${statusClass(prog.cell.status)}`, `${prog.cell.key}·${prog.cell.status}`);
      b.title = prog.reason;
      head.append(b);
    }
    // #96 B: a fan-out node is a job — its instances (`<id>~<n>` cells of the same
    // run) fold under it: 「3/4 完成」 and, when unfolded, each instance's status.
    // The main node's own badge above stays the job's status from /snapshot.
    const job = jobForNode(state.cells, n.id);
    if (job) {
      node.classList.add('node-job');
      const summary = elt('div', 'job-summary');
      const open = Boolean(state.jobsOpen?.[n.id]);
      const fold = elt('button', 'job-fold', open ? '▾' : '▸');
      fold.type = 'button';
      fold.title = '展开 / 收起这个 job 的实例';
      fold.dataset.job = n.id;
      fold.addEventListener('click', (ev) => { ev.stopPropagation(); state.jobsOpen = { ...(state.jobsOpen ?? {}), [n.id]: !(state.jobsOpen ?? {})[n.id] }; render(); });
      summary.append(fold, elt('span', 'job-count', jobProgressText(job)), elt('span', 'job-total', `（共 ${job.total} 个实例${job.failed ? `，失败 ${job.failed}` : ''}）`));
      node.append(summary);
      if (open) {
        const ul = elt('ul', 'job-instances');
        for (const c of job.cells) ul.append(elt('li', `status-${statusClass(c.status)}`, `${c.name} · ${c.status}`));
        node.append(ul);
      }
    }
    // #74: an archive node has its own colour and says what it collects
    if (n.type === 'archive') {
      node.classList.add('node-archive');
      const inc = Array.isArray(n.include) ? n.include : (n.include ? [n.include] : []);
      head.append(elt('span', 'badge archive', '归档'));
      node.append(head);
      node.append(elt('div', 'body', `收集 ${inc.join('、') || '（未设 include）'}`));
      const pinA = elt('div', 'port in'); pinA.title = '输入端：接在写文件的节点之后'; pinA.dataset.in = n.id;
      const poutA = elt('div', 'port out'); poutA.title = '输出端'; poutA.dataset.out = n.id;
      node.append(pinA, poutA);
      nodesLayer.append(node);
      continue;
    }
    node.append(head);
    node.append(elt('div', 'body', blk ? `${n.id} · ${n.uses}` : (n.uses || '（未选块）')));
    const pin = elt('div', 'port in');
    pin.title = '输入端：从另一个节点的输出拖过来';
    pin.dataset.in = n.id;
    const pout = elt('div', 'port out');
    pout.title = '输出端：拖到一个节点的输入端连边';
    pout.dataset.out = n.id;
    node.append(pin, pout);
    nodesLayer.append(node);
  }
  for (const node of nodesLayer.children) {
    const id = node.dataset.id;
    node.addEventListener('pointerdown', (e) => {
      if (e.target.classList.contains('port')) return;
      state.sel = { kind: 'node', id };
      if (state.flow.entry !== id && e.detail === 2 && e.target.closest('header')) {
        state.flow.entry = id;
      }
      render();
      startDrag(e, id, node);
    });
  }
}

// ---------- execution progress (read-only, #流水线:#17) ----------
// "The node's current round" is the cell with the highest iteration for the node's id
// in the selected run; every round of it stays visible in the inspector. Nothing here
// decides a status: `pending/running/ok/failed` is `/snapshot`'s word for the cell.
function runCellFor(nodeId) {
  const cell = cellForNode(state.cells, nodeId);
  if (!cell) return null;
  const note = failureNote(cell.status, state.runEnd?.payload);
  let reason = `key=${cell.key} status=${cell.status} lastSeq=${cell.lastSeq}（来自 /snapshot runs[].stages[]）`;
  if (note) reason += `\n${note}`;
  return { cell, reason };
}

function runEndText() {
  if (!state.runId) return '';
  return endLine(state.runEnd?.payload ?? null);
}

function stopLive() {
  if (state.liveTimer) clearTimeout(state.liveTimer);
  if (state.liveSource) state.liveSource.close();
  state.liveTimer = null;
  state.liveSource = null;
}

function foldEvents(events) {
  for (const e of events) if (e && Number.isInteger(e.seq)) state.events.set(e.seq, e);
  const next = mergeEvents({ lastSeq: state.lastSeq, runEnd: state.runEnd }, events);
  state.lastSeq = next.lastSeq;
  state.runEnd = next.runEnd;
}

// One tick = `/snapshot` (cells are the status source) + `/events?since=lastSeq` (the
// run.end and the seq the page has reached). `/events` closes an empty result set at
// once (A2.4b), so a closed stream is a tick, not an error: the next tick carries the
// page's last seq. Same shape as the records page (#流水线:#16).
const LIVE_TICK_MS = 2000;

async function liveTick() {
  const id = state.runId;
  if (!id) return;
  try {
    const r = await fetch(withProject('/snapshot'), { headers: { Accept: 'application/json' } });
    if (r.ok) {
      const snap = await r.json();
      if (state.runId !== id) return;
      state.runs = snap.runs ?? [];
      const run = state.runs.find((x) => x.run_id === id);
      if (run) state.cells = run.stages ?? [];
    }
    const ev = await fetch(withProject(`/events?run=${encodeURIComponent(id)}&since=${state.lastSeq}`), { headers: { Accept: 'text/event-stream' } });
    if (ev.ok) {
      const text = await ev.text();
      const events = text.split('\n\n').filter(Boolean).map((f) => JSON.parse(f.replace(/^data: /, '')));
      foldEvents(events);
    }
  } catch {
    /* a failed tick leaves the last status on screen; the next tick retries */
  }
  if (state.runId !== id) return;
  render();
  if (state.runId && !state.runEnd) {
    state.liveTimer = setTimeout(liveTick, LIVE_TICK_MS);
    // A tab stays awake because it has other work; a headless check must be able to
    // end while the tick is pending, so only the pending timer is unref'd.
    state.liveTimer?.unref?.();
  }
}

async function selectRun(id) {
  stopLive();
  state.runId = id || null;
  // #59 (员工一号): ?run= is the only place the picked run lives — a reload and the
  // butler both read it; picking here writes it.
  {
    const u = new URL(location.href);
    if (id) u.searchParams.set('run', id); else u.searchParams.delete('run');
    history.replaceState(null, '', u);
  }
  state.runEnd = null;
  state.lastSeq = 0;
  state.cells = [];
  state.events = new Map();
  if (!id) {
    render();
    return;
  }
  const r = await fetch(withProject('/snapshot'), { headers: { Accept: 'application/json' } });
  if (r.ok) {
    const snap = await r.json();
    state.runs = snap.runs ?? [];
    const run = state.runs.find((x) => x.run_id === id);
    if (run) state.cells = run.stages ?? [];
  }
  await liveTick();
}

async function loadRuns() {
  try {
    const r = await fetch(withProject('/snapshot'), { headers: { Accept: 'application/json' } });
    if (!r.ok) return;
    const snap = await r.json();
    state.runs = snap.runs ?? [];
  } catch {
    state.runs = [];
  }
}

function renderProgressPanel() {
  const sel = el('run-select');
  if (!sel) return;
  sel.replaceChildren();
  sel.append(new Option('（不看运行）', ''));
  for (const r of state.runs) sel.append(new Option(`${r.run_id}${r.run_started_at ? ` · ${r.run_started_at}` : ''}`, r.run_id));
  sel.value = state.runId ?? '';
  const info = el('run-info');
  if (!info) return;
  info.replaceChildren();
  if (!state.runId) {
    info.append(elt('p', 'muted', '选一次运行后，节点上会显示它的状态；状态来自 /snapshot，页面不推算。'));
    return;
  }
  info.append(elt('p', `run-end ${state.runEnd?.payload?.status ?? 'running'}`, runEndText()));
  // A rerun says what it continues, read from its own run.start.payload (#流水线:#18).
  const resumeEv = [...state.events.values()].find((e) => e.type === 'run.start');
  const resumedFrom = resumeEv?.payload?.resumed_from;
  if (resumedFrom) info.append(elt('p', 'muted resumed', `续跑自 ${resumedFrom.run_id}@${resumedFrom.stage}@${resumedFrom.iteration}`));
  const rounds = elt('ul', 'rounds');
  for (const r of roundLines(state.cells)) {
    const li = elt('li', `status-${statusClass(r.status)}`, `${r.key} · ${r.status} · lastSeq ${r.lastSeq}`);
    li.dataset.key = r.key;
    rounds.append(li);
  }
  if (!roundLines(state.cells).length) rounds.append(elt('li', 'muted', '这次运行还没有阶段。'));
  info.append(rounds);
}

function startLive() {
  if (!state.runId) return;
  state.liveTimer = setTimeout(liveTick, LIVE_TICK_MS);
  state.liveTimer?.unref?.();
}

function startDrag(e, id, node) {
  const n = state.flow.nodes.find((x) => x.id === id);
  const startX = e.clientX;
  const startY = e.clientY;
  const ox = n.ui.x;
  const oy = n.ui.y;
  const move = (ev) => {
    place(id, ox + (ev.clientX - startX) / state.zoom, oy + (ev.clientY - startY) / state.zoom);
    node.style.left = `${n.ui.x}px`;
    node.style.top = `${n.ui.y}px`;
    renderEdges();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// #42 ③: edges are straight segments from ui/canvas-layout.js — a forward edge is one
// line from one box's bottom edge to the next box's top edge, a back edge is the
// dashed route below and around the boxes it returns past. The route is computed once
// per render from the current positions, so dragging a node redraws it.
function edgeRoutes() {
  const pos = {};
  for (const n of state.flow.nodes) pos[n.id] = { x: n.ui.x, y: n.ui.y };
  return routeEdges({ edges: state.flow.edges }, pos);
}

function renderEdges() {
  for (const g of [...svg.querySelectorAll('g.edge')]) g.remove();
  const routed = edgeRoutes();
  state.flow.edges.forEach((e, idx) => {
    const segs = routed.segs[idx] ?? [];
    if (!segs.length) return;
    const isBack = routed.back[idx] === true;
    const selected = state.sel?.kind === 'edge' && state.sel.index === idx;
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.classList.add('edge');
    if (isBack) g.classList.add('back');
    const { mx, my } = segs[Math.floor((segs.length - 1) / 2)];
    const paths = segs.map((seg, k) => {
      const d = `M${seg.x1},${seg.y1} L${seg.x2},${seg.y2}`;
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      line.setAttribute('d', d);
      line.setAttribute('class', `line${selected ? ' sel' : ''}${isBack ? ' back' : ''}`);
      // one arrow, at the end of the route
      if (k === segs.length - 1) line.setAttribute('marker-end', `url(#${selected ? 'arrow-sel' : 'arrow'})`);
      if (k === 0) {
        // the hit area spans the whole route: the first segment carries it, the rest
        // are drawn on top
        const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        hit.setAttribute('d', segs.map((s) => `M${s.x1},${s.y1} L${s.x2},${s.y2}`).join(' '));
        hit.setAttribute('class', 'hit');
        hit.addEventListener('pointerdown', (ev) => {
          ev.stopPropagation();
          state.sel = { kind: 'edge', index: idx };
          render();
        });
        g.append(hit);
      }
      return line;
    });
    g.append(...paths);
    if (e.on && typeof e.on === 'object') {
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.setAttribute('x', String(mx));
      t.setAttribute('y', String(my - 6));
      t.setAttribute('text-anchor', 'middle');
      t.textContent = `${e.on.from ?? ''} ${e.on.status ?? ''}`.trim();
      g.append(t);
    }
    svg.append(g);
  });
  if (state.linking) {
    const a = nodeBox(state.linking.from);
    if (a) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      // #96: the linking preview is drawn in graph coordinates (the svg is panned and
      // zoomed like the nodes), so the pointer is converted back to the graph
      const g = toGraph(state.pan, state.zoom, state.linking);
      line.setAttribute('d', `M${a.x + a.w / 2},${a.y + a.h} L${g.x},${g.y}`);
      line.setAttribute('stroke', '#b45309');
      line.setAttribute('stroke-dasharray', '4 3');
      line.setAttribute('fill', 'none');
      svg.append(line);
    }
  }
}

// ---------- inspector ----------
function field(label, input) {
  const l = elt('label', 'field');
  l.append(elt('span', '', label), input);
  return l;
}

// ---------- right column: tabs, fold, the butler (#59, AG-2) ----------
const HOMER_POLL_MS = 2000;
// #62 (员工一号 review): the constant never bounded anything in the page — the fetch's
// abort is the pipeline box's (`PIPELINE_GIVE_UP_MS`, below). The answer is due at the
// same moment as the generation's, so one value says how long the butler may take.
const PIPELINE_GIVE_UP_MS = 10 * 60_000 - 15_000;

function renderTabs() {
  const tabs = { selection: el('tab-selection'), flow: el('tab-flow'), homer: el('tab-homer'), memory: el('tab-memory') };
  const panes = { selection: el('pane-selection'), flow: el('pane-flow'), homer: el('pane-homer'), memory: el('pane-memory') };
  if (!tabs.selection) return;
  for (const [k, b] of Object.entries(tabs)) {
    const on = state.tab === k && !state.panelCollapsed;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
    if (!b.dataset.wired) {
      b.dataset.wired = '1';
      b.addEventListener('click', () => { state.tab = k; state.panelCollapsed = false; render(); if (k === 'homer') homerOpen(); if (k === 'memory') memoryOpen(); });
    }
  }
  const fold = el('tab-fold');
  if (fold && !fold.dataset.wired) {
    fold.dataset.wired = '1';
    fold.addEventListener('click', () => { state.panelCollapsed = !state.panelCollapsed; render(); });
  }
  if (fold) fold.textContent = state.panelCollapsed ? '»' : '«';
  for (const [k, p] of Object.entries(panes)) if (p) p.hidden = state.panelCollapsed || state.tab !== k;
  if (tabs.selection?.parentElement?.parentElement) tabs.selection.parentElement.parentElement.classList.toggle('collapsed', state.panelCollapsed);
  // the flow tab's fields are the selection pane's (the same catalog form); they are
  // rendered by renderInspector's own body below, so only their visibility is here
  const selTitle = el('sel-title');
  if (selTitle) selTitle.hidden = true;
  if (state.tab === 'flow' && !state.panelCollapsed) {
    const head = el('flow-head');
    if (head) head.hidden = false;
    const wrap = el('flow-wrap');
    if (wrap) wrap.hidden = false;
  }
  if (state.tab === 'homer' && !state.panelCollapsed) { renderHomer(); wirePipeline(); renderPipeline(); }
  if (state.tab === 'memory' && !state.panelCollapsed) { renderMemoryPane(); if (!state.memory.loaded && !state.memory.loading) memoryOpen(); }
}

// ---------- #94: the 记忆 tab (project memory, each agent's notes, agent roles) --------
// Read-only. Two reads, both of the project named in the URL (`withProject`), both
// allowed in a read-only project: GET /memory (notes grouped by layer, README fallback)
// and GET /roles (each agent → responsibility → role). Opening the tab fetches both;
// a failed read says so in the pane instead of showing an empty list.
async function memoryOpen() {
  if (state.memory.loading) return;
  state.memory.loading = true;
  const [mem, roles] = await Promise.all([
    fetch(withProject('/memory'), { headers: { Accept: 'application/json' } }).then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => null) })).catch(() => ({ ok: false, body: null })),
    fetch(withProject('/roles'), { headers: { Accept: 'application/json' } }).then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => null) })).catch(() => ({ ok: false, body: null })),
  ]);
  state.memory = { loaded: true, loading: false, data: mem.ok ? mem.body : null, error: mem.ok ? null : memoryReadError(mem.body, 'GET /memory') };
  state.roles = { loaded: true, loading: false, data: roles.ok ? roles.body : null, error: roles.ok ? null : memoryReadError(roles.body, 'GET /roles') };
  renderMemoryPane();
}

function memoryReadError(body, what) {
  const e = Array.isArray(body?.errors) ? body.errors[0] : null;
  const detail = e?.fix?.action ?? e?.message ?? e?.code ?? null;
  return detail ? `读不到（${what}）：${detail}` : `读不到（${what}）：服务没有正常回应`;
}

function renderMemoryPane() {
  const pBody = el('mem-project-body');
  const aBody = el('mem-agents-body');
  const rBody = el('mem-roles-body');
  if (!pBody || !aBody || !rBody) return;
  [pBody, aBody, rBody].forEach((b) => b.replaceChildren());
  if (state.memory.error || !state.memory.data) {
    pBody.append(elt('p', 'mem-empty', state.memory.error ?? '正在读项目记忆…'));
  } else {
    renderProjectMemory(pBody, state.memory.data);
  }
  if (state.memory.error || !state.memory.data) {
    aBody.append(elt('p', 'mem-empty', state.memory.error ?? '正在读各 agent 的工作笔记…'));
  } else {
    renderAgentNotes(aBody, state.memory.data);
  }
  if (state.roles.error || !state.roles.data) {
    rBody.append(elt('p', 'mem-empty', state.roles.error ?? '正在读 agent 职责…'));
  } else {
    renderRoles(rBody, state.roles.data);
  }
}

// One note: its id is the summary (click to open the full text and its source); a
// short preview stays visible while closed. conflicts / supersedes are tags, not edits.
function memoryNoteEl(note) {
  const det = elt('details', 'mem-note');
  det.dataset.id = note.id;
  const sum = elt('summary', '');
  sum.append(elt('span', 'mem-id', note.id));
  det.append(sum);
  const line = elt('div', 'mem-preview', memoryPreview(note.body));
  det.append(line);
  const tags = elt('div', 'mem-meta');
  if (note.stage) tags.append(elt('span', 'mem-tag', `stage ${note.stage}`));
  if (note.at) tags.append(elt('span', 'mem-tag', String(note.at).slice(0, 16).replace('T', ' ')));
  if (note.use) tags.append(elt('span', 'mem-tag', `用过 ${note.use} 次`));
  if (note.superseded_by) tags.append(elt('span', 'mem-tag superseded', `已被 ${note.superseded_by} 取代`));
  if (Array.isArray(note.conflicts) && note.conflicts.length) tags.append(elt('span', 'mem-tag conflict', `冲突：${note.conflicts.join('、')}`));
  det.append(tags);
  const full = elt('div', 'mem-full');
  full.append(elt('div', 'mem-meta', `来源：${[note.run ? `run ${note.run}` : null, note.stage ? `stage ${note.stage}` : null, note.iteration ? `第 ${note.iteration} 轮` : null, note.at ? `时间 ${note.at}` : null, note.file].filter(Boolean).join(' · ')}`));
  if (note.title) full.append(elt('div', 'mem-meta', `标题：${note.title}`));
  if (note.reason) full.append(elt('div', 'mem-meta', `理由：${note.reason}`));
  if (Array.isArray(note.supersedes) && note.supersedes.length) full.append(elt('div', 'mem-meta', `取代了：${note.supersedes.join('、')}`));
  if (Array.isArray(note.conflicts) && note.conflicts.length) full.append(elt('div', 'mem-meta', `与其他结论冲突：${note.conflicts.join('、')}`));
  full.append(elt('pre', 'mem-text', note.body));
  det.append(full);
  return det;
}

const memoryPreview = (body) => {
  const one = String(body ?? '').replace(/\s+/g, ' ').trim();
  return one.length > 80 ? one.slice(0, 80) + '…' : one;
};

function renderProjectMemory(box, data) {
  const project = Array.isArray(data.project) ? data.project : [];
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const other = Array.isArray(data.other) ? data.other : [];
  if (!project.length) {
    box.append(elt('p', 'mem-empty', '这个项目还没有任何项目记忆'));
    // #94: the README is the butler's background, not a memory note — say so
    if (data.fallback) {
      const fb = elt('div', 'mem-fallback');
      if (data.fallback.missing || data.fallback.body === null) {
        fb.append(elt('p', '', `发现回退（fallback）：${data.fallback.source ?? 'README.md'} 也不存在或为空，没有可显示的项目背景。`));
      } else {
        fb.append(elt('p', '', `以下不是项目记忆，是回退到 ${data.fallback.source}（项目背景，管家答题时读它）：`));
        fb.append(elt('pre', 'mem-fallback-text', data.fallback.body));
      }
      box.append(fb);
    }
  }
  for (const n of project) box.append(memoryNoteEl(n));
  if (groups.length) {
    box.append(elt('h4', 'mem-meta', '组记忆（L2 · group）'));
    for (const n of groups) box.append(memoryNoteEl(n));
  }
  if (other.length) {
    box.append(elt('h4', 'mem-meta', '其他笔记'));
    for (const n of other) box.append(memoryNoteEl(n));
  }
}

function renderAgentNotes(box, data) {
  const agents = Array.isArray(data.agents) ? data.agents : [];
  if (!agents.length) {
    box.append(elt('p', 'mem-empty', '还没有任何 agent 的工作笔记'));
    return;
  }
  for (const a of agents) {
    const sec = elt('section', 'mem-agent');
    sec.dataset.owner = a.owner;
    sec.append(elt('h4', '', `agent ${a.owner}`));
    if (!Array.isArray(a.notes) || !a.notes.length) {
      sec.append(elt('p', 'mem-empty', `agent ${a.owner} 还没有工作笔记`));
    } else {
      for (const n of a.notes) sec.append(memoryNoteEl(n));
    }
    box.append(sec);
  }
}

function roleFields(box, r) {
  const row = (label, value) => {
    if (value === null || value === undefined || value === '') return;
    const p = elt('p', 'agent-row');
    p.append(elt('b', '', `${label}：`), elt('span', '', String(value)));
    box.append(p);
  };
  const list = (label, xs) => {
    if (!Array.isArray(xs) || !xs.length) return;
    box.append(elt('p', 'agent-row', `${label}：`));
    const ul = elt('ul', '');
    for (const x of xs) ul.append(elt('li', '', x));
    box.append(ul);
  };
  row('agent 名', r.name);
  if (r.identity?.role) row('角色（identity.role）', r.identity.role);
  row('responsibility', r.responsibility);
  row('文件', r.file);
  if (r.problem) {
    box.append(elt('p', 'agent-problem', `problem：${r.problem}`));
    return;
  }
  if (!r.role) return;
  row('职责文件', r.role.file);
  row('mission', r.role.mission);
  list('criteria', r.role.criteria);
  row('may', Array.isArray(r.role.may) && r.role.may.length ? r.role.may.join('、') : null);
  row('may_not', Array.isArray(r.role.may_not) && r.role.may_not.length ? r.role.may_not.join('、') : null);
}

function renderRoles(box, data) {
  const agents = Array.isArray(data.agents) ? data.agents : [];
  if (!agents.length) {
    box.append(elt('p', 'mem-empty', '这个项目还没有任何 agent 规范（agents/*.yaml）'));
    return;
  }
  for (const r of agents) {
    const sec = elt('section', 'mem-agent');
    sec.dataset.agent = r.name;
    sec.append(elt('h4', '', `${r.name}${r.identity?.role ? `（${r.identity.role}）` : ''}`));
    if (r.role?.mission) sec.append(elt('p', 'mem-preview', r.role.mission));
    else if (r.problem) sec.append(elt('p', 'agent-problem', r.problem));
    box.append(sec);
  }
}

// The agent node's own part of 选中节点: agent name (spec `name`, identity.role),
// `responsibility` → the role id, and the role's mission/criteria/may/may_not — read
// from the same GET /roles the 记忆 tab reads (no second copy of the data). Read-only.
function agentRoleBlock(n) {
  const sec = elt('section', 'agent-role');
  sec.id = `agent-role-${n.id}`;
  sec.append(elt('h4', '', '职责（只读）'));
  const body = elt('div', 'agent-role-body');
  body.append(elt('p', 'muted', '正在读 agent 职责…'));
  sec.append(body);
  const am = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(String(n.uses ?? ''));
  fetch(withProject(`/agent-info?uses=${encodeURIComponent(n.uses)}&node=${encodeURIComponent(n.id)}&runtime=${encodeURIComponent(JSON.stringify(n.runtime ?? null))}`))
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((info) => {
      if (!info || info.agentMissing || !info.agent?.file) return { missing: info?.agentMissing ?? `这个节点（${n.uses ?? '?'}）没有对应的 agents/*.yaml` };
      const id = String(info.agent.file).replace(/^agents\//, '').replace(/\.ya?ml$/, '');
      return fetch(withProject('/roles'), { headers: { Accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => (j && Array.isArray(j.agents) ? j.agents.find((a) => a.name === id) ?? { name: id, file: info.agent.file, identity: null, responsibility: info.agent.responsibility ?? null, role: null, problem: `GET /roles 里没有 agents/${id}.yaml` } : { name: id, file: info.agent.file, identity: null, responsibility: info.agent.responsibility ?? null, role: null, problem: '读不到 GET /roles' }))
        .catch(() => ({ name: id, file: info.agent.file, identity: null, responsibility: info.agent.responsibility ?? null, role: null, problem: '读不到 GET /roles（服务不在线？）' }));
    })
    .then((r) => {
      body.replaceChildren();
      if (r.missing) { body.append(elt('p', 'agent-problem', r.missing)); return; }
      roleFields(body, r);
    })
    .catch(() => { body.replaceChildren(elt('p', 'agent-problem', '读不到 agent 职责（服务不在线？）')); });
  return sec;
}

function homerEl(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

// The butler's pane: the conversation the server keeps, a question box, and the run
// the reader is looking at (from ?run=, the one source of truth for it).
async function homerOpen() {
  const log = el('homer-log');
  if (!log) return;
  if (el('homer-form') && !log.dataset.wired) {
    log.dataset.wired = '1';
    const form = el('homer-form');
    form?.addEventListener?.('submit', (ev) => { ev.preventDefault(); homerAsk(); });
    el('homer-new')?.addEventListener?.('click', () => homerNewSession());
    el('homer-session')?.addEventListener?.('change', () => { state.homer.session = el('homer-session').value || null; homerLoad(); });
  }
  const sessions = await fetch(withProject('/homer/chat')).then((r) => (r.ok ? r.json() : { sessions: [] })).catch(() => ({ sessions: [] }));
  const sel = el('homer-session');
  if (sel) {
    sel.replaceChildren();
    for (const s of sessions.sessions ?? []) sel.append(new Option(`${s.session}${s.at ? ` · ${s.at.slice(5, 16)}` : ''}`, s.session));
    if (state.homer.session) sel.value = state.homer.session;
    else if (sel.options.length) state.homer.session = sel.options[0].value;
    sel.value = state.homer.session ?? '';
  }
  await homerLoad();
}

async function homerLoad() {
  const q = state.homer.session ? `?session=${encodeURIComponent(state.homer.session)}` : '';
  const j = await fetch(withProject(`/homer/ask${q}`)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (j?.session) state.homer.session = j.session;
  if (Array.isArray(j?.entries)) state.homer.entries = j.entries;
  renderHomer();
}

async function homerNewSession() {
  const j = await fetch(withProject('/homer/chat'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (j?.session) { state.homer.session = j.session; state.homer.entries = j.entries ?? []; }
  renderHomer();
}

function currentRunForHomer() {
  return new URL(location.href).searchParams.get('run');
}

// #59 (员工一号 323df65b): the POST is synchronous — render its answer when it comes
// back; a 2 s poll only covers "the POST failed but the server did write the answer".
// The 90 s ceiling is the server's: the button shows the seconds used and is replaced
// by the server's own error, not a second timeout of our own.
async function homerAsk() {
  if (state.homer.sending) return;
  const box = el('homer-question');
  const text = String(box?.value ?? '').trim();
  if (!text) return;
  const run = currentRunForHomer();
  state.homer.sending = true;
  state.homer.startedAt = Date.now();
  state.homer.error = null;
  if (box) box.value = '';
  renderHomer();
  const stopTick = setInterval(() => renderHomer(), 1000);
  let j = null;
  try {
    const r = await fetch(withProject('/homer/ask'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: text, ...(run ? { run } : {}), ...(state.homer.session ? { session: state.homer.session } : {}) }) });
    j = await r.json().catch(() => null);
  } catch {
    j = null;
  }
  clearInterval(stopTick);
  state.homer.sending = false;
  if (j?.session) state.homer.session = j.session;
  // the question is shown at once, then the POST's own answer (or its refusal) — the
  // conversation file is the store, but the reply is what the reader is waiting for
  // 员工一号's 2: "帮我建一条…的流程" — the answer is a flow, so the chat re-asks through
  // the generation path (the box, with the chat's own prompt); the box shows, saves, runs.
  if (j?.kind === 'flow') {
    // 员工一号's 2: the chat was asked for a flow and the server answered with the same
    // result the box gives. Put it in the box (shown, validated, savable, runnable) and
    // say so in the chat — no second question, no second model call.
    state.homer.entries.push({ kind: 'answer', answer: j.answer ?? '', sources: j.sources ?? [], runtime: j.runtime ?? {}, duration_ms: j.runtime?.duration_ms, usage: j.runtime?.usage, viaChat: true });
    if (j.yaml) {
      const st = state.pipeline;
      st.yaml = j.yaml;
      st.errors = j.errors ?? [];
      st.shape = j.shape ?? [];
      st.saved = null;
      st.saveMsg = null;
      st.overwrite = false;
      st.status = { kind: st.errors.length ? 'invalid' : 'valid', seconds: ((Date.now() - (state.homer.startedAt ?? Date.now())) / 1000).toFixed(1), fromChat: true };
      const p = el('pipeline-path');
      const id = /^id:\s*([\w.-]+)/m.exec(j.yaml)?.[1];
      if (p) p.value = `flows/${id ?? 'generated'}.yaml`;
      const det = el('homer-pipeline');
      if (det) det.open = true;
    } else {
      const e = j.errors?.[0];
      state.homer.error = e ?? { code: 'E_HOMER_UNAVAILABLE', fix: { action: '没有收到流程', detail: '重试，或说得更短' } };
    }
    renderPipeline();
  } else if (j && j.kind === 'flow') {  } else if (j && !j.errors && typeof j.answer === 'string') {
    state.homer.entries.push({ kind: 'answer', answer: j.answer, sources: j.sources ?? [], runtime: j.runtime ?? {}, duration_ms: j.runtime?.duration_ms, usage: j.runtime?.usage });
  } else {
    state.homer.error = j?.errors?.[0] ?? { code: 'E_HOMER_UNAVAILABLE', fix: { action: '没有收到回答', detail: '网络或服务不可用' } };
    // the fallback poll: the answer may still have been written even if the reply was lost
    await new Promise((r) => setTimeout(r, HOMER_POLL_MS));
    await homerLoad();
    const last = [...state.homer.entries].reverse().find((e) => e.kind === 'answer' || e.kind === 'error');
    if (last?.kind === 'answer') state.homer.error = null;
    else if (last?.kind === 'error') state.homer.error = j?.errors?.[0] ?? { code: last.code ?? 'E_HOMER_UNAVAILABLE', fix: { action: '上次提问失败' } };
  }
  renderHomer();
}

// AG-3 (#58, 员工一号 1d91e9ce): a flow from a sentence. The page shows the seconds
// used while waiting, the server's own refusal (with what to do) when it comes, the
// validator's errors verbatim, and the YAML to copy or download. It never writes to
// the project: the file is the person's to save.
const PIPELINE_SUGGEST = '说得更短、更具体一些：要什么输入、几步、最后产出什么（例如「先由 agent 分析站点，再用脚本抓取，最后 agent 写一份摘要」）。';
// #流水线:#62 (shangxinha eb3071b3): the model may take ten minutes; the page gives up
// 15 s before the server's own backstop (src/serve.js: 10 min + 10 s), shows the
// server's words, and ignores a late answer.
// A test can shorten it (an aborted fetch cannot be told from a slow one otherwise).
const pipelineGiveUpMs = () => {
  const n = Number(globalThis.__forgePipelineGiveUpMs);
  return Number.isFinite(n) && n > 0 ? n : PIPELINE_GIVE_UP_MS;
};
// #62: when the box starts saying "still going" (a minute in a real session; a test may
// shorten it with __forgePipelineStillGoingS)
const pipelineStillGoingS = () => {
  const n = Number(globalThis.__forgePipelineStillGoingS);
  return Number.isFinite(n) && n > 0 ? n : 60;
};

function wirePipeline() {
  const form = el('pipeline-form');
  if (!form || form.dataset.wired) return;
  form.dataset.wired = '1';
  form.addEventListener('submit', (ev) => { ev.preventDefault(); pipelineGenerate(); });
  el('pipeline-copy')?.addEventListener('click', () => pipelineCopy());
  el('pipeline-download')?.addEventListener('click', () => pipelineDownload());
  el('pipeline-apply')?.addEventListener('click', () => pipelineSave(false));
  el('pipeline-overwrite')?.addEventListener('click', () => pipelineSave(true));
  el('pipeline-run')?.addEventListener('click', () => pipelineRun());
}

async function pipelineGenerate() {
  const st = state.pipeline;
  if (st.sending) return;
  const box = el('pipeline-question');
  const text = String(box?.value ?? '').trim();
  if (!text) return;
  st.sending = true;
  st.startedAt = Date.now();
  st.status = { kind: 'working' };
  st.errors = [];
  st.shape = [];
  st.yaml = null;
  renderPipeline();
  const tick = setInterval(() => renderPipeline(), 1000);
  const abort = new AbortController();
  const giveUp = setTimeout(() => abort.abort(), pipelineGiveUpMs());
  const gaveUp = () => abort.signal.aborted;
  let r = null;
  // the chat asked for a flow (员工一号's 2): the same box, with the chat's own prompt
  const viaChat = state.pipeline.feedChat === true;
  state.pipeline.feedChat = false;
  try {
    r = await fetch(withProject('/homer/pipeline'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: text, ...(viaChat ? { kind: 'question' } : {}), ...(state.homer.session ? { session: state.homer.session } : {}) }), signal: abort.signal });
    if (gaveUp()) return;
    const j = await r.json().catch(() => null);
    if (gaveUp()) return;
    const seconds = ((Date.now() - st.startedAt) / 1000).toFixed(1);
    if (!j) {
      st.status = { kind: 'error', code: 'E_HOMER_UNAVAILABLE', action: '没有收到回答', detail: '网络或服务不可用', suggest: true, seconds };
    } else if (j.errors?.length && !j.yaml) {
      const e = j.errors[0];
      st.status = { kind: 'error', code: e.code, action: e.fix?.action ?? '', detail: e.fix?.detail ?? '', suggest: e.code === 'E_HOMER_UNAVAILABLE', seconds };
    } else {
      st.yaml = j.yaml ?? null;
      st.errors = j.errors ?? [];
      st.shape = j.shape ?? [];
      st.status = { kind: st.errors.length ? 'invalid' : 'valid', seconds, fromChat: viaChat };
      st.saved = null;
      st.saveMsg = null;
      st.overwrite = false;
      const p = el('pipeline-path');
      const id = /^id:\s*([\w.-]+)/m.exec(st.yaml ?? '')?.[1];
      if (p) p.value = `flows/${id ?? 'generated'}.yaml`;
    }
  } catch {
    st.status = { kind: 'error', code: 'E_HOMER_UNAVAILABLE', action: '没有收到回答', detail: '网络或服务不可用', suggest: true, seconds: ((Date.now() - st.startedAt) / 1000).toFixed(1) };
  } finally {
    clearInterval(tick);
    clearTimeout(giveUp);
    st.sending = false;
    renderPipeline();
  }
}

function pipelineCopy() {
  const t = el('pipeline-yaml');
  const text = String(t?.value ?? '');
  if (!text) return;
  const done = () => { const b = el('pipeline-copy'); if (b) { b.textContent = '已复制'; setTimeout(() => (b.textContent = '复制 YAML'), 1200); } };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => fallbackCopy(t, done));
  else fallbackCopy(t, done);
}

function fallbackCopy(t, done) {
  t.hidden = false;
  t.focus();
  t.select();
  const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
  if (ok) done();
}

function pipelineDownload() {
  const text = String(el('pipeline-yaml')?.value ?? '');
  if (!text) return;
  // a suggested file name from the flow's own id; the person still chooses where it goes
  const id = /^id:\s*([\w.-]+)/m.exec(text)?.[1] ?? 'flow';
  const blob = new Blob([text.endsWith('\n') ? text : `${text}\n`], { type: 'text/yaml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${id}.yaml`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function renderPipeline() {
  const st = state.pipeline;
  const btn = el('pipeline-send');
  if (btn) {
    btn.disabled = st.sending;
    btn.textContent = st.sending ? `生成中… 已用 ${Math.max(0, Math.floor((Date.now() - (st.startedAt ?? Date.now())) / 1000))} s` : '生成';
  }
  const status = el('pipeline-status');
  if (status) {
    const s = st.status;
    const parts = [];
    if (s?.kind === 'working') {
      const used = Math.max(0, Math.floor((Date.now() - (st.startedAt ?? Date.now())) / 1000));
      parts.push('管家正在写 YAML 并校验。');
      // #62: past a minute, say that it is still going and that leaving is safe
      if (used > pipelineStillGoingS()) parts.push('还在生成，复杂的问题可能要几分钟，可以先去别处，回来不刷新页就还在等。');
    }
    else if (s?.kind === 'valid') parts.push(`生成并校验通过（${s.seconds} s）。下面是 YAML，可复制或下载；页面不会写入 flows/。`);
    else if (s?.kind === 'invalid') parts.push(`生成了 YAML，但校验没通过（${s.seconds} s）。错误原样列出，YAML 仍可复制修改。`);
    else if (s?.kind === 'error') {
      parts.push(`${s.code}：${s.action}${s.detail ? `（${s.detail}）` : ''}${s.seconds ? ` — 等了 ${s.seconds} s` : ''}`);
      if (s.suggest) parts.push(PIPELINE_SUGGEST);
    }
    status.hidden = !parts.length;
    status.textContent = parts.join(' ');
  }
  const errs = el('pipeline-errors');
  if (errs) {
    errs.replaceChildren();
    errs.hidden = !st.errors.length;
    for (const e of st.errors) {
      const li = homerEl('li', 'err', `${e.code} ${e.path ?? ''}${e.fix?.action ? ` — ${e.fix.action}` : ''}${e.fix?.field ? `（${e.fix.field}）` : ''}`);
      errs.append(li);
    }
  }
  // #75: the shape check — suggestions, next to (never among) the validator's errors
  const shape = el('pipeline-shape');
  const shapeList = el('pipeline-shape-list');
  const shapes = st.shape ?? [];
  if (shape) {
    shape.hidden = !shapes.length;
    shape.textContent = shapes.length ? '分工约定（不影响校验通过，但这条流程不符合我们的分工约定）：' : '';
  }
  if (shapeList) {
    shapeList.replaceChildren();
    shapeList.hidden = !shapes.length;
    for (const x of shapes) {
      const li = homerEl('li', 'shape', `${x.node ? `${x.node}：` : ''}${x.action}`);
      shapeList.append(li);
    }
  }
  const y = el('pipeline-yaml');
  if (y) {
    y.hidden = !st.yaml;
    if (st.yaml && y.value !== st.yaml) y.value = st.yaml;
  }
  const actions = el('pipeline-actions');
  if (actions) actions.hidden = !st.yaml;
  const save = el('pipeline-save');
  if (save) save.hidden = !st.yaml;
  const ow = el('pipeline-overwrite');
  if (ow) ow.hidden = !st.overwrite;
  const run = el('pipeline-run');
  if (run) run.hidden = !st.saved;
  const stt = el('pipeline-save-status');
  if (stt) {
    const m = st.saveMsg;
    const why = m?.kind === 'invalid' ? (m.errors ?? []).map((e) => `${e.code} ${e.path ?? ''}${e.fix?.action ? ` — ${e.fix.action}` : ''}`).join('；') : '';
    stt.hidden = !m;
    stt.textContent = m ? (m.kind === 'working' ? `正在保存 ${m.path}…` : `${m.text ?? ''}${why ? ` ${why}` : ''}`) : '';
  }
}

// AG-4 (#流水线:#60, 员工一号): the generated YAML becomes a file — the server validates it
// with the same validator `forge validate` uses and only writes under flows/; an
// existing name is refused unless the reader says so; then "保存并运行" starts it.
async function pipelineSave(overwrite) {
  const st = state.pipeline;
  const text = String(el('pipeline-yaml')?.value ?? st.yaml ?? '');
  const path = String(el('pipeline-path')?.value ?? '').trim();
  if (!text || !path) return;
  st.saveMsg = { kind: 'working', path };
  renderPipeline();
  let r = null;
  let j = null;
  try {
    r = await fetch(withProject('/save-flow'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flow: text, path, overwrite: overwrite === true }) });
    j = await r.json().catch(() => null);
  } catch {
    st.saveMsg = { kind: 'error', text: '没有连接服务：保存需要 forge serve 在跑（直接打开的文件没有这条接口）。' };
    renderPipeline();
    return;
  }
  if (r.status === 200 && j?.saved) {
    st.saved = j.saved;
    st.overwrite = false;
    const warn = j.runnable === false ? '（这台服务不启动运行：保存后再用 forge run 跑）' : '';
    st.saveMsg = { kind: 'saved', text: `已保存 ${j.saved}：校验通过。${warn}` };
    try {
      const samples = await fetch(withProject('/samples')).then((x) => (x.ok ? x.json() : null));
      if (samples) refreshSamples(samples.samples ?? []);
    } catch { /* the file is saved; the sample list is a convenience */ }
  } else if (r.status === 409) {
    st.overwrite = true;
    st.saveMsg = { kind: 'exists', text: `${path} 已经存在。点「覆盖已有文件」才会替换它。` };
  } else if (r.status === 422) {
    const errs = j?.errors ?? [];
    st.overwrite = false;
    st.saveMsg = { kind: 'invalid', text: `没有保存：校验没过（${errs.length} 条），逐条见上。改好 YAML 再存。`, errors: errs };
  } else {
    st.overwrite = false;
    st.saveMsg = { kind: 'error', text: `${j?.errors?.[0]?.code ?? `HTTP_${r.status}`}：${j?.errors?.[0]?.fix?.action ?? '保存失败'}` };
  }
  renderPipeline();
}

async function pipelineRun() {
  const st = state.pipeline;
  if (!st.saved) return;
  st.saveMsg = { kind: 'working', path: st.saved };
  renderPipeline();
  try {
    const r = await fetch(withProject('/run'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flowPath: st.saved }) });
    const j = await r.json().catch(() => null);
    if (r.ok && j?.run_id) {
      st.saveMsg = { kind: 'ran', text: `已开始运行 ${j.run_id}；可以在下方运行条里选它，或去 ${recordsUrl(j.run_id, true)} 看。`, run: j.run_id };
      refreshRuns();
    } else {
      const e = j?.errors?.[0];
      st.saveMsg = { kind: 'error', text: `没有启动：${e?.code ?? `HTTP_${r.status}`}${e?.fix?.action ? ` — ${e.fix.action}` : ''}` };
    }
  } catch {
    st.saveMsg = { kind: 'error', text: '没有连接服务：运行需要 forge serve。' };
  }
  renderPipeline();
}

function renderHomer() {
  const log = el('homer-log');
  if (!log) return;
  const run = currentRunForHomer();
  const rl = el('homer-run');
  if (rl) {
    rl.hidden = !run;
    rl.textContent = run ? `问题会带上当前打开的运行 ${run}` : '';
  }
  log.replaceChildren();
  for (const e of state.homer.entries) {
    if (e.kind === 'question') log.append(homerEl('li', 'q', e.question));
    else if (e.kind === 'answer') {
      const li = homerEl('li', 'a', e.answer);
      if (e.flow) li.append(homerEl('p', 'meta', e.flow.valid ? '这条流程已放进下面的「生成流水线」，可以校验并保存。' : `生成的流程有 ${e.flow.errors.length} 条校验错误，见下面的「生成流水线」。`));
      if (Array.isArray(e.sources) && e.sources.length) {
        const d = document.createElement('details');
        d.append(homerEl('summary', null, `来源（${e.sources.length}）`));
        for (const s of e.sources) {
          const row = s.run ? `运行 ${s.run}（见 ${recordsUrl(s.run, true)}）` : `${s.file}${s.heading ? ` · ${s.heading}` : ''}`;
          d.append(homerEl('div', 'src', row));
        }
        li.append(d);
      }
      if (e.usage?.input_tokens !== undefined || e.duration_ms !== undefined) {
        li.append(homerEl('p', 'meta', [e.duration_ms !== undefined ? `${(e.duration_ms / 1000).toFixed(1)} s` : null, e.usage?.input_tokens !== undefined ? `输入 ${e.usage.input_tokens} / 输出 ${e.usage.output_tokens ?? '?'}` : null, e.usage?.total_cost_usd !== undefined ? `$${e.usage.total_cost_usd.toFixed(4)}` : null].filter(Boolean).join(' · ')));
      }
      log.append(li);
    }
  }
  const btn = el('homer-send');
  // #62 (员工一号 review): one fixed line says the answer is still coming — appended to
  // the log each second it would fill the conversation with repeats
  const status = el('homer-status');
  if (status) {
    const used = Math.floor((Date.now() - (state.homer.startedAt ?? Date.now())) / 1000);
    status.hidden = !state.homer.sending;
    status.textContent = state.homer.sending ? (used > pipelineStillGoingS() ? `还在回答，复杂的问题可能要几分钟，可以先去别处，回来不刷新页就还在等（已用 ${used} s）。` : `管家正在翻材料、想答案（已用 ${used} s）。`) : '';
  }
  if (btn) {
    btn.disabled = state.homer.sending;
    btn.textContent = state.homer.sending ? `回答中… ${Math.max(0, Math.floor((Date.now() - (state.homer.startedAt ?? Date.now())) / 1000))} s` : '问';
  }
  if (state.homer.error) {
    const err = state.homer.error;
    log.append(homerEl('li', 'err', `${err.code ?? 'E_HOMER_UNAVAILABLE'}：${err.fix?.action ?? ''}${err.fix?.detail ? `（${err.fix.detail}）` : ''}`));
  }
}

// #56 (shangxinha 1d7a149a): picking a node is about that node — the panel shows
// the node's own options and nothing else. The flow's fields and the run's picker
// come back when nothing is selected.
function renderInspector() {
  const selPane = el('inspector');
  const hasNode = state.sel?.kind === 'node';
  // #59 (AG-2): the column is three tabs (选中 / 流程 / 管家). Picking a node is the
  // 选中 tab's business — it moves the reader there, so the #86/#91 rule (a node's
  // options, not the flow's) keeps holding without a second set of show/hide rules.
  if (hasNode && state.tab !== 'selection') state.tab = 'selection';
  if (selPane) selPane.classList.toggle('focus', hasNode);
  renderTabs();

  const ff = el('flow-fields');
  ff.replaceChildren();
  const id = document.createElement('input');
  id.type = 'text';
  id.value = state.flow.id ?? '';
  id.addEventListener('input', () => { state.flow.id = id.value; markDirty(); });
  ff.append(field('id', id));
  const ver = document.createElement('input');
  ver.type = 'number';
  ver.value = String(state.flow.version ?? 1);
  ver.addEventListener('input', () => { state.flow.version = Number(ver.value) || 1; markDirty(); });
  ff.append(field('version', ver));
  const entry = document.createElement('select');
  entry.append(new Option('（未设）', ''));
  for (const n of state.flow.nodes) entry.append(new Option(n.id, n.id));
  entry.value = state.flow.entry ?? '';
  entry.addEventListener('change', () => {
    state.flow.entry = entry.value || null;
    markDirty();
    render();
  });
  ff.append(field('entry', entry));
  const hint = elt('p', 'muted', `${state.flow.nodes.length} 个节点，${state.flow.edges.length} 条边。双击节点标题把它设为 entry。`);
  ff.append(hint);

  const box = el('selection');
  box.replaceChildren();
  if (!state.sel) {
    // #55 (shangxinha 1d7a149a): with nothing selected the panel says what to do
    // next, in the order a first visit needs it — and which step is done.
    const empty = !state.flow.nodes.length;
    box.append(renderSteps(empty));
    if (!empty) box.append(elt('p', 'muted', '点节点或连线编辑；拖块库到画布添加节点；拖节点右圆点到另一节点左圆点连线。'));
    // the page's own Run button lives where the flow settings are (the run panel):
    // put it in the selection pane too, so it is reachable with a node selected
    // (that is when the flow settings step aside, #56)
    queueMicrotask(paintSteps);
    return;
  }
  if (state.sel.kind === 'node') renderNodeInspector(box, state.flow.nodes.find((n) => n.id === state.sel.id));
  else renderEdgeInspector(box, state.sel.index);
}

// After the render has committed, the marks are recomputed from the state as it is
// then (render() is called from inside event handlers; state.sel is set around them).
function paintSteps() {
  const box = el('selection');
  const list = box?.querySelector('ol.steps');
  if (!list) return;
  const empty = !state.flow.nodes.length;
  [...list.children].forEach((li, i) => {
    const done = i === 0 ? !empty : i === 1 ? !empty && state.sel?.kind === 'node' : Boolean(state.runId);
    li.className = done ? 'done' : 'todo';
  });
}

// The three steps a first visit needs, each marked done or not from the page's own
// state: a flow is open (or not), something is selected (or not), a run is watched.
function renderSteps(empty) {
  const ul = elt('ol', 'steps');
  const item = (done, text) => {
    const li = elt('li', done ? 'done' : 'todo', text);
    return li;
  };
  ul.append(item(!empty, empty ? '第一步：在上方「样例」里选一个流程（或「打开 YAML」）' : '第一步：流程已打开'));
  ul.append(item(!empty && state.sel?.kind === 'node', empty ? '第二步：点画布上的一个节点，右侧显示它的配置' : '第二步：点画布上的一个节点，看它的配置'));
  ul.append(item(Boolean(state.runId), '第三步：点「运行」，结果显示在这里；真结果去「运行记录」页'));
  return ul;
}

function textAreaFor(obj, onChange) {
  const ta = document.createElement('textarea');
  ta.value = obj && Object.keys(obj).length ? exportSubset(obj) : '';
  ta.placeholder = 'k: v 每行一项（与 YAML 写法相同）';
  ta.addEventListener('change', () => {
    try {
      onChange(parseMapping(ta.value));
      ta.classList.remove('invalid');
    } catch (e) {
      ta.classList.add('invalid');
      say(`参数解析失败：${e.message}`, true);
    }
  });
  return ta;
}

// The DOM side of canvas-panel.js: every builder call becomes one control, and the
// model decides which control, in which order.
function panelMakers(node) {
  return {
    field: (label, opts) => {
      let input;
      if (opts.type === 'textarea') {
        input = textAreaFor({});
      } else if (opts.type === 'checkbox') {
        // #65: `checkbox` reached a text input through the `!!` test (controls were also
        // tested with the wrong event API, so the write-back never ran). A real box:
        input = document.createElement('input');
        input.type = 'checkbox';
      } else {
        input = document.createElement('input');
        input.type = opts.type;
      }
      if (opts.value !== undefined) input.value = String(opts.value);
      return field(label, input);
    },
    number: (label, value, opts) => {
      const input = document.createElement('input');
      input.type = 'number';
      input.step = opts.integer ? '1' : 'any';
      if (opts.min !== undefined) input.min = String(opts.min);
      if (value !== undefined) input.value = String(value);
      return field(label, input);
    },
    toggle: (label, value) => {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = value === true;
      return field(label, input);
    },
    select: (label, options, value) => {
      const sel = document.createElement('select');
      for (const o of options) sel.append(new Option(o, o));
      sel.value = value ?? '';
      return field(label, sel);
    },
    group: (label, children) => {
      const wrap = elt('fieldset', 'group');
      wrap.append(elt('legend', '', label));
      for (const c of children) wrap.append(c);
      return wrap;
    },
    mapText: (label, value) => field(label, textAreaFor(value && typeof value === 'object' ? value : {}, (v) => setNodeField(node, label, v))),
    readonly: (label, value) => field(label, elt('span', 'muted readonly', `${JSON.stringify(value) ?? String(value)}（未声明，只读）`)),
  };
}

// #65 (shangxinha 37b5982d): every catalog control writes back to the node — the panel
// used to build inputs nothing listened to (a "全放开" toggle could be flipped and never
// reach the file; it went into `node.runtime.full_permissions`, because the catalog draws
// runtime fields as one group and the panel never said which path each control is).
// The path comes from the catalog control itself (`c.name`), and `runtime` is a group:
// its children carry their own names, flat, under `runtime`.
function wireControl(node, control, ctl) {
  if (!ctl || !control) return ctl;
  const name = control.name;
  const path = control.runtimePath ?? (CONTROL_PARENTS.has(name) ? [name] : control.parent ? [control.parent, name] : [name]);
  if (ctl.tagName === 'FIELDSET' && Array.isArray(control.children)) {
    // the builder's group keeps one wrapper per child, in the same order
    const shown = [...ctl.querySelectorAll('label.field')];
    control.children.forEach((child, i) => {
      const input = shown[i]?.querySelector?.('input, select, textarea');
      if (input) bindWrite(node, [name, child.name], input);
    });
    return ctl;
  }
  bindWrite(node, path, ctl);
  return ctl;
}

function bindWrite(node, pathArr, wrapperOrInput) {
  const target = wrapperOrInput instanceof HTMLInputElement || wrapperOrInput instanceof HTMLSelectElement || wrapperOrInput instanceof HTMLTextAreaElement
    ? wrapperOrInput
    : wrapperOrInput?.querySelector?.('input, select, textarea');
  if (!target || target.tagName === 'TEXTAREA') return; // mapText writes through its own onChange
  // #67: keep what the field had as its placeholder, so an empty input still reads as
  // its current value (and clearing it writes `undefined`, which deletes the field)
  const had = getPath(node, pathArr);
  if (had !== undefined && had !== null && typeof had !== 'object' && !target.placeholder) target.placeholder = String(had);
  target.addEventListener('change', (ev) => {
    if (ev?.target && !ev.target.isConnected) return;
    let v;
    if (target.type === 'checkbox') v = target.checked;
    else if (target.type === 'number') v = target.value === '' ? undefined : Number(target.value);
    else v = target.value === '' ? undefined : target.value;
    setNodePath(node, pathArr, v);
  });
}

const CONTROL_PARENTS = new Set(['runtime']);

// #69 (员工一号's review of #67): the runtime group always shows its fields. An unset
// executor shows 「按 agent 规范 / 平台默认」 as the choice — not `opencode` looking already
// chosen — and only a real change writes `runtime.executor`.
export const RUNTIME_DEFAULT_LABEL = '按 agent 规范 / 平台默认';

// #70: which CLIs this machine has, asked once and kept on the page (the 「重新检测」
// button asks again). A select is built from the catalog's three names plus this
// answer: an executor that is not installed stays listed but is greyed out and says
// so — a flow that names it can still be opened and read, just not picked anew.
export const runtimeInfo = { loaded: false, error: null, executors: {}, pending: null };
export function loadRuntimeInfo({ force = false } = {}) {
  if (runtimeInfo.loaded && !force) return Promise.resolve(runtimeInfo);
  if (runtimeInfo.pending && !force) return runtimeInfo.pending;
  const p = fetch(withProject(`/runtime-info?flow=${encodeURIComponent(state.flowFile ?? '')}`))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((j) => {
      runtimeInfo.executors = j?.executors ?? {};
      runtimeInfo.loaded = true;
      runtimeInfo.error = null;
      return runtimeInfo;
    })
    .catch((e) => {
      runtimeInfo.error = String(e?.message ?? e);
      return runtimeInfo;
    })
    .finally(() => { runtimeInfo.pending = null; });
  runtimeInfo.pending = p;
  return p;
}

export function executorOptions(c) {
  const base = runtimeSelectOptions(c);
  if (c.name !== 'executor') return base;
  return base.map((o) => {
    const e = runtimeInfo.executors?.[o.value];
    if (!e || e.detected) return o;
    return { ...o, label: `${o.label}（本机未安装${e.error ? `：${e.error}` : ''}）`, undetected: true };
  });
}

function panelRuntime(n) {
  const rt = n.runtime && typeof n.runtime === 'object' ? n.runtime : {};
  const wrap = elt('fieldset', 'group');
  wrap.append(elt('legend', '', '运行设置（runtime）'));
  // #70: the detection is asked once per page (the button below asks again)
  if (!runtimeInfo.loaded && !runtimeInfo.pending) loadRuntimeInfo().then(() => { if (state.sel?.kind === 'node' && state.sel.id === n.id) render(); });
  for (const c of formModelRuntime(n)) wrap.append(buildRuntimeControl(n, c));
  // #70: what was detected, and the way to ask again
  const info = elt('p', 'muted runtime-detected');
  const names = ['opencode', 'claude-code', 'codex'];
  if (!runtimeInfo.loaded) info.textContent = runtimeInfo.error ? `检测失败：${runtimeInfo.error}` : '正在检测这台机器上有哪些执行器…';
  else info.textContent = `本机：${names.map((k) => `${k} ${runtimeInfo.executors[k]?.detected ? '✓' : '✗'}`).join(' · ')}${runtimeInfo.error ? `（上次检测失败：${runtimeInfo.error}）` : ''}`;
  const again = elt('button', '', '重新检测');
  again.addEventListener('click', () => { again.disabled = true; loadRuntimeInfo({ force: true }).then(() => { again.disabled = false; render(); }); });
  const line = elt('div', 'row');
  line.append(info, again);
  wrap.append(line);
  const clear = elt('button', '', '清空运行设置');
  clear.addEventListener('click', () => { delete n.runtime; markDirty(); render(); });
  wrap.append(clear);
  wrap.append(providerBlock(n));
  return wrap;
}

// ---- #70: a node's own provider (this machine only, write-only) ------------------
// #70 review (员工一号): opencode reads a config FILE, not an environment switch, so a
// provider stored for it is never injected. The form and the saved status say so.
export const OPENCODE_PROVIDER_NOTE = 'opencode 暂不支持在这里配 provider：可以存，但跑节点时不会注入，节点记录上会写「not used」。';
// The key never comes back: the panel shows 「已配置 · 更换 / 清除」 and an empty input.
// The file is .forge/credentials/<node id>.json (0600), written by POST /node-provider.
export function providerBlock(n) {
  const sec = elt('fieldset', 'group provider-box');
  sec.append(elt('legend', '', '这台机器上的 provider（本机专用）'));
  const body = elt('div', 'provider-body');
  sec.append(body);
  const sayProvider = (text, bad = false) => body.append(elt('p', bad ? 'provider-msg bad' : 'provider-msg', text));
  const save = (initial) => {
    // the writing form: executor + model + base URL + auth + key, all empty again after
    const form = elt('fieldset', 'group provider-form');
    const add = (label, input) => { form.append(field(label, input)); return input; };
    const exSel = add('执行器', document.createElement('select'));
    for (const k of ['claude-code', 'codex', 'opencode']) {
      const e = runtimeInfo.executors?.[k];
      exSel.append(new Option(e && !e.detected ? `${k}（本机未安装）` : k, k));
    }
    exSel.value = initial.executor ?? (n.runtime?.executor === 'codex' ? 'codex' : 'claude-code');
    // #70 review (员工一号): a provider stored for opencode runs nowhere — say so in the
    // form, at the moment the choice is made, not only after a confusing save/run.
    const opencodeNote = elt('p', 'muted provider-note', OPENCODE_PROVIDER_NOTE);
    opencodeNote.hidden = true;
    const syncNote = () => { opencodeNote.hidden = exSel.value !== 'opencode'; };
    exSel.addEventListener('change', syncNote);
    const model = add('模型', document.createElement('input'));
    model.type = 'text';
    model.placeholder = n.runtime?.model ?? '模型名（可留空，用节点/执行器的默认）';
    const url = add('base URL', document.createElement('input'));
    url.type = 'text';
    url.placeholder = 'https://…（留空则用执行器自己的默认地址）';
    const auth = add('认证方式', document.createElement('select'));
    auth.append(new Option('x-api-key', 'x-api-key'), new Option('bearer', 'bearer'));
    const key = add('key', document.createElement('input'));
    key.type = 'password';
    key.autocomplete = 'off';
    key.placeholder = '只写不读：保存后这里就清空';
    const go = elt('button', '', '保存到这台机器');
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const r = await fetch(withProject('/node-provider'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ node: n.id, flow: state.flowFile ?? '', executor: exSel.value, model: model.value.trim() || undefined, base_url: url.value.trim() || undefined, auth: auth.value, key: key.value }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j?.errors?.[0]?.fix?.action ?? `HTTP ${r.status}`);
        key.value = '';
        renderStatus(j);
      } catch (e) {
        go.disabled = false;
        sayProvider(`没有保存：${e.message}`, true);
      }
    });
    form.append(opencodeNote, go);
    syncNote();
    if (initial.configured) body.append(elt('p', 'muted', '更换：填好新的值再保存，会覆盖原来那份；清除：只删这台机器上的文件。'));
    body.append(form);
  };
  const renderStatus = (st) => {
    body.replaceChildren();
    const p = elt('p', 'provider-status');
    if (st?.configured) {
      p.append(elt('b', '', '已配置'), elt('span', '', ` 执行器 ${st.executor ?? '（旧文件未记）'}${st.base_url ? ` · ${st.base_url}` : ''}${st.auth && st.auth !== 'none' ? ` · ${st.auth}` : ''}${st.model ? ` · 模型 ${st.model}` : ''}`));
      // #70 review: a stored opencode provider is shown as configured AND as not used at run time
      if (st.executor === 'opencode') body.append(elt('p', 'provider-msg warn', OPENCODE_PROVIDER_NOTE));
      const change = elt('button', '', '更换');
      const clear = elt('button', 'danger', '清除');
      change.addEventListener('click', () => { change.disabled = clear.disabled = true; save(st); });
      clear.addEventListener('click', () => {
        clear.disabled = change.disabled = true;
        fetch(withProject(`/node-provider?node=${encodeURIComponent(n.id)}`), { method: 'DELETE' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
          .then((j) => renderStatus(j))
          .catch((e) => sayProvider(`清除失败：${e.message}`, true));
      });
      const row = elt('div', 'row');
      row.append(change, clear);
      body.append(p, row);
    } else {
      p.append(elt('b', '', '未配置'), elt('span', 'muted', ' 不配就用这台机器上这个执行器自己的登录 / 默认地址'));
      body.append(p);
      save({});
    }
  };
  fetch(withProject(`/node-provider?node=${encodeURIComponent(n.id)}`))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((st) => renderStatus(st))
    .catch((e) => { body.replaceChildren(elt('p', 'muted', `读不到 provider 状态（${e.message}）`)); });
  return sec;
}

function formModelRuntime(n) {
  return groupControls(nodeKind(n), 'runtime');
}

// A runtime select's first option is the unset state (`''`): picking it removes the key.
// For the executor that state is worded 「按 agent 规范 / 平台默认」.
export function runtimeSelectOptions(c) {
  return [{ value: '', label: c.name === 'executor' ? RUNTIME_DEFAULT_LABEL : '（未设）' }, ...(c.options ?? []).map((o) => ({ value: o, label: o }))];
}

function buildRuntimeControl(n, c) {
  const cur = n.runtime && typeof n.runtime === 'object' ? n.runtime[c.name] : undefined;
  let input;
  if (c.control === 'checkbox') { input = document.createElement('input'); input.type = 'checkbox'; input.checked = cur === true; }
  else if (c.control === 'number') { input = document.createElement('input'); input.type = 'number'; input.value = cur ?? ''; }
  else if (c.control === 'select') {
    input = document.createElement('select');
    for (const o of executorOptions(c)) {
      const opt = new Option(o.label, o.value);
      if (o.undetected) opt.disabled = true;
      input.append(opt);
    }
    input.value = cur ?? '';
  }
  else { input = document.createElement('input'); input.type = 'text'; input.value = cur ?? ''; input.placeholder = '未设'; }
  input.addEventListener('change', (ev) => {
    if (ev?.target && !ev.target.isConnected) return;
    let v;
    if (input.type === 'checkbox') v = input.checked;
    else if (input.type === 'number') v = input.value === '' ? undefined : Number(input.value);
    else v = input.value === '' ? undefined : input.value;
    const rt = { ...(n.runtime && typeof n.runtime === 'object' ? n.runtime : {}) };
    if (v === undefined) delete rt[c.name]; else rt[c.name] = v;
    if (Object.keys(rt).length) n.runtime = rt; else delete n.runtime;
    markDirty();
    render();
  });
  return field(c.name, input);
}

// #67: a judge's rule as flat rows, written to test.<name>; clearing every row removes `test`
function panelTest(n) {
  const wrap = elt('fieldset', 'group');
  wrap.append(elt('legend', '', '判断条件（test）'));
  const current = n.test && typeof n.test === 'object' ? n.test : {};
  for (const c of testControls()) {
    let input;
    const cur = c.name === 'from' || c.name === 'includes' ? current[c.name] ?? '' : current[c.name] ?? '';
    if (c.control === 'group') {
      // count / number: one row per range key, all optional
      const inner = elt('fieldset', 'group');
      inner.append(elt('legend', '', c.name === 'count' ? 'count（列表长度）' : 'number（数值）'));
      const range = current[c.name] && typeof current[c.name] === 'object' ? current[c.name] : {};
      for (const k of c.children ?? []) {
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.value = range[k.name] ?? '';
        inp.placeholder = k.name;
        inp.addEventListener('change', (ev) => {
          if (ev?.target && !ev.target.isConnected) return;
          const r = { ...(n.test?.[c.name] && typeof n.test[c.name] === 'object' ? n.test[c.name] : {}) };
          if (inp.value === '') delete r[k.name]; else r[k.name] = Number(inp.value);
          setTestPath(n, [c.name], Object.keys(r).length ? r : undefined);
          markDirty();
          render();
        });
        inner.append(field(k.name, inp));
      }
      wrap.append(inner);
      continue;
    }
    if (c.control === 'number') { input = document.createElement('input'); input.type = 'number'; input.value = cur ?? ''; }
    else { input = document.createElement('input'); input.type = 'text'; input.value = cur ?? ''; }
    input.placeholder = c.name === 'from' ? '<node>.<output> 或 stage.iteration' : c.name;
    input.addEventListener('change', (ev) => {
      if (ev?.target && !ev.target.isConnected) return;
      let v;
      if (input.type === 'number') v = input.value === '' ? undefined : Number(input.value);
      else v = input.value === '' ? undefined : input.value;
      setTestPath(n, [c.name], v);
      markDirty();
      render();
    });
    wrap.append(field(c.name, input));
  }
  return wrap;
}

function setTestPath(n, pathArr, value) {
  const test = { ...(n.test && typeof n.test === 'object' ? n.test : {}) };
  if (value === undefined) delete test[pathArr[0]];
  else test[pathArr[0]] = value;
  if (Object.keys(test).length) n.test = test; else delete n.test;
}

function setNodePath(node, pathArr, value) {
  if (pathArr.length === 1) { delete node[pathArr[0]]; if (value !== undefined) node[pathArr[0]] = value; }
  else {
    const child = node[pathArr[0]] && typeof node[pathArr[0]] === 'object' ? node[pathArr[0]] : {};
    const next = setPath(child, pathArr.slice(1), value);
    if (Object.keys(next).length) node[pathArr[0]] = next;
    else delete node[pathArr[0]];
  }
  markDirty();
  render();
}

function setNodeField(node, name, value) {
  if (value === undefined) delete node[name];
  else node[name] = value;
  markDirty();
  render();
}

// the catalog's own field tree for this node (names + children), for the write-back paths
function formModelControls(n, opts = {}) {
  return formModel(nodeKind(n), opts);
}

function renderNodeInspector(box, n) {
  if (!n) return;
  // #32 step 2: the node's fields come from the catalog (canvas-panel.js), one
  // control per `kind`; fields the catalog does not know stay visible, read-only.
  // The id input keeps the rename logic (edges and entry follow the id).
  const nid = document.createElement('input');
  nid.type = 'text';
  nid.value = n.id;
  nid.addEventListener('change', () => {
    const next = nid.value.trim();
    if (!next) return;
    if (state.flow.nodes.some((o) => o !== n && o.id === next)) {
      say(`节点 id「${next}」已存在`, true);
      nid.value = n.id;
      return;
    }
    for (const e of state.flow.edges) {
      if (e.from === n.id) e.from = next;
      if (e.to === n.id) e.to = next;
    }
    if (state.flow.entry === n.id) state.flow.entry = next;
    n.id = next;
    state.sel = { kind: 'node', id: next };
    render();
  });
  box.append(field('节点 id', nid));
  if (state.runId) {
    const mine = state.cells.filter((c) => c.stage === n.id);
    if (mine.length) {
      const ul = elt('ul', 'rounds node-rounds');
      for (const c of mine) {
        const li = elt('li', `status-${c.status}`, `${c.key} · ${c.status} · lastSeq ${c.lastSeq}`);
        li.dataset.key = c.key;
        ul.append(li);
      }
      box.append(elt('p', 'muted', `这次运行（${state.runId}）里这个节点的各轮：`), ul);
    }
  }
  const form = panelSpec(n, panelMakers(n));
  // #65: the catalog fields are wired to the node. Every catalog field keeps its place
  // (a missing one is an empty slot), so the n-th built control is still the n-th
  // field — #67 left `runtime` out of the default list and that shifted every path.
  const controls = formModelControls(n, { defaults: true });
  const built = new Map(controls.map((c, i) => [c.name, form.fields[i]]));
  for (const [name, c] of built) if (c) wireControl(n, controls.find((x) => x.name === name), c);
  // #67: a judge's `test` is flat — from / count / len / includes / equals / number,
  // each written to `test.<name>` (an empty one is not written); the opaque object
  // control the catalog would build is not shown
  if (nodeKind(n) === 'judge' && built.get('test')) built.set('test', panelTest(n));
  // (some builders return their own wrapper — textareas — so no instanceof gate)
  for (const c of controls.map((ctl) => built.get(ctl.name))) box.append(c);
  for (const c of form.extra) box.append(c);
  // #67: `runtime` is optional — its group is offered at the end and says "未设" until
  // the node has one; a set runtime is editable in place (each control writes
  // node.runtime.<name>)
  box.append(panelRuntime(n));
  const row = elt('div', 'row');
  const setEntry = elt('button', '', '设为 entry');
  setEntry.addEventListener('click', () => {
    state.flow.entry = n.id;
    render();
  });
  const del = elt('button', 'danger', '删除节点');
  del.addEventListener('click', () => {
    state.flow.nodes = state.flow.nodes.filter((o) => o !== n);
    state.flow.edges = state.flow.edges.filter((e) => e.from !== n.id && e.to !== n.id);
    if (state.flow.entry === n.id) state.flow.entry = state.flow.nodes[0]?.id ?? null;
    state.sel = null;
    render();
  });
  row.append(setEntry, del);
  box.append(row);
  // #68 (shangxinha, step 1): an agent node is more than its block — show the chain it
  // resolves through (block → agents/ → roles/), the executor/model in effect and where
  // each comes from, the prompt prefix, and the memory that reaches this step. Read-only,
  // from the files themselves; a field a file does not set is not shown.
  if (!n.type && n.uses) {
    box.append(agentInfoBlock(n));
    // #94: an agent node shows the agent it names and its role (mission / criteria /
    // may / may_not), read-only, from the same GET /roles as the 记忆 tab
    box.append(agentRoleBlock(n));
  }
}

// ---- #68: "这个 agent", read-only ------------------------------------------------
function agentInfoBlock(n) {
  const sec = elt('section', 'agent-info');
  sec.id = 'agent-info';
  const h = elt('h3', '', '这个 agent（只读）');
  sec.append(h);
  const body = elt('div', 'agent-info-body');
  body.append(elt('p', 'muted', '正在读这个节点的文件…'));
  sec.append(body);
  fetch(withProject(`/agent-info?uses=${encodeURIComponent(n.uses)}&node=${encodeURIComponent(n.id)}&runtime=${encodeURIComponent(JSON.stringify(n.runtime ?? null))}`))
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => renderAgentInfo(body, info))
    .catch(() => { body.replaceChildren(elt('p', 'muted', '读不到 agent 信息（服务不在线？）')); });
  return sec;
}

function renderAgentInfo(body, info) {
  body.replaceChildren();
  if (!info) { body.append(elt('p', 'muted', '读不到 agent 信息。')); return; }
  const row = (label, value) => {
    if (value === null || value === undefined || value === '') return;
    const p = elt('p', 'agent-row');
    p.append(elt('b', '', `${label}：`), elt('span', '', String(value)));
    body.append(p);
  };
  const list = (xs) => (Array.isArray(xs) && xs.length ? xs.join('、') : undefined);
  // the chain: block → agent spec → role
  if (info.block) {
    row('块', `${info.block.file}（${info.block.id}@${info.block.version}${info.block.title ? ` · ${info.block.title}` : ''}）`);
  } else row('块', info.blockMissing ?? null);
  if (info.agent) {
    row('agent 规范', info.agent.file);
    row('允许的工具', list(info.agent.tools?.allow));
    row('禁止的工具', list(info.agent.tools?.deny));
  } else row('agent 规范', info.agentMissing ?? null);
  if (info.role) {
    row('角色', `${info.role.file}（${info.role.id}）`);
    row('职责', info.role.mission);
    if (Array.isArray(info.role.criteria) && info.role.criteria.length) {
      const ul = elt('ul', 'agent-list');
      for (const c of info.role.criteria) ul.append(elt('li', '', c));
      body.append(elt('p', '', '判据：'), ul);
    }
    row('角色允许', list(info.role.may));
    row('角色禁止', list(info.role.may_not));
  } else if (info.roleMissing) row('角色', info.roleMissing);
  // runtime: the executor and model in effect, with where each came from
  const rtLine = (label, x, { runner = false } = {}) => {
    if (!x) return;
    if (x.default) { row(label, `按${x.source}`); return; }
    // #68 review: an executor that comes from the spec's `runner:` says so
    row(label, `${x.value}（${x.source}${runner && x.via === 'runner' ? ' · runner' : ''}${x.provider ? ` · provider ${x.provider}` : ''}）`);
    // #68 review: `fake` is the spec's placeholder, not a real choice
    if (x.value === 'fake') row(`${label}说明`, '规范里的占位值，真跑前要换成真执行器/模型');
  };
  rtLine('执行器', info.executor, { runner: true });
  rtLine('模型', info.model);
  if (info.prompt) {
    const det = elt('details', 'agent-prompt');
    det.append(elt('summary', '', `提示词：${info.prompt.file}（执行器 ${info.prompt.executor}）`));
    const pre = elt('pre', 'agent-prompt-text', info.prompt.text);
    det.append(pre);
    const open = elt('button', '', '打开文件');
    open.addEventListener('click', () => window.open(`/${info.prompt.file}`, '_blank'));
    det.append(open);
    body.append(det);
  } else if (info.promptMissing) row('提示词', info.promptMissing);
  if (Array.isArray(info.memory) && info.memory.length) {
    body.append(elt('p', '', '记忆（只读）：'));
    const ul = elt('ul', 'agent-memory');
    // #68 review: the project's own memory is not this step's product — say so
    for (const m of info.memory) ul.append(elt('li', `layer-${m.layer ?? '?'}`, `${m.id}（${m.layer ?? '?'} · ${m.scope ?? '?'}${m.fromThisStep === false ? ' · 项目记忆（非本步写入）' : ''}）：${m.body}`));
    body.append(ul);
  }
}

function renderEdgeInspector(box, idx) {
  const e = state.flow.edges[idx];
  if (!e) return;
  box.append(elt('p', '', `${e.from} → ${e.to}`));
  const fields = ['id', 'on', 'max_iterations', 'on_exhausted', ...Object.keys(e).filter((k) => !['id', 'from', 'to', 'on', 'max_iterations', 'on_exhausted', 'ui'].includes(k))];
  for (const k of fields) {
    const v = e[k];
    if (k === 'on' || (v !== null && typeof v === 'object')) {
      box.append(field(`${k}（结构）`, textAreaFor(v, (nv) => ((e[k] = Object.keys(nv).length ? nv : null), render()))));
    } else {
      const inp = document.createElement('input');
      inp.type = k === 'max_iterations' ? 'number' : 'text';
      inp.value = v === null || v === undefined ? '' : String(v);
      inp.placeholder = k === 'max_iterations' || k === 'on_exhausted' ? 'P0.5 字段（照实导出，校验器会报 E_P0_UNSUPPORTED）' : '';
      inp.addEventListener('change', () => {
        if (inp.value === '') e[k] = null;
        else if (k === 'max_iterations') e[k] = Number(inp.value);
        else e[k] = inp.value;
        render();
      });
      box.append(field(k, inp));
    }
  }
  const row = elt('div', 'row');
  const rev = elt('button', '', '反向');
  rev.addEventListener('click', () => {
    [e.from, e.to] = [e.to, e.from];
    render();
  });
  const del = elt('button', 'danger', '删除连线');
  del.addEventListener('click', () => {
    state.flow.edges.splice(idx, 1);
    markDirty();
    state.sel = null;
    render();
  });
  row.append(rev, del);
  box.append(row);
}

// `k: v` per line, parsed with the same reader the flow uses for `with:`.
function parseMapping(text) {
  const src = String(text);
  if (!src.trim()) return {};
  const wrapped = src
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => (/^\s/.test(l) ? l : `  ${l.trim()}`))
    .join('\n');
  const parsed = parseMappingViaFlow(wrapped);
  if (parsed === null) throw new Error('不是 「k: v」 形式');
  return parsed;
}

function parseMappingViaFlow(body) {
  const doc = `nodes:\n  - id: x\n    with:\n${body.split('\n').map((l) => '  ' + l).join('\n')}\n`;
  try {
    const model = parseFlow(doc);
    return model.nodes[0]?.with ?? {};
  } catch {
    return null;
  }
}

function exportSubset(obj) {
  // Reuse the flow exporter on a tiny flow so `with:` text matches YAML.
  const tiny = { id: 'x', version: 1, entry: null, nodes: [{ id: 'x', uses: '', with: obj, extra: {}, ui: null }], edges: [], extra: {} };
  const lines = exportFlow(tiny).split('\n');
  const start = lines.findIndex((l) => l === '    with:');
  if (start < 0) return '';
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith('      ')) break;
    out.push(l.slice(6));
  }
  return out.join('\n');
}

// ---------- canvas events ----------
canvas.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

canvas.addEventListener('drop', (e) => {
  e.preventDefault();
  const ref = e.dataTransfer.getData('text/plain');
  const rect = canvas.getBoundingClientRect();
  const g = toGraph(state.pan, state.zoom, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  const x = g.x - NODE_W / 2;
  const y = g.y - NODE_H / 2;
  // #74: the archive entry drags in a `type: archive` node, not a block
  if (ref === ARCHIVE_REF) {
    const a = addArchiveNode(x, y);
    state.sel = { kind: 'node', id: a.id };
    render();
    return;
  }
  const blk = state.blocks.find((b) => b.ref === ref);
  if (!blk) return;
  const n = addNode(blk, x, y);
  state.sel = { kind: 'node', id: n.id };
  render();
});

function addNode(blk, x, y) {
  const base = blk.id.replace(/[^a-z0-9]/g, '');
  let id = state.flow.nodes.some((n) => n.id === base) ? `${base}-${state.nextId}` : base;
  while (state.flow.nodes.some((n) => n.id === id)) id = `${base}-${state.nextId++}`;
  const node = { id, uses: blk.ref, with: defaultInputs(blk), extra: {}, ui: { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) } };
  state.flow.nodes.push(node);
  if (!state.flow.entry) state.flow.entry = id;
  markDirty();
  return node;
}

function defaultInputs(blk) {
  // Inputs are bound from `{{input.<name>}}` when the block has a required
  // input named `request` (matches flows/main.yaml); nothing else is invented.
  return blk.inputs?.request ? { request: '{{input.request}}' } : {};
}

// #96: dragging the empty canvas pans the view (never a node: a node's own pointerdown
// handles the drag and stops here). A click without movement only clears the selection.
// The wheel zooms around the pointer. Neither touches any node's ui.x / ui.y.
canvas.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.node') || e.target.closest('#minimap')) return;
  if (e.button !== undefined && e.button !== 0) return;
  if (!state.sel || state.sel.kind === 'node' || state.sel.kind === 'edge') {
    state.sel = null;
    render();
  }
  const startX = e.clientX;
  const startY = e.clientY;
  const startPan = { ...state.pan };
  let moved = false;
  const move = (ev) => {
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    moved = true;
    canvas.classList.add('panning');
    state.pan = panBy(startPan, dx, dy);
    render();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    canvas.classList.remove('panning');
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
});

canvas.addEventListener('wheel', (e) => {
  if (e.target.closest('#minimap')) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const factor = Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * 0.0015);
  setZoom(state.zoom * factor, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  render();
}, { passive: false });

nodesLayer.addEventListener('pointerdown', (e) => {
  const out = e.target.closest('.port.out');
  if (!out) return;
  e.preventDefault();
  e.stopPropagation();
  const from = out.dataset.out;
  const rect = canvas.getBoundingClientRect();
  state.linking = { from, ...toGraph(state.pan, state.zoom, { x: e.clientX - rect.left, y: e.clientY - rect.top }) };
  canvas.classList.add('linking');
  renderEdges();
});

nodesLayer.addEventListener('pointerup', (e) => {
  const inp = e.target.closest('.port.in');
  if (!state.linking || !inp) return;
  const from = state.linking.from;
  const to = inp.dataset.in;
  state.linking = null;
  canvas.classList.remove('linking');
  if (from !== to) {
    if (!state.flow.edges.some((x) => x.from === from && x.to === to)) { state.flow.edges.push({ id: null, from, to }); markDirty(); }
    state.sel = { kind: 'edge', index: state.flow.edges.length - 1 };
  }
  render();
});

window.addEventListener('pointermove', (e) => {
  if (!state.linking) return;
  const rect = canvas.getBoundingClientRect();
  const g = toGraph(state.pan, state.zoom, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  state.linking.x = g.x;
  state.linking.y = g.y;
  renderEdges();
});

window.addEventListener('pointerup', () => {
  if (state.linking) {
    state.linking = null;
    canvas.classList.remove('linking');
    renderEdges();
  }
});

canvas.addEventListener('keydown', (e) => {
  if (e.key !== 'Delete' && e.key !== 'Backspace') return;
  if (!state.sel) return;
  if (e.target !== canvas) return;
  e.preventDefault();
  if (state.sel.kind === 'edge') {
    state.flow.edges.splice(state.sel.index, 1);
    markDirty();
  } else {
    const id = state.sel.id;
    state.flow.nodes = state.flow.nodes.filter((n) => n.id !== id);
    state.flow.edges = state.flow.edges.filter((x) => x.from !== id && x.to !== id);
    if (state.flow.entry === id) state.flow.entry = state.flow.nodes[0]?.id ?? null;
  }
  state.sel = null;
  render();
});

// ---------- toolbar ----------
el('btn-zoom-in').addEventListener('click', () => {
  setZoom(Math.max(MIN_ZOOM_BUTTON, state.zoom) + 0.1);
  render();
});
el('btn-zoom-out').addEventListener('click', () => {
  setZoom(Math.max(MIN_ZOOM_BUTTON, state.zoom - 0.1));
  render();
});
// #96: 适应全图 — fit every node in the canvas (may zoom out to ZOOM_MIN)
el('btn-fit').addEventListener('click', () => {
  fitAll();
  render();
});
// #96: 重新排布 — re-run the automatic placement once (the user's dragged positions
// are replaced in memory only; nothing is written to the file). The placement is
// the view's, not the flow's meaning, so `markDirty` (which compares the flow's
// semantics) would say "saved"; `state.dirty` is set directly so 「有未保存的修改」
// shows and 保存 is needed, and opening another flow clears it.
el('btn-relayout').addEventListener('click', () => {
  autoLayout();
  state.dirty = true;
  renderSave();
  render();
});
// #96: clicking the minimap moves the view so that point is centred
el('minimap').addEventListener('click', (e) => {
  const box = el('minimap');
  const r = box.getBoundingClientRect();
  const view = canvasSize();
  const click = { x: e.clientX - r.left, y: e.clientY - r.top };
  state.pan = minimapPan(graphPos(), state.zoom, view, { w: box.clientWidth, h: box.clientHeight }, click);
  render();
});

el('btn-open').addEventListener('click', () => el('open-file').click());
// Where this flow is saved inside the project: POST /run only accepts a flowPath,
// so the page asks once (default flows/main.yaml) instead of inventing a path.
el('save-path').addEventListener('change', () => {
  const p = el('save-path').value.trim();
  state.flowFile = isFlowPath(p) ? p : null;
});
// #42: the flow files a run may name — the project's own and the examples' — the
// same set the samples offer and POST /run accepts (`src/serve.js` isFlowPath).
function isFlowPath(p) {
  if (String(p).split('/').some((seg) => seg === '..' || seg === '.')) return false;
  return /^flows\/[^/]+\.ya?ml$/.test(p) || /^examples\/[^/]+\/flows\/[^/]+\.ya?ml$/.test(p);
}
function syncSavePath() {
  el('save-path').value = state.flowFile ?? `flows/${state.flow.id || 'flow'}.yaml`;
}
// Every render keeps the save-path field in step with the opened flow.
{
  const baseRender = render;
  render = () => {
    syncSavePath();
    baseRender();
  };
}
el('open-file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  openText(await f.text(), f.name);
  e.target.value = '';
});

// #65: exportFlow is the canvas's own view — it can differ from the file (comments are
// dropped, unknown fields are normalized). Opening a sample is not an edit, so the page
// compares the flow's meaning with what it opened to decide "未保存".
function flowSignature(flow) {
  try { return JSON.stringify(semantics(flow)); } catch { return String(exportFlow(flow)); }
}

function openText(text, name) {
  try {
    const flow = parseFlow(text);
    if (!flow.nodes.length) throw new Error('文件里没有 nodes');
    state.flow = flow;
    // #96: a newly opened flow starts at 1.0 with no pan — a small graph is not forced
    // smaller; 适应全图 is the button for the rest
    resetView();
    state.flowFile = name && isFlowPath(String(name)) ? String(name) : null;
    state.runValues = {};
    state.sel = null;
    state.nextId = 1;
    state.openedSignature = flowSignature(state.flow);
    state.dirty = false;
    state.saveStatus = null;
    render();
    // #89: what to do next, in words a first visit can follow
    say(`已打开 ${state.flowFile ? state.flowFile : name}：${flow.nodes.length} 个节点、${flow.edges.length} 条边。下一步：点画布上的一个节点看它的配置，点右侧的「运行」跑一次（演示执行器），真结果去运行记录看。`);
  } catch (err) {
    say(`打开失败：${err.message}`, true);
  }
}

el('btn-save').addEventListener('click', () => { saveCanvasFlow(false); });
el('btn-export').addEventListener('click', () => {
  const text = exportFlow(state.flow);
  const blob = new Blob([text], { type: 'text/yaml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.flow.id || 'flow'}.yaml`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  say(`已导出 ${a.download}\n\n${text}`);
});

el('btn-validate').addEventListener('click', async () => {
  const text = exportFlow(state.flow);
  const path = `${state.flow.id || 'ui-export'}.yaml`;
  if (!(await serverAvailable())) {
    say(`校验需要后端：本页是直接打开的文件，没有 /validate。\n\n两种办法：\n1) 在仓库根目录跑 node bin/forge.js serve，然后打开 http://127.0.0.1:8787/ui ；\n2) 把导出的 YAML 存成 ${path}，跑 node bin/forge.js validate ${path}\n\n当前导出内容：\n${text}`);
    return;
  }
  const r = await fetch(withProject('/validate'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flow: text, path }) });
  const body = await r.json().catch(() => ({ errors: [{ code: `HTTP_${r.status}` }] }));
  if (!r.ok) {
    say(`校验请求失败（HTTP ${r.status}）：\n${JSON.stringify(body.errors ?? body, null, 2)}`, true);
    return;
  }
  const errs = body.errors ?? [];
  if (!errs.length) {
    say(`校验通过：{"errors":[]}\n\n${text}`);
    return;
  }
  say(`校验未通过（${errs.length} 条）：\n${JSON.stringify({ errors: errs }, null, 2)}`, true);
  highlightErrors(errs);
});

function highlightErrors(errs) {
  // Error paths are CLI-shaped (`flows/<file>#<nodeId>…`): locate the canvas
  // node by the path segment or by ids[], without renaming anything.
  const ids = new Set();
  for (const e of errs) {
    const m = /#([^.]+)/.exec(e.path ?? '');
    if (m) ids.add(m[1]);
    for (const id of e.ids ?? []) if (typeof id === 'string') ids.add(id);
    if (e.fix?.nodeId) ids.add(e.fix.nodeId);
  }
  if (!ids.size) return;
  for (const node of nodesLayer.children) if (ids.has(node.dataset.id)) node.style.outline = '2px solid #b91c1c';
}

// The sample list, filled the same way at boot and after a generated flow is saved.
function refreshSamples(list) {
  const sel = el('sample');
  if (!sel) return;
  const picked = sel.value;
  sel.replaceChildren(new Option('选择样例…', ''));
  for (const s of list) {
    const o = new Option(s.name, s.file);
    o.dataset.yaml = s.yaml;
    // the sample's own file, so "已打开 …" says which one (it read `dataset.file`,
    // which no option carried, and said "已打开 undefined")
    o.dataset.file = s.file;
    sel.append(o);
  }
  if (picked && [...sel.options].some((o) => o.value === picked)) sel.value = picked;
}

// #92: the sample picker's state in words — never an empty box without a reason. A
// failed read offers 重试; a successful, empty answer says the project has none.
function renderSampleNote(why, count) {
  const note = el('sample-note');
  const retry = el('sample-retry');
  const sel = el('sample');
  if (!note) return;
  if (why) {
    note.hidden = false;
    note.textContent = `样例列表读取失败：${why}（也可以「打开 YAML」）`;
    if (sel) sel.disabled = true;
    if (retry) retry.hidden = false;
  } else if (!count) {
    note.hidden = false;
    note.textContent = '这个项目没有样例（flows/ 与 examples/*/flows/ 里没有 .yaml）';
    if (sel) sel.disabled = false;
    if (retry) retry.hidden = true;
  } else {
    note.hidden = true;
    note.textContent = '';
    if (sel) sel.disabled = false;
    if (retry) retry.hidden = true;
  }
}

function refreshRuns() {
  loadRuns().catch(() => {});
}

// ---------- boot ----------
(async function boot() {
  const srv = await serverAvailable();
  banner(srv ? '' : '直接打开的本地页面：画布可用，导出用「导出 YAML」，校验请用 forge serve 或 CLI。');
  // #82: with more than one project the header says which one this canvas edits
  if (srv) await renderProjectPick();
  await loadBlocks();
  // #92 (shangxinha: 「一个流水线 yaml 都看不到了」): the server's answer is JSON — the
  // page used to escape every backtick in the text before parsing it, which broke any
  // sample whose comments carry a backtick (the examples do) and left the list EMPTY,
  // silently. Parse it as it comes; a failure or an empty answer is SAID (with 重试).
  const sel = el('sample');
  const loadSamples = async () => {
    let samples = null;
    let why = null;
    try {
      const r = await fetch(srv ? withProject('/samples') : './samples.json');
      if (!r.ok) {
        const j = await r.json().catch(() => null);
        why = `HTTP ${r.status}${j?.errors?.[0]?.code ? ` ${j.errors[0].code}` : ''}`;
      } else samples = await r.json();
    } catch (e) {
      samples = null;
      why = e?.message ?? String(e);
    }
    refreshSamples(samples?.samples ?? []);
    renderSampleNote(why, (samples?.samples ?? []).length);
    return samples;
  };
  sel.append(new Option('选择样例…', ''));
  await loadSamples();
  sel.addEventListener('change', () => {
    const opt = sel.options[sel.selectedIndex];
    if (opt?.dataset.yaml) openText(opt.dataset.yaml, opt.dataset.file ?? opt.value);
  });
  const retry = el('sample-retry');
  if (retry) retry.addEventListener('click', () => { retry.hidden = true; loadSamples(); });
  // #67: the canvas's own state is reachable from the first paint, not only after the
  // run list has loaded — a headless check that opens a sample early used to find
  // `window.__canvas` undefined
  window.__canvas = { state, ready: true, openText, select: (s) => { state.sel = s; render(); }, exportText: () => exportFlow(state.flow) };
  render();
  if (srv) {
    await loadRuns();
    const pick = new URL(location.href).searchParams.get('run');
    const wanted = pickRun(state.runs, pick);
    const selRun = el('run-select');
    if (selRun) {
      selRun.addEventListener('change', () => selectRun(selRun.value || null));
      // A run in the URL survives a reload; a pick does not need to.
      location.hash = '';
    }
    await selectRun(wanted);
    startLive();
  }
  // Read-only hooks for the headless self-check (no server-side equivalent):
  // open a flow, add blocks, connect, export.
  window.__canvas = {
    ...(window.__canvas ?? {}),
    state,
    ready: true,
    openText,
    exportText: () => exportFlow(state.flow),
    // #42: the path a run will name for the opened flow (null when it is not one)
    flowFilePath: () => state.flowFile,
    addBlocks: (refs) =>
      refs.map((ref) => addNode(state.blocks.find((b) => b.ref === ref), 40 + state.flow.nodes.length * 210, 60)).map((n) => n.id),
    link: (from, to) => {
      state.flow.edges.push({ id: null, from, to });
      render();
    },
    select: (sel) => {
      state.sel = sel;
      render();
    },
    setText: (value) => {
      output.textContent = String(value);
    },
    // #流水线:#17: the same read-only surface the page uses, for the headless check.
    selectRun,
    runCellFor,
    runEndText,
    loadRuns,
    liveTick,
    // #96: viewport hooks for the browser test (same functions the buttons call)
    fitAll: () => { fitAll(); render(); },
    relayout: () => { autoLayout(); state.dirty = true; renderSave(); render(); },
    allNodesVisible,
  };
})();

// ---------- #89: the run bar (the canvas footer) -------------------------------
// shangxinha: 「打开流水线，右侧没有填写 animal 的地方」 — the run inputs lived in one
// tab and vanished under the other. The bar sits under the canvas and is always
// visible, whatever tab is open: every parameter is an input (its type from the
// declaration, its default prefilled, 「必填」 marked) and 「运行」 is one button.
// A run's values are the run's own (`state.runValues`), never the flow's defaults;
// opening another flow or switching project clears them.
//
// The parameters come from the flow's `start` node (#43: `start.params`). A flow from
// before that keeps them on its top-level `params` — read as the fallback, nothing else.
export function declaredParams(flow) {
  // a start node is `type: start` (the server's own rule, src/flow-start.js) — not
  // whatever node the entry names, which may be any node
  const start = (flow?.nodes ?? []).find((n) => n?.type === 'start');
  const fromStart = start?.extra?.params;
  if (fromStart && typeof fromStart === 'object' && !Array.isArray(fromStart)) return fromStart;
  const legacy = flow?.extra?.params ?? flow?.params;
  return legacy && typeof legacy === 'object' && !Array.isArray(legacy) ? legacy : {};
}

// One run value as the type says: a number param stays a number, a boolean stays a
// boolean, anything else is the text as typed.
export function runValue(spec, text) {
  if (text === '' || text === undefined) return undefined;
  if (spec?.type === 'number') { const n = Number(text); return Number.isFinite(n) ? n : text; }
  if (spec?.type === 'boolean') return text === 'true';
  return String(text);
}

// #90: the run bar's executor choice — 演示 unless the reader picked 真执行器 (and the
// page remembers it only for this visit; a reload starts at 演示).
export function runExecutorChoice(choice) {
  return choice === 'real' ? 'real' : 'demo';
}

function renderRunBar() {
  const box = el('run-params');
  if (!box) return;
  box.replaceChildren();
  state.runValues = state.runValues ?? {};
  const declared = declaredParams(state.flow);
  const names = Object.keys(declared);
  const reset = el('run-reset');
  if (reset) reset.hidden = !names.length;
  if (!names.length) {
    box.append(elt('span', 'muted', '这个流程没有参数。'));
  }
  for (const [name, spec] of Object.entries(declared)) {
    const input = document.createElement('input');
    input.type = spec?.type === 'number' ? 'number' : 'text';
    input.name = `param-${name}`;
    input.dataset.param = name;
    input.placeholder = spec?.default !== undefined ? String(spec.default) : name;
    const v = state.runValues[name];
    if (v !== undefined && v !== null) input.value = String(v);
    else if (spec?.default !== undefined) input.value = String(spec.default);
    input.addEventListener('input', () => {
      const val = runValue(spec, input.value);
      if (val === undefined) delete state.runValues[name];
      else state.runValues[name] = val;
    });
    box.append(field(`${name}${spec?.required ? '（必填）' : ''}`, input));
  }
  const pick = el('run-executor');
  if (pick) {
    pick.value = state.runExecutor === 'real' ? 'real' : 'demo';
    if (!pick.dataset.wired) {
      pick.dataset.wired = '1';
      pick.addEventListener('change', () => { state.runExecutor = pick.value === 'real' ? 'real' : 'demo'; renderRunBar(); });
    }
    const note = el('run-real-note');
    if (note) note.hidden = pick.value !== 'real';
  }
  const run = el('btn-run-bar');
  if (run && !run.dataset.wired) {
    run.dataset.wired = '1';
    run.addEventListener('click', () => runFlow());
  }
  if (reset && !reset.dataset.wired) {
    reset.dataset.wired = '1';
    reset.addEventListener('click', () => { state.runValues = {}; renderRunBar(); });
  }
}

async function runFlow() {
  try {
    const flowPath = state.flowFile ?? 'flows/main.yaml';
    // #28: a param value is a tool-safe name, no {{…}} / cred:// (the server refuses
    // it before anything runs) — say so here, beside the input, not as a run refusal
    for (const [k, v] of Object.entries(state.runValues ?? {})) {
      if (typeof v === 'string' && (v.includes('{{') || v.includes('}}') || v.includes('cred://'))) {
        say(`参数 ${k} 是普通文本：不能带 {{…}} 或 cred://`, true);
        return;
      }
    }
    if (state.dirty) {
      const go = window.confirm('画布上有未保存的修改：这次运行用的是上一版文件。先保存再运行吗？\n（确定 = 先保存，取消 = 直接跑上一版）');
      if (go) {
        await saveCanvasFlow(false);
        if (state.dirty) return; // the save was refused (validation) or asked to overwrite
      }
    }
    // #90: 演示 (the fake executor) unless the reader picked 真执行器; a real run is
    // said out loud once, by the browser, before it starts — and the server refuses
    // it unless that deployment has real runs on (`REAL_RUN=1`).
    const executor = runExecutorChoice(state.runExecutor);
    if (executor === 'real' && !window.confirm('这次会用真模型：每个节点按它自己配置的执行器跑（可能产生费用、用到本机凭据）。继续吗？')) return;
    const body = { flowPath, params: { ...(state.runValues ?? {}) }, ...(executor === 'real' ? { executor: 'real' } : {}) };
    const r = await fetch(withProject('/run'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      say(`运行被拒：${(j.errors ?? []).map((e) => `${e.code} ${e.fix?.action ?? ''}`).join('；') || r.status}`, true);
      return;
    }
    // #89: next steps are links, not a run id the reader has to retype
    say('');
    if (j.queued === true) {
      // #97 (shangxinha): the flow is at its limit — the run waits its turn in the
      // line instead of being refused; the records page shows it (排队中) and can
      // stop the wait.
      output.append(
        document.createTextNode(`已排队 ${j.run_id}（第 ${j.queue_position ?? '?'} 位）：这条流程同时在跑的上限是满的，前面的跑完就自动开始。`),
        link(recordsUrl(j.run_id, true), '在「运行记录」里看排队'),
      );
      return;
    }
    output.append(
      document.createTextNode(`已开跑 ${j.run_id}（${executor === 'real' ? '真执行器：用各节点配置的模型' : '演示：不调真模型'}）。`),
      link(recordsUrl(j.run_id, true), '在「运行记录」里看结果与过程'),
      document.createTextNode(executor === 'real' ? '真执行器按各节点的配置跑；节点没在流程里勾「全放开」就按默认权限跑，写不了文件的那步会报错。' : '（页面上的演示执行器不调真模型，agent 节点只写占位产物；真结果要切到「真执行器」或用命令行跑。）'),
    );
    state.runPicked = j.run_id;
    await loadRuns();
    selectRun(j.run_id);
  } catch (e) {
    say(`运行失败：${e.message}`, true);
  }
}
