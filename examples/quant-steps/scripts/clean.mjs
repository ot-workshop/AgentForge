// clean：去空行、去坏行、补缺失、按日期去重。每丢一行都记一条原因，最后按原因计数。
//   输入 FORGE_SCRIPT_INPUTS = { raw }（load 的 raw.json）；输出 clean.json
//   clean.json = { rows: [{ date, close, volume }], kept, dropped, reasons: { <原因>: n } }
//   原因：blank（空行）、bad_row（字段数不对或不是数字）、missing_close（缺收盘价，丢弃，保守）、
//        missing_volume（成交量缺失 → 记为 0，不算丢行）、duplicate_date（同一天只留第一行）、
//        bad_date（不是 YYYY-MM-DD）
import fs from 'node:fs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const raw = input.raw;
if (!raw || !Array.isArray(raw.rows)) {
  console.error('clean: `raw` must be load’s raw.json ({ raw_rows, rows })');
  process.exit(2);
}
const reasons = {};
const drop = (why) => { reasons[why] = (reasons[why] ?? 0) + 1; };
const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const seen = new Set();
const rows = [];
for (const r of raw.rows) {
  const text = String(r?.text ?? '').trim();
  if (!text) { drop('blank'); continue; }
  const parts = text.split(',').map((x) => x.trim());
  if (parts.length !== 3) { drop('bad_row'); continue; }
  const [date, closeText, volumeText] = parts;
  if (!dateOk(date)) { drop('bad_date'); continue; }
  if (closeText === '' || !Number.isFinite(Number(closeText))) { drop('missing_close'); continue; }
  let volume;
  if (volumeText === '') { volume = 0; drop('missing_volume'); }
  else if (!Number.isFinite(Number(volumeText))) { drop('bad_row'); continue; }
  else volume = Number(volumeText);
  if (seen.has(date)) { drop('duplicate_date'); continue; }
  seen.add(date);
  rows.push({ date, close: Number(closeText), volume });
}
rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
const out = { rows, kept: rows.length, dropped: raw.rows.length - rows.length, reasons };
fs.writeFileSync('clean.json', JSON.stringify(out, null, 2));
console.log(`clean: ${raw.rows.length} -> ${rows.length} rows; dropped ${out.dropped} (${JSON.stringify(reasons)})`);
