// Connectors for `type: call` nodes (#流水线:#30, shangxinha 649efd71).
//
// A call node names one connector:
//
//   - id: news
//     type: call
//     connector: http
//     with: { topic: "{{params.topic}}" }     # connector inputs, by value
//     outputs: { items: json }                 # what the connector's reply provides
//
// `connectors/<name>.yaml` declares the connector itself (plain data, checked by
// the validator before any run):
//
//   id: http
//   kind: http
//   inputs: { url: { type: text, required: true }, method: { type: text, default: GET },
//             headers: { type: map }, body: { type: json } }
//   network: [ "127.0.0.1", "example.com" ]     # the only hosts this connector may reach
//   secret: { name: "cred://news-api" }          # optional; the header that carries it
//   secret_header: Authorization
//   output: { type: json }
//
// The orchestrator makes the request itself (no shell, no executor): that is how
// the deadline is exact, the headers cannot be rewritten by a script, and the host
// can be checked against `network` before anything leaves the machine. Tests use a
// local fake HTTP server; nothing here reaches the internet by default.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { structuredError } from './errors.js';
import { parseYaml } from './yamlish.js';
import { storePath, readStore } from './credentials.js';

export const CONNECTOR_NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
export const CONNECTOR_KINDS = ['http'];
// A call node with no deadline anywhere gets this for its request (not 1 ms, and
// not the executor's default — a connector is not an executor).
export const CONNECTOR_DEFAULT_TIMEOUT_MS = 120000;
const SLOT_TYPES = ['text', 'json', 'file', 'tree', 'number', 'boolean', 'map'];

export function connectorFile(rootDir, name) {
  return path.join(rootDir, 'connectors', `${name}.yaml`);
}

// The connector names a project ships (for `available[]` in errors).
export function connectorNames(rootDir) {
  const dir = path.join(rootDir, 'connectors');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).map((f) => f.replace(/\.ya?ml$/, '')).sort();
}

// Validate one connector declaration. `parse` is passed in so this module does not
// depend on the YAML parser (the validator owns that). Returns problem objects
// shaped like plain.js's: {action, field}.
export function checkConnector(decl) {
  const problems = [];
  const bad = (action, field) => problems.push({ action, field });
  if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return [bad('a connector file is a map', 'connector')];
  if (typeof decl.id !== 'string' || !CONNECTOR_NAME_RE.test(decl.id)) bad('a connector has `id:` (1-64 chars: a-z 0-9 - starting with a letter)', 'id');
  if (!CONNECTOR_KINDS.includes(decl.kind)) bad(`a connector has \`kind:\` one of ${CONNECTOR_KINDS.join(', ')}`, 'kind');
  if (decl.kind === 'http') {
    const inputs = decl.inputs ?? {};
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) bad('`inputs` is a map name → {type, required?, default?}', 'inputs');
    else for (const [k, v] of Object.entries(inputs)) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(k)) bad('an input name is 1-64 chars: a-z 0-9 _ - starting with a letter', `inputs.${k}`);
      if (!v || typeof v !== 'object' || !SLOT_TYPES.includes(v.type)) bad('each input is {type: text|json|file|tree|number|boolean|map, required?}', `inputs.${k}`);
    }
    if (!Array.isArray(decl.network) || !decl.network.length) bad('`network:` lists the hosts this connector may reach (at least one)', 'network');
    else for (const [i, h] of decl.network.entries()) {
      if (typeof h !== 'string' || !h.trim() || /[/:]/.test(h) || h !== h.trim().toLowerCase()) bad('a network entry is a bare host name, lowercase (no scheme, no port, no path)', `network[${i}]`);
    }
    if (decl.secret !== undefined) {
      const s = decl.secret;
      const name = typeof s === 'string' ? s : s?.name;
      if (typeof name !== 'string' || !name.startsWith('cred://') || !/^cred:\/\/[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) bad('`secret` is a credential reference `cred://<name>` (never a literal)', 'secret');
    }
    if (decl.secret_header !== undefined && (typeof decl.secret_header !== 'string' || !/^[A-Za-z0-9-]+$/.test(decl.secret_header))) bad('`secret_header` is an HTTP header name', 'secret_header');
    if (decl.secret !== undefined && decl.secret_header === undefined) bad('a `secret` needs `secret_header:` (which header carries it)', 'secret_header');
    if (decl.output !== undefined && (!decl.output || typeof decl.output !== 'object' || !SLOT_TYPES.includes(decl.output.type))) bad('`output` is {type: …}', 'output');
  }
  return problems;
}

