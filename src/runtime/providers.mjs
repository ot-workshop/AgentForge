// #70 (shangxinha 2026-12-08): a node's own model provider, stored on THIS machine only.
//
//   .forge/credentials/<node id>.json   (0600) — { executor, model?, base_url, auth, key }
//
// `auth` is `x-api-key` (the key goes to ANTHROPIC_API_KEY / codex api_key) or
// `bearer` (ANTHROPIC_AUTH_TOKEN / codex auth_token). A file written by an older
// build (`auth_token` / `api_key` fields) is still read, as the same two shapes.
//
// The file never enters flows/, an event, a log line or the records page: the canvas can
// say 「已配置」 and change or clear it, never read it back. Only the three pre-supported
// CLIs may use one (claude-code, codex, opencode) — a provider is an address for one of
// them, not a way to run another program.
import fs from 'node:fs';
import path from 'node:path';

export const PROVIDER_EXECUTORS = ['claude-code', 'codex', 'opencode'];
export const PROVIDER_AUTH = ['x-api-key', 'bearer'];
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BASE_URL = /^https?:\/\/\S+$/;

export function providerDir(rootDir) {
  const dir = path.join(rootDir, '.forge', 'credentials');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function providerFile(rootDir, nodeId) {
  if (!NODE_ID.test(String(nodeId ?? ''))) throw new Error('a node id is 1-64 of [A-Za-z0-9._-] starting with a letter or digit');
  return path.join(providerDir(rootDir), `${nodeId}.json`);
}

// The stored record, reduced to the two auth shapes (never handed to a client).
function record(rootDir, nodeId) {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(providerFile(rootDir, nodeId), 'utf8'));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const out = {};
  if (typeof j.base_url === 'string' && j.base_url) out.base_url = j.base_url;
  if (typeof j.executor === 'string' && j.executor) out.executor = j.executor;
  if (typeof j.model === 'string' && j.model) out.model = j.model;
  // the current shape: one key plus the auth it goes in
  const direct = typeof j.key === 'string' && j.key ? j.key : null;
  if (direct) { out.key = direct; out.auth = j.auth === 'bearer' ? 'bearer' : 'x-api-key'; }
  // an older build's shape: `api_key` / `auth_token`
  else if (typeof j.api_key === 'string' && j.api_key) { out.auth = 'x-api-key'; out.key = j.api_key; }
  else if (typeof j.auth_token === 'string' && j.auth_token) { out.auth = 'bearer'; out.key = j.auth_token; }
  return Object.keys(out).length ? out : null;
}

// Only what the canvas may see: whether one exists, for which executor and model, its
// address, and which auth it uses — never the key.
export function providerStatus(rootDir, nodeId) {
  const r = record(rootDir, nodeId);
  if (!r) return { configured: false };
  return {
    configured: true,
    ...(r.executor ? { executor: r.executor } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.base_url ? { base_url: r.base_url } : {}),
    auth: r.auth ?? 'none',
  };
}

// The full record, for the run only (never to a client, never into an event).
export function readProvider(rootDir, nodeId) {
  return record(rootDir, nodeId);
}

// `input` is the canvas's POST body: { executor, model?, base_url?, auth?, key? }.
// executor must be one of the three; auth is x-api-key | bearer and needs a key.
// The file holds nothing a status answer would not already show, except the key.
export function writeProvider(rootDir, nodeId, input) {
  const bad = (what) => { throw new Error(what); };
  const { executor, model, base_url: baseUrl, auth, key } = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (!PROVIDER_EXECUTORS.includes(executor)) bad(`executor must be one of ${PROVIDER_EXECUTORS.join(' | ')}`);
  const text = (v) => typeof v === 'string' && v.trim() && !/[\r\n]/.test(v);
  if (model !== undefined && model !== '' && !text(model)) bad('model is one non-empty line (or left out)');
  if (baseUrl !== undefined && baseUrl !== '' && (typeof baseUrl !== 'string' || !BASE_URL.test(baseUrl))) bad('base_url is an http(s) address');
  if (!key || !text(key)) bad('key is one non-empty line');
  if (!PROVIDER_AUTH.includes(auth)) bad('auth is x-api-key or bearer');
  if (!baseUrl) bad('base_url is the endpoint the key is sent to (http(s))');
  const body = JSON.stringify({ executor, model: model || null, base_url: baseUrl || null, auth, key }, null, 2) + '\n';
  const file = providerFile(rootDir, nodeId);
  // 0600 from the first byte, then an atomic replace that keeps the mode
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ }
    throw e;
  }
  return providerStatus(rootDir, nodeId);
}

export function clearProvider(rootDir, nodeId) {
  try { fs.rmSync(providerFile(rootDir, nodeId), { force: true }); } catch { /* already gone */ }
  return { configured: false };
}

// Every node id that has a file (the run masks these keys out of anything it prints).
export function providerNodeIds(rootDir) {
  try {
    return fs.readdirSync(path.join(rootDir, '.forge', 'credentials'))
      .filter((f) => f.endsWith('.json') && NODE_ID.test(f.slice(0, -5)))
      .map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

// What a run of `executor` gets for this node. A provider is written for ONE
// executor: a run of another one ignores the file rather than send its key to an
// address it was not meant for.
//   claude-code  ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN (bearer) / ANTHROPIC_API_KEY
//   codex        a temporary CODEX_HOME (under .forge/, removed when the step ends)
//   opencode     needs a config file, not an environment switch (#70: not injected
//                yet — the run says so on the node's record rather than pretend)
// The caller decides how `env` reaches the runtime and how the key is masked.
export function providerLaunch(rootDir, nodeId, executor) {
  if (!PROVIDER_EXECUTORS.includes(executor)) return null;
  const p = readProvider(rootDir, nodeId);
  if (!p) return null;
  const key = p.key ?? null;
  if (p.executor && p.executor !== executor) return { mismatch: p.executor, provider: null, key: null, model: null, cleanup: null };
  if (executor === 'claude-code') {
    const env = {};
    if (p.base_url) env.ANTHROPIC_BASE_URL = p.base_url;
    if (p.key) {
      if (p.auth === 'bearer') env.ANTHROPIC_AUTH_TOKEN = p.key;
      else env.ANTHROPIC_API_KEY = p.key;
    }
    return { provider: Object.keys(env).length ? env : null, key, model: p.model ?? null, cleanup: null };
  }
  if (executor === 'codex') {
    const home = fs.mkdtempSync(path.join(providerDir(rootDir), `codex-home-${nodeId}-`));
    const cleanup = () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* gone */ } };
    try {
      fs.chmodSync(home, 0o700);
      const toml = [
        `# node ${nodeId}'s provider (this machine only; removed when the step ends)`,
        ...(p.base_url ? [`base_url = ${JSON.stringify(p.base_url)}`] : []),
        ...(p.key ? [`${p.auth === 'bearer' ? 'auth_token' : 'api_key'} = ${JSON.stringify(p.key)}`] : []),
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(home, 'config.toml'), toml, { mode: 0o600 });
    } catch (e) {
      // #72: a home made but not finished (a write error) leaves nothing behind.
      cleanup();
      throw e;
    }
    return { provider: { CODEX_HOME: home }, key, model: p.model ?? null, cleanup };
  }
  return { provider: null, key, model: p.model ?? null, cleanup: null, unsupported: executor };
}
