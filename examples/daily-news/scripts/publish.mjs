// publish: 把摘要写成一页静态 HTML：<PROJECT>/<out_dir>/index.html（默认 site/index.html）。
// 输入：FORGE_SCRIPT_INPUTS = { digest, title, out_dir }；输出：page.json = { path, count, date }。
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './project-root.mjs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
if (!input.digest || !Array.isArray(input.digest.items)) {
  console.error('publish: `digest` must be the digest output');
  process.exit(2);
}
const title = String(input.title ?? '每日新闻');
const outDir = String(input.out_dir ?? 'site');
if (path.isAbsolute(outDir) || outDir.split(/[\\/]/).includes('..')) {
  console.error(`publish: out_dir must be a relative path inside the project, got ${JSON.stringify(outDir)}`);
  process.exit(2);
}
const root = projectRoot();
const target = path.resolve(root, outDir, 'index.html');
if (!target.startsWith(root + path.sep)) {
  console.error('publish: out_dir escapes the project');
  process.exit(2);
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const { date, items } = input.digest;
const list = items.map((i) => (i.link
  ? `      <li><a href="${esc(i.link)}">${esc(i.title)}</a></li>`
  : `      <li>${esc(i.title)}</li>`)).join('\n');
const html = `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8">
  <title>${esc(title)} · ${esc(date)}</title>
  <style>body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem}li{margin:.4rem 0}</style>
</head>
<body>
  <h1>${esc(title)}</h1>
  <p>${esc(date)} · ${items.length} 条</p>
  <ol>
${list}
  </ol>
</body>
</html>
`;
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, html);
fs.writeFileSync('page.json', JSON.stringify({ path: path.join(outDir, 'index.html'), count: items.length, date }, null, 2));
console.log(`publish: ${path.join(outDir, 'index.html')} (${items.length} item(s))`);