// A call node names a connector and nothing that belongs to another kind.
export function checkCallNode(node) {
  const problems = [];
  if (node?.uses !== undefined) problems.push({ action: 'a call node has no `uses:`; it names `connector:` instead', field: 'uses' });
  if (typeof node?.connector !== 'string' || !CONNECTOR_NAME_RE.test(node.connector)) problems.push({ action: 'a call node names `connector: <name>` (1-64 chars: a-z 0-9 - starting with a letter)', field: 'connector' });
  if (node?.run !== undefined) problems.push({ action: 'a call node runs no command; use type script', field: 'run' });
  if (node?.test !== undefined) problems.push({ action: 'a call node has no `test:`; use type judge', field: 'test' });
  if (node?.with !== undefined && (!node.with || typeof node.with !== 'object' || Array.isArray(node.with))) problems.push({ action: '`with` is a map: the connector inputs', field: 'with' });
  return problems;
}

// Does a URL target a host in the allowlist? Only the exact lowercased host is
// accepted; no wildcards, no ports in the list, no redirect following (the caller
// sets `redirect: manual`).
export function hostAllowed(url, network) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return { ok: false, reason: 'the url is not absolute (http(s)://host/…)' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: `only http and https are allowed, not ${u.protocol}` };
  const host = u.hostname.toLowerCase();
  const list = Array.isArray(network) ? network.map((h) => String(h).toLowerCase()) : [];
  if (!list.includes(host)) return { ok: false, reason: `host ${JSON.stringify(host)} is not in this connector's network allowlist`, host, allowed: list };
  return { ok: true, host };
}

const err = (code, where, action, extra = {}) => structuredError({ code, severity: 'block', locatable: false, path: where, ids: [], fix: { action, ...extra } });

