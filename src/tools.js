// Node lifecycle §7 (#流水线:#22): the tool-call list a stage hands back with its
// Submit, made safe for the event stream. Pure: takes the Submit object, returns
// the `tools[]` the orchestrator writes into `stage.end.payload.tools`.
//
// Two rules from day one (员工一号 7ba1c363): every string is cut to
// TOOL_TEXT_MAX chars, and anything shaped like a key is masked before it can
// reach an event. The key shapes are a judgement regex only; nothing here scans
// files. An empty or missing list becomes `[]` — the field is never omitted.
export const TOOL_TEXT_MAX = 256;

// Shapes: `sk-…`, `ghp_…`, `AKIA…`, `Bearer …`, `xox?-…`, PEM blocks, and the
// common `key=value` / `"key":` pairs whose name says key/token/secret/password.
const SECRET_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abpos]-[A-Za-z0-9-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]\s*["']?[^\s"',;}]{4,}/gi,
];

export const SECRET_MASK = '[masked]';

// Does `s` contain a key shape? Judgement only.
export function hasSecretShape(s) {
  const text = typeof s === 'string' ? s : JSON.stringify(s ?? null);
  if (!text) return false;
  return SECRET_SHAPES.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

// Mask every key shape, then cut to TOOL_TEXT_MAX chars.
export function safeText(s) {
  let text = typeof s === 'string' ? s : JSON.stringify(s ?? null) ?? '';
  for (const re of SECRET_SHAPES) {
    re.lastIndex = 0;
    text = text.replace(re, SECRET_MASK);
  }
  if (text.length > TOOL_TEXT_MAX) text = `${text.slice(0, TOOL_TEXT_MAX)}…`;
  return text;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// One entry of the Submit's `tools[]` → one entry of `stage.end.payload.tools[]`.
// Every field is always present. A non-object entry is kept as a failed entry with
// the raw value as its name, so a malformed list never disappears silently.
function oneTool(t) {
  if (!isPlainObject(t)) return { name: safeText(t), args: '', result: '', duration_ms: null, ok: false };
  return {
    name: safeText(typeof t.name === 'string' ? t.name : JSON.stringify(t.name ?? '')),
    args: t.args === undefined ? '' : safeText(typeof t.args === 'string' ? t.args : JSON.stringify(t.args)),
    result: t.result === undefined ? '' : safeText(typeof t.result === 'string' ? t.result : JSON.stringify(t.result)),
    duration_ms: Number.isFinite(t.duration_ms) ? Math.max(0, Math.round(t.duration_ms)) : null,
    ok: typeof t.ok === 'boolean' ? t.ok : null,
  };
}

// The whole list. Missing / non-array → `[]`.
export function toolList(submit) {
  const list = submit?.tools;
  if (!Array.isArray(list)) return [];
  return list.map(oneTool);
}

// Does any string of this list still carry a key shape? The test for "the mask
// is good enough": it must stay false on everything `toolList` returns.
export function toolsLeakSecrets(tools) {
  return (Array.isArray(tools) ? tools : []).some((t) =>
    hasSecretShape(t?.name) || hasSecretShape(t?.args) || hasSecretShape(t?.result),
  );
}

// The Submit as it is written on `stage.end.payload.submit`: the runner's object
// with `tools` replaced by the masked list, so the raw tool arguments never reach
// the event stream twice. Everything else on the Submit is left as the runner
// wrote it (its artifacts/summary/status are what rerun and the records page read).
export function submitForEvent(submit) {
  if (!isPlainObject(submit)) return submit ?? null;
  return { ...submit, tools: toolList(submit) };
}
