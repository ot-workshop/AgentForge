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

// A tiny selector reader (#流水线:#37): each part is `tag`, `.class`, `#id`, any of
// them combined (`tr.athing`, `li.item.hot`, `article#main`), and a selector may be
// several parts separated by spaces (`ul.items li` — the last part selects the item
// chunk). Classes in an attribute are split on whitespace, so `class="athing
// submission"` really matches `.submission` (it did not before: a whole-token regex
// against the raw attribute failed on the space inside the quotes).
// Anything fancier (combinators other than the descendant space, attributes,
// pseudo-classes) is refused rather than guessed.
const PART_RE = /^([a-z][a-z0-9-]*)?((?:\.[A-Za-z0-9_-]+)*)(?:#([A-Za-z0-9_-]+))?$/i;
function classList(attrs) {
  const m = /\bclass\s*=\s*["']([^"']*)["']/i.exec(attrs);
  return m ? m[1].split(/\s+/).filter(Boolean) : [];
}
function selectAll(html, selector) {
  const parts = String(selector).trim().split(/\s+/).map((x) => x.replace(/^>/, ''));
  const last = parts[parts.length - 1];
  const m = PART_RE.exec(last);
  if (!m) return null;
  const tagName = m[1] || '';
  const classes = (m[2] || '').split('.').filter(Boolean);
  const id = m[3] || '';
  // An end tag need not be the very first `</tag>` after the start tag (nested
  // elements of the same tag would end it early). Walk start/end tags with a depth
  // counter: the chunk is the outer element's whole content, end positions only.
  // The attribute part must use `[^>]*`, not `[^>]*?`: a lazy pattern wedged before
  // the optional self-closing `/` backtracks to an EMPTY attribute match, so
  // `<tr class="athing">` looked like a bare `<tr>` (real pages, 2026-12-03). No
  // `\\b` after the tag name either — `h1`/`h2` end in a digit.
  // The name group is lazy (`+?`): with a greedy `*` a selector like `t` would eat
  // `tr`, `td`, `title` too (`<title>` started as a `<t>`).
  const tagRe = new RegExp(`<(/?)(${tagName ? tagName : '[a-z][a-z0-9-]*' + '?'})(?=[\\s/>])([^>]*)(/?)>`, 'gi');
  // HTML lets a cell/bil start tag close an open sibling of the same kind:
  // `<tr>` closes an open `<tr>`, `<td>/<th>` close `<td>/<th>`, `<li>` closes `<li>`,
  // `<p>` closes `<p>`. Real pages rely on it (`<tr class="athing">` right after a
  // `<tr>` that has no `</tr>`), so the walk treats it as an implicit close.
  const IMPLICIT = { tr: ['tr'], td: ['td', 'th'], th: ['td', 'th'], li: ['li'], p: ['p'], option: ['option'], dt: ['dt', 'dd'], dd: ['dt', 'dd'] };
  const TABLE = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup']);
  const tagOf = (attrs) => (/^[a-z][a-z0-9-]*/i.exec(String(attrs).trim()) || [''])[0].toLowerCase();
  const out = [];
  let pending = null; // { attrs, start, depth }
  for (const mm of html.matchAll(tagRe)) {
    const closing = mm[1] === '/';
    const selfClose = mm[4] === '/';
    if (!closing) {
      const name = (mm[2] || '').toLowerCase();
      // a table child (`tr`/`td`/`tbody`…) implicitly closes an open table child of a
      // previous row — the row's last cell often has no `</td>` before `</tr>`
      if (pending && !selfClose && TABLE.has(name) && TABLE.has(tagOf(pending.attrs))) pending = null;
      if (pending && !selfClose && IMPLICIT[name]?.includes(tagOf(pending.attrs))) pending = null; // see IMPLICIT
      if (!pending) pending = { attrs: name + ' ' + mm[3].replace(/\/$/, ''), start: mm.index + mm[0].length, depth: 1 };
      else pending.depth += 1;
      if (selfClose && pending) pending.depth -= 1;
      continue;
    }
    if (!pending) continue;
    pending.depth -= 1;
    if (pending.depth > 0) continue;
    const attrs = pending.attrs;
    const chunk = html.slice(pending.start, mm.index);
    const from = pending.start;
    pending = null;
    const cl = classList(attrs);
    if (classes.some((c) => !cl.includes(c))) continue;
    if (id && !new RegExp(`\\bid\\s*=\\s*["']${id}["']`, 'i').test(attrs)) continue;
    // an ancestor part, when given: the chunk must sit inside an element of that
    // part's tag (class/id on ancestors are not checked — say so in README)
    if (parts.length > 1) {
      const anc = PART_RE.exec(parts[0]);
      // Skip the `<?xml` declaration: a naive `<p` test matches its "(p".
      if (anc && anc[1] && !new RegExp(`<${anc[1]}(?=[\\\\s/>])`, 'i').test(html.slice(0, from).replace(/<\\?xml[^>]*>/i, ''))) continue;
    }
    out.push(chunk);
  }
  return out;
}

// A link as an absolute address: absolute stays, `/x` gets the page's origin, a bare
// `x` too. Anything else (`#`, `javascript:`) is not a link we publish. The old
// version kept hrefs verbatim, so a relative `/news/a` or a `vote?id=…` relative to
// the page leaked into the digest and could never be opened.
function absoluteUrl(href, pageUrl) {
  const raw = String(href ?? '').trim();
  if (!raw || raw.startsWith('#')) return '';
  try {
    const u = new URL(raw, pageUrl || undefined);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
}
// The address of the page this chunk came from (the first one fetched).
function fromListPage(body, itemSelector, pageUrl = '') {
  const chunks = selectAll(body, itemSelector);
  if (!chunks) throw new Error(`unsupported selector ${JSON.stringify(itemSelector)} (tag, .class, #id and a descendant part)`);
  return chunks.map((chunk) => {
    // The item's own title: a heading, else the anchor inside the item's title cell,
    // else its first real anchor. The voting widget's `vote?…` link is never it.
    const titleAnchor = /\.titleline\b[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(chunk);
    const anyAnchor = titleAnchor ?? /<a\b([^>]*\bhref\s*=\s*["'](?![#]|vote\?|from\?|item\?|user\?)[^"']*["'][^>]*)>([\s\S]*?)<\/a>/i.exec(chunk);
    const anchor = anyAnchor ? { attrs: anyAnchor[1], text: anyAnchor[2] } : null;
    const title = stripTags(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(chunk)?.[1] ?? anchor?.text ?? chunk);
    const heatText = /\b(?:heat|hot|count)\b[^>]*>([^<]*)</i.exec(chunk)?.[1] ?? '';
    const href = anchor ? /\bhref\s*=\s*["']([^"']+)["']/i.exec(anchor.attrs)?.[1] : hrefOf(chunk);
    return { title, url: absoluteUrl(href, pageUrl), heat: numberIn(heatText), time: stripTags(/<time\b[^>]*>([\s\S]*?)<\/time>/i.exec(chunk)?.[1] ?? '') };
  });
}

let items = [];
try {
  for (const p of pages) {
    const got = kind === 'feed' ? fromFeed(p.body ?? '') : fromListPage(p.body ?? '', plan.item_selector, p.url ?? plan.list_url ?? '');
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
