// Flow-level params (#流水线:#28): declared in the flow's top-level `params`,
// given on the command line with `--param k=v`, recorded on `run.start.payload.params`,
// and usable in a node's `with` as `{{params.k}}`.
//
// A param is plain text a person can check in the event log. A value that looks
// like a credential reference (`cred://…`) is refused here: credentials only ever
// travel through the credential object (#23), never through params.
import { structuredError } from './errors.js';

export const PARAM_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const PARAM_TYPES = ['string', 'number', 'boolean'];

function invalidArgs(where, action, extra = {}) {
  return structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: where, ids: [], fix: { action, ...extra } });
}

// Turn a declared default into its typed value; null when it does not match the
// declared type (the validator reports E_SCHEMA_INVALID for that).
export function coerceDefault(spec) {
  if (!spec || spec.default === undefined || spec.default === null) return { ok: true, value: undefined };
  const t = spec.type ?? 'string';
  const d = spec.default;
  if (t === 'string') return typeof d === 'string' ? { ok: true, value: d } : { ok: false };
  if (t === 'number') return typeof d === 'number' && Number.isFinite(d) ? { ok: true, value: d } : { ok: false };
  if (t === 'boolean') return typeof d === 'boolean' ? { ok: true, value: d } : { ok: false };
  return { ok: false };
}

// A command-line value string -> the declared type. Only an explicit, documented
// spelling is accepted: `true`/`false` for booleans, a finite decimal for numbers.
export function coerceValue(raw, type) {
  const s = String(raw);
  if (type === 'string') return { ok: true, value: s };
  if (type === 'boolean') {
    if (s === 'true') return { ok: true, value: true };
    if (s === 'false') return { ok: true, value: false };
    return { ok: false };
  }
  if (type === 'number') {
    const n = Number(s);
    return s.trim() !== '' && Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
  }
  return { ok: false };
}

// Resolve the run's params against the flow's declarations, in declaration order.
// Returns { params, error } — exactly one of them is set.
export function resolveParams(declared, given) {
  const decl = declared && typeof declared === 'object' && !Array.isArray(declared) ? declared : {};
  const supplied = given && typeof given === 'object' ? given : {};
  const unknown = Object.keys(supplied).filter((k) => !Object.hasOwn(decl, k));
  if (unknown.length) {
    return { params: null, error: invalidArgs('--param', 'this flow declares no such param; give only declared names', { unknown, declared: Object.keys(decl) }) };
  }
  const params = {};
  for (const [name, spec] of Object.entries(decl)) {
    const type = spec?.type ?? 'string';
    if (Object.hasOwn(supplied, name)) {
      const raw = supplied[name];
      // A param value is literal text (#28): a template in it is a mistake, not
      // something to expand later — refuse before anything is written.
      if (typeof raw === 'string' && (raw.includes('{{') || raw.includes('}}'))) {
        return { params: null, error: invalidArgs(`--param ${name}`, 'param values are literal; a template like {{…}} is not accepted here', { got: String(raw).slice(0, 80) }) };
      }
      if (typeof raw === 'string' && raw.includes('cred://')) {
        return { params: null, error: structuredError({ code: 'E_CREDENTIAL_REF_INVALID', severity: 'block', locatable: false, path: `--param ${name}`, ids: [], fix: { action: 'params are plain text and are recorded on run.start; credentials go through `forge credential set` and a flow env `cred://<name>`, never through --param' } }) };
      }
      const c = coerceValue(raw, type);
      if (!c.ok) return { params: null, error: invalidArgs(`--param ${name}`, `the declared type is ${type}; give a matching value`, { type, got: String(raw) }) };
      params[name] = c.value;
    } else {
      const d = coerceDefault(spec);
      if (d.value !== undefined) params[name] = d.value;
      else if (spec?.required === true) return { params: null, error: invalidArgs('--param', `a required param was not given: ${name}`, { missing: name, type }) };
    }
  }
  return { params, error: null };
}

// Expand `{{params.k}}` in a string. The key must be one of `names` (the resolved
// params); anything else is left as written and reported by `templateRefs`.
export function expandParams(text, params) {
  if (typeof text !== 'string') return text;
  return text.replace(/\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}/g, (m, k) => (params && Object.hasOwn(params, k) ? String(params[k]) : m));
}

// Names a string refers to through `{{params.<name>}}`, in order of appearance.
export function templateRefs(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  for (const m of text.matchAll(/\{\{\s*params\.([A-Za-z0-9_-]+)\s*\}\}/g)) out.push(m[1]);
  return out;
}

// Every string leaf under `obj` (used on a node's `with`).
export function stringLeaves(obj, prefix = '') {
  if (typeof obj === 'string') return [{ path: prefix, value: obj }];
  if (Array.isArray(obj)) return obj.flatMap((v, i) => stringLeaves(v, `${prefix}[${i}]`));
  if (obj && typeof obj === 'object') return Object.entries(obj).flatMap(([k, v]) => stringLeaves(v, prefix ? `${prefix}.${k}` : k));
  return [];
}

// Where an object came from, for an error path in the flow file.
export function flowLocation(file, nodeId, field) {
  return `${file}#${nodeId}${field ? `.${field}` : ''}`;
}
