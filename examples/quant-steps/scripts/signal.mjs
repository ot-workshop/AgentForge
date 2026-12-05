// signal：5 日收盘均线上穿/下穿 20 日均线（前一日在均线下方 → 今日在均线上方 = +1，反之 -1，其余 0）。
//   输入 FORGE_SCRIPT_INPUTS = { clean }（clean 的 clean.json）；输出 signal.json
//   signal.json = { rows: [{ date, close, ma5, ma20, cross }], signals: [+1|-1|0…], last }
//   signals.json = [+1|-1|0…]（同一个列表；判断节点的 count 比较它）
//   前 19 行不足 20 日窗口：ma5/ma20 为 null、cross 为 0（不猜）。
import fs from 'node:fs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const clean = input.clean;
if (!clean || !Array.isArray(clean.rows)) {
  console.error('signal: `clean` must be clean’s clean.json ({ rows })');
  process.exit(2);
}
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const closes = clean.rows.map((r) => r.close);
const rows = clean.rows.map((r, i) => {
  const ma5 = i >= 4 ? mean(closes.slice(i - 4, i + 1)) : null;
  const ma20 = i >= 19 ? mean(closes.slice(i - 19, i + 1)) : null;
  return { date: r.date, close: r.close, ma5, ma20, cross: 0 };
});
for (let i = 1; i < rows.length; i++) {
  const prev = rows[i - 1];
  const cur = rows[i];
  if (prev.ma5 === null || prev.ma20 === null || cur.ma5 === null || cur.ma20 === null) continue;
  const before = prev.ma5 - prev.ma20;
  const after = cur.ma5 - cur.ma20;
  if (before <= 0 && after > 0) cur.cross = 1;
  else if (before >= 0 && after < 0) cur.cross = -1;
}
const signals = rows.map((r) => r.cross);
const out = { rows, signals, last: signals[signals.length - 1] ?? 0 };
fs.writeFileSync('signal.json', JSON.stringify(out, null, 2));
// the judge's `count` counts a LIST, so the signals are also written as a bare list
fs.writeFileSync('signals.json', JSON.stringify(signals));
const up = signals.filter((x) => x === 1).length;
const down = signals.filter((x) => x === -1).length;
console.log(`signal: ${rows.length} rows, +1 × ${up}, -1 × ${down}, last ${out.last}`);
