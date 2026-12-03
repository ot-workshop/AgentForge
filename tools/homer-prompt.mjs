#!/usr/bin/env node
// #流水线:#58 (AG-1): keep the butler's context current with this version.
//
//   node tools/homer-prompt.mjs [--root <dir>] [--check]
//
// The text is generated from README.md and docs/*.md headings (src/homer.js
// homerContextDoc); `--check` exits 1 when prompts/homer-context.md differs from it,
// so a docs change that forgets to regenerate fails the tests. Without --check the
// file is written.
import fs from 'node:fs';
import path from 'node:path';
import { homerContextDoc, HOMER_CONTEXT_DOC } from '../src/homer.js';

const args = process.argv.slice(2);
const rootAt = args.indexOf('--root');
const root = path.resolve(rootAt >= 0 ? args[rootAt + 1] : new URL('..', import.meta.url).pathname);
const check = args.includes('--check');
const want = homerContextDoc(root);
const file = path.join(root, HOMER_CONTEXT_DOC);
const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
if (check) {
  if (have === want) { process.stdout.write(`${HOMER_CONTEXT_DOC} is current\n`); process.exit(0); }
  process.stderr.write(`${HOMER_CONTEXT_DOC} is stale: run node tools/homer-prompt.mjs\n`);
  process.exit(1);
}
fs.writeFileSync(file, want);
process.stdout.write(`wrote ${HOMER_CONTEXT_DOC} (${want.split('\n').length - 1} lines)\n`);
