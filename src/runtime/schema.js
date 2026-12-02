// A small JSON-schema checker for the agent nodes' declared outputs (#流水线:#46).
// The schemas are ours (generated from a block's `outputs` and extended by that
// block's own `schema.json`), so this covers exactly the keywords we write and
// IGNORES the ones it does not know — an unknown keyword never makes a valid value
// invalid, and nothing here is a general-purpose validator.
//
//   type: object | array | string | number | integer | boolean | null
//   required: string[]   properties: {name: schema}   additionalProperties: false
//   enum: any[]   const: any
//   minLength / maxLength   pattern (RegExp)
//   items: schema   minItems / maxItems
//   minimum / maximum   (numbers)
//   allOf: schema[]   anyOf: schema[]   not: schema
//
// `validate(schema, value, path)` returns [] when the value fits, else one entry per
// problem as {path, message}. `path` names the field (`outputs.plan.kind`), so a
// refusal can say which fields are wrong instead of "something is wrong".
export const KNOWN_KEYWORDS = new Set([
  'type', 'required', 'properties', 'additionalProperties', 'enum', 'const',
  'minLength', 'maxLength', 'pattern', 'items', 'minItems', 'maxItems',
  'minimum', 'maximum', 'allOf', 'anyOf', 'not', 'description', 'title',
]);
// A block's own file (blocks/<id>/schema.json) is not a schema but a small extension
// document: `outputs` (one schema per output), `x-contract` (natural-language rules)
// and `discriminator` (the field that decides which others are required). None of
// these is a schema keyword of the outputs schema itself, which only ever holds the
// keyword list above.
export const EXTENSION_KEYWORDS = new Set(['x-contract', 'outputs', 'discriminator']);

const typeOf = (v) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
};
const typeMatches = (t, v) => {
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'integer') return Number.isInteger(v);
  if (t === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
  if (t === 'array') return Array.isArray(v);
  if (t === 'null') return v === null;
  return typeof v === t;
};
const deepEqual = (a, b) => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual(a[k], b[k]));
  }
  return false;
};
const oneLine = (v) => {
  const s = JSON.stringify(v);
  return s && s.length > 80 ? `${s.slice(0, 79)}…` : s;
};

export function validate(schema, value, path = '') {
  const out = [];
  if (!schema || typeof schema !== 'object') return out;
  const at = path || '(value)';
  if (schema.type !== undefined) {
    const want = Array.isArray(schema.type) ? schema.type : [schema.type];
    const got = typeOf(value);
    if (!want.some((t) => typeMatches(t, value))) {
      out.push({ path: at, message: `is ${got}, not ${want.join(' | ')}` });
      return out; // the other checks would only repeat this one
    }
  }
  if (schema.const !== undefined && !deepEqual(schema.const, value)) out.push({ path: at, message: `must be ${oneLine(schema.const)}, got ${oneLine(value)}` });
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(e, value))) out.push({ path: at, message: `must be one of ${schema.enum.map(oneLine).join(', ')}, got ${oneLine(value)}` });
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) out.push({ path: at, message: `is shorter than ${schema.minLength}` });
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) out.push({ path: at, message: `is longer than ${schema.maxLength}` });
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) out.push({ path: at, message: `does not match ${schema.pattern}` });
      } catch { /* a pattern this checker cannot compile is ignored, like any unknown keyword */ }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) out.push({ path: at, message: `is below ${schema.minimum}` });
    if (typeof schema.maximum === 'number' && value > schema.maximum) out.push({ path: at, message: `is above ${schema.maximum}` });
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) out.push({ path: at, message: `has fewer than ${schema.minItems} items` });
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) out.push({ path: at, message: `has more than ${schema.maxItems} items` });
    if (schema.items && typeof schema.items === 'object') value.forEach((v, i) => out.push(...validate(schema.items, v, `${path}[${i}]`)));
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, k)) out.push({ path: path ? `${path}.${k}` : k, message: 'is required' });
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const [k, sub] of Object.entries(props)) {
      if (Object.hasOwn(value, k)) out.push(...validate(sub, value[k], path ? `${path}.${k}` : k));
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) if (!Object.hasOwn(props, k)) out.push({ path: path ? `${path}.${k}` : k, message: 'is not a declared field' });
    }
  }
  if (Array.isArray(schema.allOf)) for (const sub of schema.allOf) out.push(...validate(sub, value, path));
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => validate(sub, value, path).length === 0)) out.push({ path: at, message: 'does not match any of the allowed shapes' });
  if (schema.not && typeof schema.not === 'object' && validate(schema.not, value, path).length === 0) out.push({ path: at, message: 'matches a shape it must not' });
  return out;
}

// A required output that has not been reported by `validate` (a json output whose
// shape carries no `type: object`): the caller lists it so a Submit cannot leave it
// out while the schema, written for the value, says nothing about its presence.
export function missingRequired(contract, value) {
  const out = [];
  for (const k of Array.isArray(contract?.required) ? contract.required : []) {
    if (!value || !Object.hasOwn(value, k)) out.push({ path: k, message: 'is required' });
  }
  return out;
}

// One line naming every wrong field, for a refusal's `fix.action`.
export const problemsText = (problems) => problems.map((p) => `${p.path}: ${p.message}`).join('; ');

// The schema keywords a generated schema and a block's `schema.json` may carry — a
// typo in a hand-written schema.json is reported by the tests, not silently ignored.
export function unknownKeywords(schema, where = 'schema', out = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return out;
  for (const [k, v] of Object.entries(schema)) {
    if (!KNOWN_KEYWORDS.has(k) && !EXTENSION_KEYWORDS.has(k)) out.push(`${where}.${k}`);
    if (k === 'outputs' && v && typeof v === 'object') for (const [name, sub] of Object.entries(v)) unknownKeywords(sub, `${where}.outputs.${name}`, out);
    else if (k === 'properties' && v && typeof v === 'object') for (const [name, sub] of Object.entries(v)) unknownKeywords(sub, `${where}.properties.${name}`, out);
    else if (k === 'items' || k === 'not') unknownKeywords(v, `${where}.${k}`, out);
    else if ((k === 'allOf' || k === 'anyOf') && Array.isArray(v)) v.forEach((sub, i) => unknownKeywords(sub, `${where}.${k}[${i}]`, out));
  }
  return out;
}
