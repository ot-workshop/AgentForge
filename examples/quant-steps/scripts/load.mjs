// load：读入原始 CSV。不做任何清洗，只数「原始行数」并把每行原样交出去。
//   输入 FORGE_SCRIPT_INPUTS = { file }（相对项目的路径）；输出 raw.json
//   raw.json = { file, raw_rows, header, rows: [{ line, text }] }
//   raw_rows 不含表头、含空行——它是「读入」这一步的口径，清洗前后可以直接对比。
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './project-root.mjs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
if (typeof input.file !== 'string' || !input.file) {
  console.error('load: `file` must be the CSV path inside the project (e.g. examples/quant-steps/data/prices.csv)');
  process.exit(2);
}
// the path is relative to the project (FORGE_ROOT when `forge run` sets it), not to the
// node directory the script runs in
const file = path.isAbsolute(input.file) ? input.file : path.resolve(projectRoot(), input.file);
let text;
try {
  text = fs.readFileSync(file, 'utf8');
} catch (e) {
  console.error(`load: cannot read ${input.file} (${file}): ${e.code ?? e.message}`);
  process.exit(2);
}
const lines = text.replace(/\r\n/g, '\n').split('\n');
const header = (lines[0] ?? '').trim();
// a trailing newline is not a row; every other line (blank ones included) is
const body = lines.slice(1);
while (body.length && body[body.length - 1] === '') body.pop();
const rows = body.map((line, i) => ({ line: i + 2, text: line }));
const out = { file: input.file, raw_rows: rows.length, header, rows };
fs.writeFileSync('raw.json', JSON.stringify(out, null, 2));
console.log(`load: ${rows.length} raw rows from ${input.file} (header: ${header || '(none)'})`);
