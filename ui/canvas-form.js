// The schema → form model (#流水线:#32, 员工一号 48be5788). Pure: no DOM, no fetch.
//
// One control per field `kind` from src/flow-schema.js, and the same mapping is
// reused by the records page (#32 ④: a judge's rule / a script's outputs summary
// render with the same control table). The canvas only paints what this returns.
//
//   controlFor(field) → { control, options?, … }   control ∈ text|multiline|number|
//                       checkbox|select|map|list|ref|json|readonly|group
//   formModel(kind)   → the fields of a node kind, each annotated with its control
//   fieldValue(obj, name) / setField(obj, name, value) — a value round trip that
//                       keeps every unknown key of the object (extraFields()).
//   summary(kind, value) — one line for the records page (outputs, judge rule…).
// The browser's copy, generated from src/flow-schema.js (tools/canvas-sync.mjs):
// every import the page makes must stay under /ui/ or the server answers 404.
import { FLOW_SCHEMA, nodeFields, resolvedFields } from './flow-schema.js';

// A node's kind (#31's rule): `type` when it is one of ours, else agent.
export function nodeKind(node) {
  return ['agent', 'script', 'judge', 'call'].includes(node?.type) ? node.type : 'agent';
}

const CONTROL = {
  text: 'text', multiline: 'multiline', number: 'number', integer: 'number',
  boolean: 'checkbox', enum: 'select', map: 'map', list: 'list', ref: 'ref',
  json: 'json', readonly: 'readonly', object: 'group',
};

// One schema field → the canvas control description.
export function controlFor(field) {
  const control = CONTROL[field?.kind] ?? 'text';
  const c = { name: String(field?.name ?? ''), control, required: field?.required === true };
  if (control === 'select') {
    c.options = Array.isArray(field.options) ? field.options.map(String) : [];
  }
  if (control === 'number') {
    c.integer = field.kind === 'integer';
    if (Number.isFinite(field.min)) c.min = field.min;
    if (Number.isFinite(field.max)) c.max = field.max;
  }
  // A builder may give the field's children already resolved: the value that
  // shows up in a form (agent `runtime`, judge `test`, `ui`) must always match the
  // schema's shape, never be flattened into one text box.
  if (control === 'group') {
    const kids = Array.isArray(field.children) ? field.children : resolvedFields(field);
    c.children = kids.map(controlFor);
  }
  if (control === 'map') c.doc = field.doc ?? '';
  if (field.doc) c.doc = field.doc;
  // #67: an optional group (`runtime`) is drawn only once the node has it; the panel
  // asks with this instead of always showing an empty form
  if (field.optional === true) c.optional = true;
  return c;
}

// The form for one node kind: every field the catalog declares, in order. The
// node's own `type` field only appears for kinds other than agent (an agent node
// leaves `type` out, 员工一号 #31); the dropped field's value is kept by the caller.
export function formModel(type, { defaults = false } = {}) {
  const kind = nodeKind({ type });
  // An agent node has no `type` key (it names `uses`); other kinds keep theirs.
  // #67: `ui` is the canvas's own position, never an authoring field; `runtime` is an
  // optional group — the panel does not draw it until it is set (`defaults: true` gives
  // the whole catalog, which the runtime editor itself reads).
  return nodeFields(kind).map(controlFor)
    .filter((c) => !(kind === 'agent' && c.name === 'type') && c.name !== 'ui')
    .filter((c) => defaults || !c.optional);
}

// The controls inside an optional group (`runtime`), for the editor that shows them
// only once the node has one.
export function groupControls(type, group) {
  const c = formModel(type, { defaults: true }).find((x) => x.name === group);
  return c?.children ?? [];
}

// A judge's `test` as flat controls (#67): one per rule a person can use, in the
// catalog's order, so the panel shows from/count/len/… instead of one opaque `test`
// box. `flatPath` is where the control writes (`test.from`, `test.count.gte`…).
export function testControls() {
  const test = nodeFields('judge').find((f) => f.name === 'test');
  return resolvedFields(test).map((f) => {
    const c = controlFor(f);
    c.flatPath = ['test', f.name];
    return c;
  });
}

