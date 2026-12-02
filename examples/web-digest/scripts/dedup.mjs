// dedup：按链接（末尾斜杠、大小写忽略）与标题（空白归一、小写）去重，保留先出现的。
//   输入 FORGE_SCRIPT_INPUTS = { items }；输出 unique.json
import fs from 'node:fs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
if (!Array.isArray(input.items)) {
  console.error('dedup: `items` must be a list (extract.items)');
  process.exit(2);
}
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const urlKey = (u) => norm(u).replace(/\/+$/, '').toLowerCase();
const titleKey = (t) => norm(t).toLowerCase();
const seenLink = new Set();
const seenTitle = new Set();
const unique = [];
for (const item of input.items) {
  const title = norm(item.title);
  if (!title) continue;
  const lk = urlKey(item.url);
  const tk = titleKey(title);
  if ((lk && seenLink.has(lk)) || seenTitle.has(tk)) continue;
  if (lk) seenLink.add(lk);
  seenTitle.add(tk);
  unique.push(item);
}
fs.writeFileSync('unique.json', JSON.stringify(unique, null, 2));
console.log(`dedup: ${input.items.length} -> ${unique.length}`);
