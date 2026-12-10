// #84: the animal samples' own acceptance — the page a drawing step left behind shows
// its picture BY ITSELF: an inline <svg> with something drawn in it (or an inline
// `data:` image), and nothing it points at beside itself. Reads the node's
// `page` (a path relative to the node's working directory) and writes check.json.
import fs from 'node:fs';
import path from 'node:path';

// run in this node's own directory; the flow's `with: {page: …}` is FORGE_SCRIPT_INPUTS
// (one JSON object). The drawing node's page is relative to THAT node's directory:
// `.forge/runs/<run>/node/draw@1/`.
const cwd = process.cwd();
const runDir = path.resolve(cwd, '..', '..');
let inputs = {};
try { inputs = JSON.parse(process.env.FORGE_SCRIPT_INPUTS ?? '{}'); } catch { inputs = {}; }
const page = typeof inputs.page === 'string' ? inputs.page : '';
const file = page ? path.resolve(runDir, 'node', 'draw@1', page) : null;
const problems = [];
let html = '';
if (!page) problems.push('PAGE is empty: the flow must pass the drawn page ({{draw.page}})');
else if (!file.startsWith(path.resolve(runDir, 'node', 'draw@1') + path.sep)) problems.push(`page ${page} is outside the drawing node's directory`);
else {
  try { html = fs.readFileSync(file, 'utf8'); } catch { problems.push(`page ${page} does not exist (looked in node/draw@1/)`); }
}
if (html) {
  const svg = /<svg\b[^>]*>([\s\S]*?)<\/svg>/i.exec(html);
  const drawn = svg && /<(path|circle|ellipse|rect|line|polyline|polygon|text|use|image|g)\b/i.test(svg[1]);
  const dataImg = /src\s*=\s*["']data:image\//i.test(html);
  if (!drawn && !dataImg) problems.push('the page shows no picture of its own: inline an <svg> with shapes (or an <img src="data:...">)');
  if (!page.toLowerCase().endsWith('.html')) problems.push(`the page is a .html file (got ${page})`);
}
fs.writeFileSync(path.join(cwd, 'check.json'), JSON.stringify({ ok: problems.length === 0, page, problems }) + '\n');
if (problems.length) process.stderr.write(problems.join('; ') + '\n');
process.exit(problems.length ? 1 : 0);
