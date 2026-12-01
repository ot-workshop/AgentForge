// fetch: 读一个 RSS 2.0 / RSS 1.0(RDF) / Atom feed（文件或 http(s)），只留标题、链接、发布时间。
// 输入：环境变量 FORGE_SCRIPT_INPUTS = {"source": "<feed 地址>"}——由 flow 的
//   with: source: "{{params.source}}" 把 --param 的值交进来；也接受命令第一个参数。
// 输出：items.json = [{title, link, published}]，fetched_at.json = 抓取时间。
// 失败（读不到 / HTTP 错误 / 格式不认识）→ 非 0 退出，不写 items.json；编排器把节点判失败。
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './project-root.mjs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const source = process.argv[2] ?? input.source;
if (typeof source !== 'string' || !source.trim()) {
  console.error('fetch: `source` is required (a local file path or http(s) URL)');
  process.exit(2);
}

async function readSource(src) {
  if (/^https?:\/\//i.test(src)) {
    const res = await fetch(src, { headers: { accept: 'application/rss+xml, application/atom+xml, application/json;q=0.9, application/xml;q=0.8, */*;q=0.5' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${src}`);
    return await res.text();
  }
  // 相对路径按项目根解析：命令行给的就是仓库根的相对路径（见 README）。
  const file = path.isAbsolute(src) ? src : path.resolve(projectRoot(), src);
  return fs.readFileSync(file, 'utf8');
}

function decode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
    .trim();
}
const tag = (xml, name) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return m ? decode(m[1]) : '';
};
const all = (xml, name) => [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'gi'))].map((m) => m[1]);
const linkOf = (xml) => {
  const plain = tag(xml, 'link');
  if (plain) return plain;
  const m = /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(xml);
  return m ? decode(m[1]) : '';
};

function parseFeed(text) {
  const entries = all(text, 'item');
  if (entries.length) {
    return entries.map((e) => ({ title: tag(e, 'title'), link: linkOf(e), published: tag(e, 'pubDate') }));
  }
  // RSS 1.0 wraps items in RDF; Atom uses <entry>.
  const atoms = all(text, 'entry');
  if (atoms.length) {
    return atoms.map((e) => ({ title: tag(e, 'title'), link: linkOf(e), published: tag(e, 'updated') || tag(e, 'published') }));
  }
  throw new Error('no <item> or <entry> in the feed');
}

let text;
try {
  text = await readSource(source);
} catch (e) {
  console.error(`fetch: ${e.message}`);
  process.exit(1);
}
let items;
try {
  items = parseFeed(text).filter((i) => i.title);
} catch (e) {
  console.error(`fetch: ${e.message}`);
  process.exit(1);
}
fs.writeFileSync('items.json', JSON.stringify(items, null, 2));
fs.writeFileSync('fetched_at.json', JSON.stringify(new Date().toISOString()));
console.log(`fetch: ${items.length} item(s) from ${source}`);