// Split a node's fields into the ones the catalog knows and the others, which a
// form must show read-only and never drop.
export function extraFields(type, value) {
  // #67: `ui` was a canvas position; an old file's `ui:` is read for layout and is
  // not a field to show (or to keep in that list)
  const known = new Set([...nodeFields(type).map((f) => f.name), 'ui']);
  return Object.keys(value ?? {}).filter((k) => !known.has(k));
}

export function fieldValue(value, name) {
  return value != null && typeof value === 'object' ? value[name] : undefined;
}

// Set one field; `undefined` removes it (an empty optional field should not be
// written back as `null`). Unknown keys are untouched.
export function setField(value, name, next) {
  const out = { ...(value && typeof value === 'object' ? value : {}) };
  if (next === undefined) delete out[name];
  else out[name] = next;
  return out;
}

// The value a control writes back: numbers from the number control, booleans from
// a checkbox, everything else as given; an untouched optional field is removed.
export function parseControl(c, raw) {
  if (c.control === 'checkbox') return raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : undefined;
  if (c.control === 'number') {
    if (raw === '' || raw === null || raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) return undefined;
    if (c.integer && !Number.isInteger(n)) return undefined;
    return n;
  }
  if (c.control === 'map' || c.control === 'list' || c.control === 'json') return raw;
  if (raw === '' || raw === null || raw === undefined) return undefined;
  return String(raw);
}

// One line for the records page: what a stage's submit says, by field kind.
export function summary(kind, value) {
  if (value === undefined || value === null) return '';
  if (kind === 'readonly' || controlFor({ kind }).control === 'readonly') {
    const v = value;
    if (v && typeof v === 'object') return JSON.stringify(v).slice(0, 160);
    return String(v).slice(0, 160);
  }
  if (typeof value === 'string') return value.length > 160 ? `${value.slice(0, 160)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value).slice(0, 160);
}

// A judge's verdict line from its Submit (#32 ④): the rule it ran and the fact it
// compared, both from `submit.judge`.
export function judgeLine(submit) {
  const j = submit?.judge;
  if (!j) return '';
  const rule = j.rule ? summary('text', j.rule) : '';
  const fact = j.fact !== undefined ? summary('text', j.fact) : '';
  return [rule && `规则 ${rule}`, fact && `依据 ${fact}`].filter(Boolean).join(' · ');
}

// A call/script node's outputs summary (#32 ④): name: kind-shape per output.
export function outputsLine(outputs) {
  if (!outputs || typeof outputs !== 'object') return '';
  return Object.entries(outputs).map(([k, v]) => `${k}: ${subjectShape(v)}`).join(' · ');
}

function subjectShape(v) {
  if (Array.isArray(v)) return `list(${v.length})`;
  if (v && typeof v === 'object') return `map(${Object.keys(v).length})`;
  if (typeof v === 'string') return v.length > 40 ? `text(${v.length})` : JSON.stringify(v);
  return String(v);
}

// The editor surface for one node: kind-specific controls, plus whatever the file
// had that the catalog does not know (shown read-only, never dropped).
export function nodeForm(node) {
  const kind = nodeKind(node);
  return {
    kind,
    fields: formModel(kind).map((c) => ({ ...c, value: fieldValue(node, c.name) })),
    extra: extraFields(kind, node).map((k) => ({ name: k, control: 'readonly', value: node[k] })),
  };
}

// Flow-level params as a table (#32 ②): one row per declared parameter.
export function paramsTable(flowParams) {
  const fields = FLOW_SCHEMA.flow.fields.find((f) => f.name === 'params');
  const row = fields?.value ? resolvedFields(fields.value) : [];
  const controls = row.map(controlFor);
  const declared = flowParams && typeof flowParams === 'object' ? flowParams : {};
  return Object.entries(declared).map(([name, spec]) => {
    const cells = {};
    for (const c of controls) if (spec?.[c.name] !== undefined) cells[c.name] = spec[c.name];
    return { name, cells };
  });
}

// A new params row's default value from the catalog.
export function emptyParam(name, type = 'string') {
  return { name, type };
}
