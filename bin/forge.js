#!/usr/bin/env node
import { main } from '../src/cli.js';
// A command that throws its own `{errors, exitCode}` (a refusal) prints the usual
// error line and exits with that code, exactly as before; an internal error keeps
// the A5.8 crash path (exit 2, one line).
let code;
try {
  code = await main();
} catch (e) {
  if (e && Array.isArray(e.errors)) {
    for (const x of e.errors) process.stderr.write(`${x.code}: ${x.path || ''}${x.fix?.action ? ` — ${x.fix.action}` : ''}\n`);
    code = e.exitCode ?? 1;
  } else {
    process.stderr.write(`forge: internal error: ${e && e.message ? e.message : e}\n`);
    code = 2;
  }
}
if (code !== null) process.exitCode = code;
