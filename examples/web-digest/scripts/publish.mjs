// publish：把 digest 写成一页静态 HTML（<项目根>/<out_dir>/index.html）。
//   输入 FORGE_SCRIPT_INPUTS = { digest, out_dir }；输出 page.json = { path, count }
//   digest = { title, items: [{ title, url }] }（blocks/digest/schema.json，#50）
import fs from 'node:fs';
import path from 'node:path';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const outDir = String(input.out_dir ?? 'site-web-digest');
if (path.isAbsolute(outDir) || outDir.split(/[\\/]/).includes('..')) {
  console.error(`publish: out_dir must be a relative path inside the project, got ${JSON.stringify(outDir)}`);
  process.exit(2);
}
const digest = input.digest;
if (!digest || typeof digest !== 'object' || !Array.isArray(digest.items)) {
  console.error('publish: `digest` must be the digest node\'s { title, items }');
  process.exit(2);
}
const root = process.env.FORGE_ROOT ? path.resolve(process.env.FORGE_ROOT) : path.resolve(process.env.FORGE_NODE_DIR ?? process.cwd(), '..', '..', '..', '..', '..');
const target = path.resolve(root, outDir, 'index.html');
if (!target.startsWith(root + path.sep)) {
  console.error('publish: out_dir escapes the project');
  process.exit(2);
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const title = String(digest.title ?? '网站摘要');
// #50: every item links to its original page ({title, url}); a missing link or title
// is refused by name, never published as an empty row.
const broken = digest.items
  .map((i, n) => (!i || typeof i !== 'object' ? { n, field: '(item)' } : typeof i.title !== 'string' || !i.title.trim() ? { n, field: 'title' } : typeof i.url !== 'string' || !/^https?:\/\//i.test(i.url) ? { n, field: 'url' } : null))
  .filter(Boolean);
if (broken.length) {
  console.error(`publish: every item needs a title and an http(s) url — ${broken.map((b) => `items[${b.n}].${b.field}`).join(', ')}`);
  process.exit(2);
}
const list = digest.items.map((i) => `      <li><a href="${esc(i.url)}">${esc(i.title)}</a></li>`).join('\n');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem}</style></head>
<body>
  <h1>${esc(title)}</h1>
  <ol>
${list}
  </ol>
</body>
</html>
`);
fs.writeFileSync('page.json', JSON.stringify({ path: path.join(outDir, 'index.html'), count: digest.items.length, title }, null, 2));
console.log(`publish: ${path.join(outDir, 'index.html')} (${digest.items.length} item(s))`);
