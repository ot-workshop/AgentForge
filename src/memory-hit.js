// Memory hit for an agent node (#流水线:#41): before an executor is started, may this
// node's answer be read back from L2 memory instead of being produced again?
//
// The decision is about a SITE, never about two goals reading the same: the notes
// that carry a plan (an object with `allowed_host`) are matched on `allowed_host`,
// and the run's parameters name the URLs to look at (`feed_url`, `list_url`, or any
// parameter whose value is an http(s) URL — today's `params`, tomorrow's trigger
// payload). Memory bodies are masked at write time (#35); nothing here reads or
// writes a credential.
//
// Pure: no file system, no clock. The caller hands it the notes the stage may read.
export const PLAN_OUTPUT = 'plan';
// The largest note body memory.js keeps; a plan's JSON must fit to be stored as text.
export const MAX_NOTE_TEXT = 4000;
export const SOURCE_URL_PARAMS = ['feed_url', 'list_url'];

// Exact rules for a plan value: an object, a non-empty host name with no scheme,
// port or path, and for each kind the URL/selector it needs. An `ok:` prefix says the
// authoring agent considered the plan complete; it never stands in for a URL that has
// the wrong host.
const isStr = (v) => typeof v === 'string' && v.trim() !== '';
export function httpUrl(v) {
  if (!isStr(v)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}
export function hostOf(v) {
  try { return new URL(String(v)).hostname.toLowerCase(); } catch { return null; }
}
export function planProblems(plan) {
  const out = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return ['the plan is a JSON object'];
  const kind = String(plan.kind ?? '').replace(/^ok:/, '');
  if (!['feed', 'list_page'].includes(kind)) out.push('kind is feed or list_page');
  if (!isStr(plan.allowed_host) || /[\s/:]/.test(plan.allowed_host)) out.push('allowed_host is one exact host name');
  if (kind === 'feed') {
    if (!httpUrl(plan.feed_url)) out.push('kind=feed needs an absolute http(s) feed_url');
    else if (isStr(plan.allowed_host) && hostOf(plan.feed_url) !== String(plan.allowed_host).toLowerCase()) out.push(`feed_url's host ${JSON.stringify(hostOf(plan.feed_url))} is not allowed_host`);
  } else if (kind === 'list_page') {
    if (!httpUrl(plan.list_url)) out.push('kind=list_page needs an absolute http(s) list_url');
    else if (isStr(plan.allowed_host) && hostOf(plan.list_url) !== String(plan.allowed_host).toLowerCase()) out.push(`list_url's host ${JSON.stringify(hostOf(plan.list_url))} is not allowed_host`);
    if (!isStr(plan.item_selector)) out.push('kind=list_page needs an item_selector');
  }
  return out;
}

// The hosts this run is about, from its parameters (the source URL wins over
// anything else that mentions a URL): [] when no parameter names a site yet.
export function targetHosts(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  for (const k of SOURCE_URL_PARAMS) {
    const h = httpUrl(p[k]) ? hostOf(p[k]) : null;
    if (h) return [h];
  }
  const out = [];
  for (const k of Object.keys(p).sort()) {
    if (!httpUrl(p[k])) continue;
    const h = hostOf(p[k]);
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

// The plan a note remembers, or null. The note's text is its own; when that text is
// a plan snapshot (`{plan: {...}}`) the plan inside it is the same object, and it is
// the one used: text and snapshot are never two answers side by side.
export function planOfNote(note) {
  const body = typeof note?.body === 'string' ? note.body.trim() : '';
  if (!body.startsWith('{')) return null;
  let v;
  try { v = JSON.parse(body); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const inner = v.plan && typeof v.plan === 'object' && !Array.isArray(v.plan) ? v.plan : null;
  // a snapshot's inner plan must be one of the kinds a hit can use; otherwise the
  // note's own object is what it says it is
  if (inner && !planProblems(inner).length && isStr(inner.allowed_host)) return inner;
  return isStr(v.allowed_host) ? v : null;
}

// The plan a note's own snapshot remembers (`{plan: {...}, params: {...}}` in its
// body): the full plan, even when the note's text is only a short summary.
export function snapshotPlan(note) {
  const body = typeof note?.body === 'string' ? note.body.trim() : '';
  if (!body.startsWith('{')) return null;
  try {
    const v = JSON.parse(body);
    return v && typeof v === 'object' && v.plan && typeof v.plan === 'object' ? v.plan : null;
  } catch {
    return null;
  }
}
// The snapshot a read-back should store, when the note has one: then the note that
// replaces it carries the full plan and the remembered plan stays reusable.
function snapshotOf(note) {
  const body = typeof note?.body === 'string' ? note.body.trim() : '';
  if (!body.startsWith('{')) return null;
  try {
    const v = JSON.parse(body);
    return v && typeof v === 'object' && v.plan && typeof v.plan === 'object' ? v : null;
  } catch {
    return null;
  }
}
// The hit: {id, plan, from_run, from_stage, generation, at} or null. L2 only; a whole
// plan only; the newest note (by `generation`, then `updated`) wins among matches.
export function memoryHit({ notes = [], params = {} } = {}) {
  const hosts = targetHosts(params);
  if (!hosts.length) return null;
  const matches = [];
  for (const n of notes) {
    if (n?.meta?.layer !== 'L2' || n?.meta?.superseded_by) continue;
    const plan = planOfNote(n);
    // the note's own plan may be an older, plain shape: the whole note is kept so the
    // snapshot written back can use it (it never was a plan of a kind we can fetch).
    if (!plan || !hosts.includes(String(plan.allowed_host).toLowerCase())) continue;
    for (const candidate of [plan, snapshotPlan(n)]) {
      if (!candidate || planProblems(candidate).length) continue;
      const generation = Number.isFinite(Number(n.meta.generation)) ? Number(n.meta.generation) : 0;
      matches.push({ note: n, plan: candidate, generation });
      break;
    }
  }
  if (!matches.length) return null;
  matches.sort((a, b) => (b.generation - a.generation)
    || String(b.note.meta.updated ?? '').localeCompare(String(a.note.meta.updated ?? ''))
    || String(a.note.id).localeCompare(String(b.note.id)));
  const { note, plan } = matches[0];
  return {
    id: note.id,
    plan,
    snapshot: snapshotOf(note),
    from_run: note.meta.run ?? null,
    from_stage: note.meta.stage ?? null,
    generation: matches[0].generation,
    at: note.meta.at ?? null,
    title: typeof note.meta.title === 'string' && note.meta.title ? note.meta.title : null,
    target_host: hosts[0],
  };
}

// A plan as a note's text: JSON, capped at the note size so a hit is always a legal
// memory write (a bigger plan then lives in the note only as its summary, and the
// hit still carries it in `memory_hit`).
export function planText(plan) {
  const json = JSON.stringify(plan);
  return json.length <= MAX_NOTE_TEXT ? json : `${json.slice(0, MAX_NOTE_TEXT - 1)}…`;
}
// The Submit a hit stands for: the remembered plan as this step's output, the
// evidence a reviewer can click through, and `runtime.name = memory` (never an
// executor's name — no model ran). Schema: see `checkRuntimeSubmit`.
export function hitSubmit(hit, { goal = '', outDir = '' } = {}) {
  const src = hit.from_run && hit.from_stage ? `runs/${hit.from_run}/events.jsonl#${hit.from_stage}` : 'the remembered plan';
  const planJson = planText(hit.plan);
  const remembered = hit.snapshot ? { ...hit.snapshot, plan: hit.plan } : { plan: hit.plan, params: { goal: String(goal ?? ''), out_dir: String(outDir ?? '') } };
  const lines = [
    '# 采集方案（来自项目记忆，未调用模型）',
    '',
    '## 目标',
    String(goal || hit.target_host),
    '',
    '## 方案',
    planJson,
    '',
    '## 来源',
    `记忆 ${hit.id}：run ${hit.from_run ?? '-'} · stage ${hit.from_stage ?? '-'} · 站点 ${hit.plan.allowed_host}`,
    '',
  ];
  return {
    status: 'ok',
    artifacts: [{ path: 'plan.md' }],
    summary: `plan read from memory (${hit.id}, from run ${hit.from_run ?? '-'} stage ${hit.from_stage ?? '-'}); no executor was started`,
    evidence: [{ check: 'memory-hit', cmd: `memory:${hit.id}`, exit: 0, log: `from_run=${hit.from_run ?? '-'} stage=${hit.from_stage ?? '-'}` }],
    outputs: { [PLAN_OUTPUT]: hit.plan },
    runtime: { name: 'memory', id: hit.id },
    memory_hit: { id: hit.id, from_run: hit.from_run, from_stage: hit.from_stage, allowed_host: hit.plan.allowed_host },
    memory_writes: [{
      layer: 'L2',
      // One fixed, readable subject per site (员工一号 aeb767a5): the note that
      // replaces a hit is the same chain, and the id never drifts with a port or a
      // reason text.
      title: `collect plan ${hit.plan.allowed_host}`,
      content: planJson,
      reason: `plan for ${hit.plan.allowed_host}, read back from memory ${hit.id} (run ${hit.from_run ?? '-'}, stage ${hit.from_stage ?? '-'})`,
      supersedes_note: hit.id,
      provenance: { kind: 'memory', from_run: hit.from_run, from_stage: hit.from_stage, generation: hit.generation },
      plan_snapshot: remembered,
    }],
  };
}
