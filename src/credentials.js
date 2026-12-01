// Credential objects (员工一号 7d5e5805, M3 block 4). A credential is a value on
// this machine, put there by a person; a flow names it `cred://<name>` and the
// orchestrator injects the ONE matching value into that node's environment.
// Nothing here ever prints or returns a stored value; every function that hands
// one out is for the env-building code in run.js, never for output.
//
// File: `$FORGE_CREDENTIALS`, else `~/.forge/credentials.json`, mode 0600. Shape:
//   {"v":1,"credentials":{"<name>":{"secret":"…","created_at":"<iso>","note":"…"}}}
// Not in the repo and not under `.forge/runs/` (the env check refuses the latter;
// tools/acceptance refuses the former).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { structuredError } from './errors.js';

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const REF_PREFIX = 'cred://';
export const MAX_VALUE_BYTES = 64 * 1024;

// One structured error, in the six-key shape every command emits.
export function credError(code, where, action) {
  return structuredError({ code, severity: 'block', locatable: false, path: where, ids: [], fix: { action } });
}

export function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

function invalidName(name) {
  return credError('E_INVALID_ARGS', 'credential <name>', 'a credential name is 1-64 chars: a-z 0-9 _ - , starting with a letter or digit');
}

export function storePath(rootDir = process.cwd()) {
  const fromEnv = process.env.FORGE_CREDENTIALS;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), '.forge', 'credentials.json');
}

// The store must never live inside a run directory: it would be copied with the
// run and readable by nodes through `..`.
function refuseInsideRuns(file, rootDir) {
  const runs = path.resolve(rootDir, '.forge', 'runs');
  const abs = path.resolve(file);
  const rel = path.relative(runs, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw { errors: [credError('E_CREDENTIAL_FILE_LOCATION', 'credential store', 'point FORGE_CREDENTIALS outside .forge/runs/ (default ~/.forge/credentials.json)')], exitCode: 1 };
  }
}

export function readStore(file) {
  if (!fs.existsSync(file)) return { v: 1, credentials: {} };
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw { errors: [credError('E_CREDENTIAL_FILE_INVALID', 'credential store', 'the file is not JSON; fix or remove it yourself (this command never overwrites an unreadable file)')], exitCode: 1 };
  }
  if (!body || body.v !== 1 || typeof body.credentials !== 'object' || body.credentials === null || Array.isArray(body.credentials)) {
    throw { errors: [credError('E_CREDENTIAL_FILE_INVALID', 'credential store', 'expected {"v":1,"credentials":{...}}; fix or remove it yourself')], exitCode: 1 };
  }
  return body;
}

function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const body = JSON.stringify(store, null, 2) + '\n';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

// --stdin: the value is whatever arrives on stdin, minus ONE trailing newline (a
// here-doc or echo adds it; anything else would change the value the person set).
export function readValueStdin() {
  try {
    return fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  } catch {
    throw { errors: [credError('E_INVALID_ARGS', '--stdin', 'pipe the value on stdin, or use --file <f>')], exitCode: 1 };
  }
}

export function readValueFile(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  } catch {
    throw { errors: [credError('E_FILE_NOT_FOUND', '--file <path>', 'pass a file the current user can read')], exitCode: 1 };
  }
}

function checkValue(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw { errors: [credError('E_INVALID_ARGS', 'credential value', 'the value is empty; nothing was stored')], exitCode: 1 };
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
    throw { errors: [credError('E_INVALID_ARGS', 'credential value', `the value is over ${MAX_VALUE_BYTES} bytes; nothing was stored`)], exitCode: 1 };
  }
  if (value.includes('\0')) {
    throw { errors: [credError('E_INVALID_ARGS', 'credential value', 'the value contains a NUL byte; nothing was stored')], exitCode: 1 };
  }
}

// Store `value` under `name`. Names are reported back, values never.
export function setCredential({ rootDir, name, value, replace = false, note = '' }) {
  if (!isValidName(name)) throw { errors: [invalidName(name)], exitCode: 1 };
  checkValue(value);
  const file = storePath(rootDir);
  refuseInsideRuns(file, rootDir);
  const store = readStore(file);
  const existed = Object.hasOwn(store.credentials, name);
  if (existed && !replace) {
    throw { errors: [credError('E_CREDENTIAL_EXISTS', `credential ${name}`, `\`${name}\` already holds a value; pass --replace to overwrite it`)], exitCode: 1 };
  }
  store.credentials[name] = { secret: value, created_at: existed ? store.credentials[name].created_at : new Date().toISOString(), note: String(note ?? '').slice(0, 500) };
  writeStore(file, store);
  return { name, replaced: existed };
}

export function removeCredential({ rootDir, name }) {
  if (!isValidName(name)) throw { errors: [invalidName(name)], exitCode: 1 };
  const file = storePath(rootDir);
  refuseInsideRuns(file, rootDir);
  const store = readStore(file);
  if (!Object.hasOwn(store.credentials, name)) {
    throw { errors: [credError('E_CREDENTIAL_NOT_FOUND', `credential ${name}`, `no credential named \`${name}\` is set on this machine`)], exitCode: 1 };
  }
  delete store.credentials[name];
  writeStore(file, store);
  return { name };
}

