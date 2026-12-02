// extract：按方案从页面里抽字段（不引第三方包的一个小 HTML/XML 读取器）。
//   输入 FORGE_SCRIPT_INPUTS = { pages, plan }
//   输出 items.json = [{title, url, heat?, time?}]（字段是 plan.fields 的子集）
import fs from 'node:fs';
import { planKind } from './plan-rules.mjs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const plan = input.plan || {};
const pages = Array.isArray(input.pages) ? input.pages : [];
const kind = planKind(plan);
const fields = Array.isArray(plan.fields) && plan.fields.length ? plan.fields : ['title', 'url'];

const decode = (s) => String(s ?? '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&').trim();
const stripTags = (s) => decode(String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '));
const tag = (xml, name) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return m ? m[1] : '';
};
const all = (xml, name) => [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'gi'))].map((m) => m[1]);
const hrefOf = (chunk) => {
  const m = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(chunk) || /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(chunk);
  return m ? decode(m[1]) : '';
};
const numberIn = (s) => {
  const m = /(-?\d+(?:\.\d+)?)\s*(万|w|k|千)?/i.exec(String(s ?? '').replace(/,/g, ''));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || '').toLowerCase();
  return unit === '万' || unit === 'w' ? n * 10000 : unit === 'k' || unit === '千' ? n * 1000 : n;
};

function fromFeed(body) {
  const entries = all(body, 'item');
  const nodes = entries.length ? entries : all(body, 'entry');
  return nodes.map((e) => ({ title: stripTags(tag(e, 'title')), url: hrefOf(e), time: stripTags(tag(e, 'pubDate') || tag(e, 'updated') || tag(e, 'published')) }));
}

// A tiny selector reader: tag, .class, #id and one descendant part (`ul.items li`).
// Anything fancier is refused rather than guessed.
function selectAll(html, selector) {
  const last = String(selector).split(/\s+/).pop().replace(/^>/, '');
  const m = /^([a-z0-9]*)(?:\.([A-Za-z0-9_-]+))?(?:#([A-Za-z0-9_-]+))?$/i.exec(last);
  if (!m) return null;
  const [, tagName, cls, id] = m;
  const re = new RegExp(`<${tagName || '[a-z][a-z0-9-]*'}\\b([^>]*)>([\\s\\S]*?)</${tagName || '[a-z][a-z0-9-]*'}>`, 'gi');
  const out = [];
  for (const mm of html.matchAll(re)) {
    const attrs = mm[1] || '';
    if (cls && !new RegExp(`class\\s*=\\s*["'][^"']*\\b${cls}\\b[^"']*["']`, 'i').test(attrs)) continue;
    if (id && !new RegExp(`id\\s*=\\s*["']${id}["']`, 'i').test(attrs)) continue;
    out.push(mm[2]);
  }
  return out;
}

function fromListPage(body, itemSelector) {
  const chunks = selectAll(body, itemSelector);
  if (!chunks) throw new Error(`unsupported selector ${JSON.stringify(itemSelector)} (tag, .class, #id and a descendant part)`);
  return chunks.map((chunk) => {
    const title = stripTags(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(chunk)?.[1] ?? /<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)?.[1] ?? chunk);
    const heatText = /\b(?:heat|hot|count)\b[^>]*>([^<]*)</i.exec(chunk)?.[1] ?? '';
    return { title, url: hrefOf(chunk), heat: numberIn(heatText), time: stripTags(/<time\b[^>]*>([\s\S]*?)<\/time>/i.exec(chunk)?.[1] ?? '') };
  });
}

let items = [];
try {
  for (const p of pages) {
    const got = kind === 'feed' ? fromFeed(p.body ?? '') : fromListPage(p.body ?? '', plan.item_selector);
    for (const it of got) {
      const row = {};
      for (const f of fields) {
        if (f === 'title') row.title = it.title;
        if (f === 'url') row.url = it.url;
        if (f === 'heat') row.heat = it.heat ?? null;
        if (f === 'time') row.time = it.time ?? '';
      }
      items.push(row);
    }
  }
} catch (e) {
  console.error(`extract: ${e.message}`);
  process.exit(1);
}
fs.writeFileSync('items.json', JSON.stringify(items, null, 2));
console.log(`extract: ${items.length} item(s) via ${kind}`);
