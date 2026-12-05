// check-window：把「最近 window 条信号」压成判断节点能直接用的字段。
//   输入 FORGE_SCRIPT_INPUTS = { signal, window }；输出 check.json
//   check.json = { window, rows, up, down, flat, window_up: [date…] }
//   up/down/flat 是窗口内 +1/-1/0 的条数；判断节点对 up 做字面比较（count 规则要求值本身是列表，
//   所以比较的是 window_up 这个日期列表的长度——它恰好等于 up，且每个日期都能被点名）。
import fs from 'node:fs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const signal = input.signal;
if (!signal || !Array.isArray(signal.signals)) {
  console.error('check-window: `signal` must be signal’s signal.json ({ rows, signals })');
  process.exit(2);
}
const window = Number(input.window);
if (!Number.isInteger(window) || window < 1) {
  console.error(`check-window: window must be a positive integer (got ${JSON.stringify(input.window)})`);
  process.exit(2);
}
const rows = Array.isArray(signal.rows) ? signal.rows : [];
const recentIdx = signal.signals.map((x, i) => [x, i]).slice(-window);
const upIdx = recentIdx.filter(([x]) => x === 1).map(([, i]) => i);
const downIdx = recentIdx.filter(([x]) => x === -1).map(([, i]) => i);
const window_up = upIdx.map((i) => rows[i]?.date ?? `#${i}`);
const window_down = downIdx.map((i) => rows[i]?.date ?? `#${i}`);
const out = { window, rows: recentIdx.length, up: window_up.length, down: window_down.length, flat: recentIdx.length - window_up.length - window_down.length, window_up, window_down };
fs.writeFileSync('check.json', JSON.stringify(out, null, 2));
console.log(`check-window: last ${out.rows} rows, up ${out.up} (${window_up.join(', ') || '—'}), down ${out.down}, flat ${out.flat}`);