// Names + created_at + which flows reference them. Never the value.
export function listCredentials({ rootDir }) {
  const file = storePath(rootDir);
  refuseInsideRuns(file, rootDir);
  const store = readStore(file);
  const refs = flowRefs(rootDir);
  return Object.entries(store.credentials)
    .map(([name, rec]) => ({ name, created_at: String(rec?.created_at ?? ''), refs: refs.get(name) ?? [] }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Every `cred://<name>` in every flow file under `<root>/flows/`, as a map
// name -> flow files (relative to root). A missing flows/ dir means no refs.
export function flowRefs(rootDir) {
  const map = new Map();
  const dir = path.join(rootDir, 'flows');
  if (!fs.existsSync(dir)) return map;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ya?ml)$/i.test(ent.name)) {
        const text = fs.readFileSync(p, 'utf8');
        for (const m of text.matchAll(/cred:\/\/([a-z0-9][a-z0-9_-]{0,63})\b/g)) {
          if (!map.has(m[1])) map.set(m[1], []);
          const rel = path.relative(rootDir, p).split(path.sep).join('/');
          if (!map.get(m[1]).includes(rel)) map.get(m[1]).push(rel);
        }
      }
    }
  };
  walk(dir);
  return map;
}

// The refs a flow names in its node `env`. `env` may be a map of KEY -> value
// (only string values are references; the key goes into the node's environment)
// or a list of "KEY=VALUE" strings. Anything not of the form `cred://<name>` is
// an invalid reference, never a literal: a flow cannot smuggle a value in.
export function flowEnvRefs(doc) {
  const refs = [];
  const errors = [];
  for (const n of doc?.nodes ?? []) {
    const env = n?.env;
    if (env === undefined || env === null) continue;
    const push = (key, value, where) => {
      if (typeof value !== 'string' || !value.startsWith(REF_PREFIX)) {
        errors.push(credError('E_CREDENTIAL_REF_INVALID', where, 'env values are references only: `cred://<name>`; put the value on this machine with `forge credential set`'));
        return;
      }
      const name = value.slice(REF_PREFIX.length);
      if (!isValidName(name)) {
        errors.push(credError('E_CREDENTIAL_REF_INVALID', where, 'a credential reference is `cred://<name>` with name 1-64 chars a-z 0-9 _ -'));
        return;
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key))) {
        errors.push(credError('E_CREDENTIAL_REF_INVALID', where, 'an environment variable name is A-Z a-z 0-9 _ and does not start with a digit'));
        return;
      }
      refs.push({ node: n.id, key: String(key), name });
    };
    const where = (key) => `nodes.${n.id}.env${key === undefined ? '' : `.${key}`}`;
    if (Array.isArray(env)) {
      for (const item of env) {
        const s = String(item ?? '');
        const eq = s.indexOf('=');
        if (eq <= 0) errors.push(credError('E_CREDENTIAL_REF_INVALID', where(), 'each env entry is "KEY=cred://<name>"'));
        else push(s.slice(0, eq), s.slice(eq + 1), where());
      }
    } else if (typeof env === 'object') {
      for (const [k, v] of Object.entries(env)) push(k, v, where(k));
    } else {
      errors.push(credError('E_CREDENTIAL_REF_INVALID', where(), 'env is a map KEY: `cred://<name>` (or a list of "KEY=cred://<name>")'));
    }
  }
  return { refs, errors };
}

// Resolve the refs of one node to the env entries that go into its process.
// A missing name is E_CREDENTIAL_NOT_FOUND: the node is not started, and nothing
// falls back to a same-named variable already in the orchestrator's environment.
export function resolveNodeEnv({ rootDir, doc, stage }) {
  const { refs, errors } = flowEnvRefs(doc);
  const mine = refs.filter((r) => r.node === stage);
  const bad = errors.filter((e) => e.path.startsWith(`nodes.${stage}.env`));
  if (bad.length) return { env: {}, error: bad[0] };
  if (!mine.length) return { env: {}, error: null };
  const file = storePath(rootDir);
  refuseInsideRuns(file, rootDir);
  const store = readStore(file);
  const env = {};
  for (const r of mine) {
    const rec = store.credentials[r.name];
    if (!rec || typeof rec.secret !== 'string' || !rec.secret) {
      return {
        env: {},
        error: credError('E_CREDENTIAL_NOT_FOUND', `cred://${r.name}`, `no credential named \`${r.name}\` is set on this machine; the person who runs this server must run \`forge credential set ${r.name} --stdin\` there, then rerun`),
      };
    }
    env[r.key] = rec.secret;
  }
  return { env, error: null };
}

// Remove the values of every ref from a JSON-able object (task book echoed back,
// Submit, anything written to an event). Refs stay as `cred://<name>`.
export function redactValues(obj, values) {
  const list = (values ?? []).filter((v) => typeof v === 'string' && v.length > 0).sort((a, b) => b.length - a.length);
  if (!list.length) return obj;
  const walk = (v) => {
    if (typeof v === 'string') {
      let s = v;
      for (const secret of list) if (s.includes(secret)) s = s.split(secret).join('[masked]');
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return walk(obj);
}