// Make one request for a call node. `spec` = {url, method, headers, body}, already
// resolved (inputs filled, credential reference turned into a header by the
// caller). Returns { value, status, durationMs } or { error }.
export function httpRequest({ url, method = 'GET', headers = {}, body, network, timeoutMs = 30000, transport = null }) {
  const allowed = hostAllowed(url, network);
  if (!allowed.ok) {
    return Promise.resolve({ error: err('E_CONNECTOR_NETWORK', 'connector.network', 'the target host must be in the connector\'s network allowlist; no request was sent', { ...allowed }) });
  }
  const u = new URL(url);
  const lib = transport ?? (u.protocol === 'https:' ? https : http);
  const payload = body === undefined || body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const req = lib.request(u, { method, headers: { accept: 'application/json', ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers }, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        if (text.length > 2 * 1024 * 1024) {
          req.destroy();
          done({ error: err('E_CONNECTOR_NETWORK', 'connector.response', 'the reply is larger than 2 MiB; the connector stops reading', { status: res.statusCode }) });
        }
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status === 401 || status === 403) return done({ error: err('E_CONNECTOR_AUTH', 'connector.auth', 'the remote service rejected the credential (401/403)', { status }) });
        if (status >= 400) return done({ error: err('E_CONNECTOR_NETWORK', 'connector.response', 'the remote service answered with an error status', { status, body: text.slice(0, 400) }) });
        let value = text;
        try { value = JSON.parse(text); } catch { /* a non-JSON reply is kept as text */ }
        done({ value, status, durationMs: Date.now() - started });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      done({ error: err('E_CONNECTOR_TIMEOUT', 'connector.timeout', 'the request did not finish inside the connector timeout', { timeout_ms: timeoutMs }) });
    });
    req.on('error', (e) => done({ error: err('E_CONNECTOR_NETWORK', 'connector.request', 'the request could not be made (network error)', { detail: String(e?.code ?? e?.message ?? e).slice(0, 200) }) }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// The project's connector declarations, loaded once. `checkConnector` is the
// validator's rule; here the orchestrator only needs the declarations.
export function loadConnectors(rootDir) {
  const out = new Map();
  for (const name of connectorNames(rootDir)) {
    try {
      const decl = parseYaml(fs.readFileSync(connectorFile(rootDir, name), 'utf8'), connectorFile(rootDir, name));
      if (decl && typeof decl === 'object' && !Array.isArray(decl)) out.set(name, { ...decl, id: decl.id ?? name });
    } catch { /* the validator reports a broken file; a run of a flow that names it is refused there */ }
  }
  return out;
}

// `{{node.output}}` — a whole-string reference to an earlier node's output (a
// call's or a script's). Anything else is left as written.
function resolveRef(value, { callValues, values }) {
  if (typeof value !== 'string') return value;
  const m = /^\{\{\s*([A-Za-z0-9_-]+)\.([a-z][a-z0-9_-]*)\s*\}\}$/.exec(value);
  if (!m) return value;
  const [, node, out] = m;
  if (callValues?.has(node)) {
    const v = callValues.get(node);
    return Object.hasOwn(v, out) ? v[out] : value;
  }
  const key = [...(values?.keys() ?? [])].filter((k) => k.startsWith(`${node}@`)).sort((a, b) => Number(b.split('@')[1]) - Number(a.split('@')[1]))[0];
  if (key && values.get(key).has(out)) return values.get(key).get(out);
  return value;
}

// Read one credential's value for a connector (the store is #23's; never printed).
function readSecret(rootDir, name) {
  try {
    const store = readStore(storePath(rootDir));
    const rec = store.credentials?.[name];
    return typeof rec?.secret === 'string' && rec.secret ? rec.secret : undefined;
  } catch (e) {
    if (e && Array.isArray(e.errors) && e.errors.length) throw { error: e.errors[0] };
    return undefined;
  }
}

// What a run needs to know about the environment its connectors live in.
export function connectionOf({ rootDir, flowEnv = process.env }) {
  return { rootDir, connectors: loadConnectors(rootDir), flowEnv };
}

// A call node end to end. Returns { status: 'ok'|'failed', submit, error }.
// Every failure is a structured error; the run never sees an exception from here.
export async function runCallNode({ node, rootDir, runDir, stage, iteration, inputs, credentialEnv = {}, values = new Map(), callValues = new Map(), stageTimeoutS, connection }) {
  const startedAt = Date.now();
  const conn = connection?.connectors?.get(node.connector) ?? null;
  const fail = (error) => ({ status: 'failed', submit: { v: 1, status: 'failed', artifacts: [], summary: `${node.connector ?? 'connector'}: ${error.code}`, evidence: [], connector: { name: node.connector ?? null, code: error.code } }, error });
  if (!conn) {
    return fail(err('E_UNKNOWN_REF', `nodes.${node.id}.connector`, 'the flow names a connector this project does not declare', { ref: node.connector ?? null, refKind: 'connector', available: [...(connection?.connectors?.keys() ?? [])] }));
  }
  // Inputs: `with` (already resolved by value) over the connector's declarations.
  const decl = conn.inputs ?? {};
  const missing = Object.entries(decl).filter(([k, v]) => v?.required === true && (inputs[k] === undefined || inputs[k] === null)).map(([k]) => k);
  if (missing.length) return fail(err('E_UNBOUND_INPUT', `nodes.${node.id}.with`, 'the connector needs an input this node does not give', { missing, connector: conn.id }));
  const unknown = Object.keys(inputs).filter((k) => !Object.hasOwn(decl, k));
  if (unknown.length) return fail(err('E_SCHEMA_INVALID', `nodes.${node.id}.with`, 'the connector declares no such input', { unknown, declared: Object.keys(decl) }));
  // A whole-string reference `{{node.output}}` is resolved here, because a call
  // node's own `with` is expanded after its inputs are known.
  const resolvedInputs = {};
  for (const [k, v] of Object.entries(inputs)) resolvedInputs[k] = resolveRef(v, { callValues, values });
  const arg = {};
  for (const [k, v] of Object.entries(resolvedInputs)) arg[k] = v;
  for (const [k, spec] of Object.entries(decl)) if (arg[k] === undefined && spec?.default !== undefined) arg[k] = spec.default;

  // The credential: only by reference, only through the connector's declared header.
  const headers = { ...(arg.headers && typeof arg.headers === 'object' ? arg.headers : {}) };
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== 'string' || !v.startsWith('cred://')) {
      return fail(err('E_CREDENTIAL_REF_INVALID', `nodes.${node.id}.with.headers.${k}`, 'header values are credential references only: cred://<name>', { header: k }));
    }
  }
  if (conn.secret !== undefined) {
    const name = String(typeof conn.secret === 'string' ? conn.secret : conn.secret?.name ?? '').replace(/^cred:\/\//, '');
    // The value comes from the credential store by name (#23), never from a literal.
    let value;
    try { value = readSecret(connection.rootDir, name); } catch (e) { return fail(e.error ?? e); }
    if (value === undefined) {
      return fail(err('E_CREDENTIAL_NOT_FOUND', `connectors/${conn.id}.yaml#secret`, `this connector needs credential ${JSON.stringify(name || conn.secret)}; the person who runs this server sets it with forge credential set`, { connector: conn.id, header: conn.secret_header }));
    }
    headers[conn.secret_header] = value;
  }

  if (conn.kind !== 'http') return fail(err('E_SCHEMA_INVALID', `connectors/${conn.id}.yaml`, `connector kind ${JSON.stringify(conn.kind)} has no implementation`));
  if (typeof arg.url !== 'string') return fail(err('E_UNBOUND_INPUT', `nodes.${node.id}.with.url`, 'the http connector needs a `url` input'));
  const res = await httpRequest({
    url: arg.url,
    method: typeof arg.method === 'string' ? arg.method.toUpperCase() : 'GET',
    headers,
    body: arg.body,
    network: conn.network,
    // A node with no timeout anywhere must not get a 1 ms request: `null` is not 0.
    timeoutMs: Number.isInteger(stageTimeoutS) && stageTimeoutS > 0 ? stageTimeoutS * 1000 : CONNECTOR_DEFAULT_TIMEOUT_MS,
  });
  if (res.error) return fail(res.error);
  const outputs = { [conn.output?.name ?? 'result']: res.value };
  const submit = {
    v: 1,
    status: 'ok',
    artifacts: [],
    summary: `${conn.id}: ${res.value === null || typeof res.value !== 'object' ? String(res.value).slice(0, 200) : JSON.stringify(res.value).slice(0, 200)}`,
    evidence: [{ check: 'connector-http', cmd: `connector:${conn.id} ${new URL(arg.url).host}`, exit: 0, log: `status ${res.status}` }],
    outputs,
    connector: { name: conn.id, kind: conn.kind, status: res.status, duration_ms: Date.now() - startedAt, timeout_ms: Number.isInteger(stageTimeoutS) && stageTimeoutS > 0 ? stageTimeoutS * 1000 : CONNECTOR_DEFAULT_TIMEOUT_MS },
  };
  return { status: 'ok', submit, error: null };
}
