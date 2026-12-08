// #70 (shangxinha 2026-12-08): which of the pre-supported CLIs this machine has, and
// which models each can be asked for. Only the three executors the validator knows
// (plus the harness name `fake`) — a user cannot register another program here.
//
//   --version                 every executor (8 s, the same probe a run uses)
//   opencode models           opencode's own list (measured working on this machine)
//
// claude / codex have no reliable "list models" command: their models are typed in
// by hand, and the canvas shows the local `~/.claude/settings.json` mapping
// (e.g. `free-model[1m]`) as a hint. Nothing here reads a credential.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const EXECUTOR_BINARIES = { opencode: 'opencode', 'claude-code': 'claude', codex: 'codex' };
const PROBE_MS = 8000;

function runProbe(binary, args, cwd, env) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    let p;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    try {
      p = spawn(binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return done({ ok: false, detail: e.code ?? e.message });
    }
    const t = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch { /* already gone */ }
      done({ ok: false, detail: `no answer in ${PROBE_MS / 1000} s` });
    }, PROBE_MS);
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (err += c));
    p.on('error', (e) => {
      clearTimeout(t);
      // spawn reports ENOENT here: the binary is not installed (or not on PATH)
      done({ ok: false, detail: e.code === 'ENOENT' ? 'not installed (not on PATH)' : (e.code ?? e.message) });
    });
    p.on('close', (code, signal) => {
      clearTimeout(t);
      if (signal) return done({ ok: false, detail: `killed by ${signal}` });
      done({ ok: true, code, stdout: out, stderr: err });
    });
  });
}

// The model names a local `~/.claude/settings.json` maps (keys of `model` and
// `env.ANTHROPIC_MODEL`-style entries), as plain strings — a hint for typing one in.
export function localClaudeModels(home = os.homedir()) {
  const out = new Set();
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    if (j && typeof j.model === 'object') for (const k of Object.keys(j.model)) out.add(k);
    if (j && typeof j.env === 'object') {
      for (const [k, v] of Object.entries(j.env)) if (/^ANTHROPIC_MODEL[^A-Z_]*$/i.test(k) && typeof v === 'string' && v) out.add(v);
    }
  } catch { /* no settings file, or not JSON: no hint */ }
  return [...out].sort();
}

// `opencode models` prints one model per line (`opencode/<name>`); banners and blank
// lines are dropped. Only a successful exit counts as a list.
export function parseOpencodeModels(stdout) {
  const out = [];
  for (const line of String(stdout ?? '').split('\n')) {
    const m = /^\s*([A-Za-z0-9][^\s]*\/[^\s]+)\s*$/.exec(line);
    if (m && /^opencode\//.test(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// One answer per executor: `{executor, binary, detected, version?, models?, modelsSource?, error?}`.
// `paths` overrides where each binary is (`{opencode, 'claude-code', codex}`) — tests
// point them at a script; `env` and `cwd` go to every probe.
export async function detectRuntimes({ paths = {}, env = { ...process.env, NO_COLOR: '1' }, cwd = os.tmpdir(), home = os.homedir() } = {}) {
  const out = {};
  await Promise.all(Object.entries(EXECUTOR_BINARIES).map(async ([executor, fallback]) => {
    const binary = paths[executor] || fallback;
    const v = await runProbe(binary, ['--version'], cwd, env);
    const first = (v.stdout ?? '').trim().split('\n')[0].trim();
    const base = { executor, binary, detected: v.ok && v.code === 0 && Boolean(first) };
    if (!base.detected) {
      out[executor] = { ...base, error: v.ok ? (v.code !== 0 ? `--version exited ${v.code}` : 'no version printed') : v.detail };
      return;
    }
    out[executor] = { ...base, version: first };
    if (executor === 'opencode') {
      const m = await runProbe(binary, ['models'], cwd, env);
      const models = m.ok && m.code === 0 ? parseOpencodeModels(m.stdout) : [];
      out[executor] = { ...out[executor], models, modelsSource: `opencode models (${models.length})` };
    } else {
      out[executor] = { ...out[executor], models: null, modelsHint: 'hand-typed only', ...(executor === 'claude-code' ? { localModels: localClaudeModels(home) } : {}) };
    }
  }));
  return out;
}
