// #59/#54: a real browser for the tests that need one, or a stated skip.
//
// The repository does not bundle Chromium. `AF_HEADLESS=<path>` names one (a
// chrome/chromium binary); when it is unset or missing, `browserOrNull()` returns
// null with the reason and the calling test skips with that reason in its name.
// `AF_HEADLESS_LIB` (prepended to LD_LIBRARY_PATH) and `AF_HEADLESS_FONTS` (a
// fontconfig file) cover a machine whose chromium needs them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// AF_HEADLESS wins; without it a chrome/chromium on PATH is found the same way a
// person would. Neither is bundled.
export function browserOrNull(env = process.env) {
  const onPath = () => {
    for (const c of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
      for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
        const p = path.join(dir, c);
        try { if (fs.statSync(p).isFile() && (fs.statSync(p).mode & 0o111)) return p; } catch { /* next */ }
      }
    }
    return null;
  };
  const named = env.AF_HEADLESS ? String(env.AF_HEADLESS) : onPath();
  if (!named) return { bin: null, reason: 'no browser: set AF_HEADLESS=<path to chrome/chromium> (or put one on PATH)' };
  if (!fs.existsSync(named) || !(fs.statSync(named).mode & 0o111)) return { bin: null, reason: `AF_HEADLESS=${named} is not an executable` };
  return {
    bin: named,
    reason: null,
    env: {
      ...env,
      ...(env.AF_HEADLESS_LIB ? { LD_LIBRARY_PATH: [env.AF_HEADLESS_LIB, env.LD_LIBRARY_PATH].filter(Boolean).join(':') } : {}),
      ...(env.AF_HEADLESS_FONTS ? { FONTCONFIG_FILE: env.AF_HEADLESS_FONTS } : {}),
    },
  };
}

// Start a headless browser with a debugging port and hand back { port, close }.
export async function launch(browser) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-headless-'));
  const port = 20000 + Math.floor(Math.random() * 30000);
  const child = spawn(browser.bin, ['--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(dir, 'ud')}`, 'about:blank'], {
    env: browser.env ?? process.env,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  child.unref();
  const close = () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return { port, close };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  close();
  throw new Error(`the browser did not open its debugging port ${port}`);
}

// Drive the only page: navigate, wait for `document.readyState === complete`, then
// run one expression (awaiting a Promise result) and return its value.
export async function runInPage(port, url, expression, { settleMs = 2000, readyMs = 20000, viewport = null } = {}) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page') ?? list[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const errors = [];
  // 员工一号 2026-12-03: a page that pins the renderer (the canvas page does on this
  // headless build) never answers an evaluate; without a deadline the test hangs
  // until the runner's own timeout. Every call gets one, and the error says which.
  const send = (method, params = {}, timeoutMs = 10000) => new Promise((resolve) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); resolve({ TIMEOUT: true, method }); }, timeoutMs);
    pending.set(i, (v) => { clearTimeout(t); resolve(v); });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text);
  };
  await new Promise((r) => { ws.onopen = r; });
  try {
    await send('Runtime.enable');
    await send('Page.enable');
    // #95: a layout check needs a window size of its own (the headless default is small)
    if (viewport) await send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false });
    const nav = await send('Page.navigate', { url }, 15000);
    if (nav.TIMEOUT) throw new Error(`the page did not answer Page.navigate within 15 s: ${url}`);
    const deadline = Date.now() + readyMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const st = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, 5000);
      if (st.TIMEOUT) throw new Error(`the page stopped answering (the renderer is stuck) within ${readyMs} ms: ${url}`);
      if (st.result?.result?.value === 'complete') break;
    }
    await new Promise((r) => setTimeout(r, settleMs));
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 15000);
    return { value: r.result?.result?.value ?? null, exception: r.result?.exceptionDetails?.exception?.description ?? null, errors };
  } finally {
    ws.close();
  }
}
