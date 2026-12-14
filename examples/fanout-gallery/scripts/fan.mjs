// #96 B: one instance of the fan-out — writes its own page.html (inline SVG, no
// external files) and out.json in its own node directory (`node/fan~<i>@1/`).
// The item comes from the node's `with: { item: <element> }` via FORGE_SCRIPT_INPUTS.
import fs from 'node:fs';

const inputs = JSON.parse(process.env.FORGE_SCRIPT_INPUTS ?? '{}');
const item = inputs.item ?? {};
const label = String(item.id ?? item.label ?? 'item');
const hue = Number.isInteger(item.hue) ? item.hue : 200;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100"><rect width="160" height="100" fill="hsl(${hue} 70% 88%)"/>` +
  `<circle cx="80" cy="50" r="30" fill="hsl(${hue} 70% 45%)"/>` +
  `<text x="80" y="92" text-anchor="middle" font-size="12" fill="#1f2328">${label}</text></svg>`;
const page = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${label}</title></head><body style="margin:0;background:#fff">${svg}</body></html>\n`;
fs.writeFileSync('out.json', JSON.stringify({ theme: label, hue, page: 'page.html' }) + '\n');
fs.writeFileSync('page.html', page);
