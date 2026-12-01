// digest: 离线摘要草稿——取前 N 条，每条标题截断成一个短句，前面加一个固定模板。
// 不调模型。要真模型写摘要时，把 flow 里的 digest 换成 agent 节点（见 README）。
// 输入：FORGE_SCRIPT_INPUTS = { unique, limit }；输出：digest.json = { date, items: [{title, link, line}], text }。
import fs from 'node:fs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
if (!Array.isArray(input.unique)) {
  console.error('digest: `unique` must be a list (dedup.unique)');
  process.exit(2);
}
const limit = Number(input.limit) > 0 ? Number(input.limit) : 3;
const clip = (s, n = 80) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const items = input.unique.slice(0, limit).map((i, idx) => ({
  rank: idx + 1,
  title: i.title,
  link: i.link,
  line: `${idx + 1}. ${clip(i.title)}`,
}));
const date = new Date().toISOString().slice(0, 10);
fs.writeFileSync('digest.json', JSON.stringify({ date, items, text: items.map((i) => i.line).join('\n') }, null, 2));
console.log(`digest: ${items.length} item(s), draft text only (no model)`);
