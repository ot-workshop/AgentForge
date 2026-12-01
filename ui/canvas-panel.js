// Node panels for the inspector (#流水线:#32 step 2), built from the form model in
// canvas-form.js. This is the one place a node field becomes a DOM control; the map
// is a function table keyed by the model's `control`, so a new catalog kind shows up
// here (or is a test failure), never as a silent text box.
//
// `panelSpec` is pure (no DOM): callers pass `{ control(name), field(name, opts),
// select(name, options, value), group(name, children), mapText(name, value),
// readonly(name) }` and get the same calls a browser panel makes. canvas.js supplies
// DOM constructors; tests supply recording fakes.
import { nodeForm, controlFor, extraFields } from './canvas-form.js';

export const CONTROL_KINDS = ['text', 'multiline', 'number', 'checkbox', 'select', 'map', 'list', 'ref', 'json', 'readonly', 'group'];

// One control descriptor → one builder call. A control the table does not know is a
// bug in the catalog or this file: it throws rather than drawing a text box.
export { CONTROL_KINDS as controlKinds };

export function buildControl(c, make, { label = c.name, strict = true } = {}) {
  if (strict && !CONTROL_KINDS.includes(c.control)) throw new Error(`no panel control for ${JSON.stringify(c.control)} (${c.name})`);
  switch (c.control) {
    case 'group': return make.group(label, (c.children ?? []).map((child) => buildControl(child, make)));
    case 'select': return make.select(label, c.options ?? [], c.value);
    case 'number':
      return make.number(label, c.value, { integer: c.integer === true, min: c.min });
    case 'checkbox': return make.toggle(label, c.value);
    case 'map':
    case 'list':
    case 'json': return make.mapText(label, c.value);
    case 'readonly': return make.readonly(label, c.value);
    case 'multiline': return make.field(label, { type: 'textarea', value: c.value });
    default: return make.field(label, { type: 'text', value: c.value });
  }
}

// The whole node panel: catalog fields in order, then the fields the catalog does
// not know (read-only, never dropped).
// The control each top-level field of a kind draws ('select', 'group', 'mapText'…),
// in catalog order — the outer shape of the panel without recursing into groups.
// (keyed by the MODEL's control word, which is what form fields carry)
const BUILDER_OF = { text: 'field', multiline: 'field', ref: 'field', number: 'number', checkbox: 'toggle', select: 'select', map: 'mapText', list: 'mapText', json: 'mapText', readonly: 'readonly', group: 'group' };
export function panelShape(kind) {
  return nodeForm({ type: kind === 'agent' ? undefined : kind }).fields.map((c) => ({ name: c.name, builder: BUILDER_OF[c.control] ?? 'field' }));
}

export function panelSpec(node, make) {
  const form = nodeForm(node);
  const fields = form.fields.map((c) => buildControl(c, make));
  const extra = extraFields(form.kind, node).map((k) => buildControl({ ...controlFor({ name: k, kind: 'readonly' }), value: node[k] }, make));
  return { kind: form.kind, fields, extra };
}

// Which catalog kinds this module can draw: every control used by any declared field.
export function supportedControls(fields) {
  const used = new Set();
  const walk = (list) => { for (const f of list ?? []) { used.add(controlFor(f).control); walk(f.fields && Array.isArray(f.fields) ? f.fields : []); } };
  walk(fields);
  return used;
}

// What the inspector shows for one node, as a tree of control specs — no DOM.
// A new catalog kind must reach a builder (or panelShape's default), and this is
// the shape a fake-DOM or a browser both paint from.
export function inspectorSpec(node) {
  const form = nodeForm(node);
  return { kind: form.kind, fields: form.fields, extras: form.extra };
}

// ---- step 3: values, params table, undeclared references (#32) ------------------
// Pure transforms: a path inside a node object is written or read without ever
// touching a key the path does not name (unknown fields survive every edit).
export function getPath(obj, pathArr) {
  let cur = obj;
  for (const k of pathArr) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

export function setPath(obj, pathArr, value) {
  if (!Array.isArray(pathArr) || !pathArr.length) throw new Error('setPath needs a path');
  const [head, ...rest] = pathArr;
  const out = { ...(obj && typeof obj === 'object' ? obj : {}) };
  if (rest.length === 0) {
    if (value === undefined) delete out[head];
    else out[head] = value;
    return out;
  }
  const child = out[head] != null && typeof out[head] === 'object' ? out[head] : {};
  const next = setPath(child, rest, value);
  if (Object.keys(next).length) out[head] = next;
  else delete out[head];
  return out;
}

// The Flow params table as a plain object: one row per declared parameter, with the
// catalog's cells (type/default/required) and nothing else.
export function paramsObject(rows) {
  const out = {};
  for (const r of rows ?? []) {
    if (!r || typeof r.name !== 'string' || !r.name) continue;
    const spec = {};
    if (r.cells?.type !== undefined) spec.type = r.cells.type;
    if (r.cells?.default !== undefined) spec.default = r.cells.default;
    if (r.cells?.required === true) spec.required = true;
    out[r.name] = spec;
  }
  return out;
}

// Undeclared `{{params.x}}` references: for each node, the names its inputs use that
// the flow does not declare. `env` only takes cred:// and is not scanned.
export function undeclaredRefs(flow) {
  const declared = new Set(Object.keys((flow?.extra?.params ?? flow?.params ?? {})));
  const out = [];
  for (const n of flow?.nodes ?? []) {
    const text = JSON.stringify(n.with ?? {});
    const names = [...new Set([...String(text).matchAll(/\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}/g)].map((m) => m[1]))];
    const missing = names.filter((k) => !declared.has(k));
    if (missing.length) out.push({ node: n.id, missing });
  }
  return out;
}
