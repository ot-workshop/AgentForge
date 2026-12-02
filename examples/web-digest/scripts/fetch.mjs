// fetch：只访问方案里那一个站点（白名单就是方案里的 allowed_host）。
//   输入 FORGE_SCRIPT_INPUTS = { plan, feed_url, list_url }
//   输出 pages.json = [{ url, kind, status, body }]
//   - 方案不完整 / needs_login：不发任何请求，脚本失败（run 停在 fetch）
//   - 地址的主机与 allowed_host 不一致：一个请求都不发
//   - 不跟重定向（3xx 是非 2xx，直接失败）
import fs from 'node:fs';
import { checkPlan, hostOf } from './plan-rules.mjs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const plan = input.plan;
const c = checkPlan(plan);
if (!c.ok) {
  console.error(`fetch: the plan is not complete: ${c.problems.map((p) => `${p.field}: ${p.reason}`).join('; ')}`);
  process.exit(2);
}
const url = c.kind === 'feed' ? (input.feed_url || plan.feed_url) : (input.list_url || plan.list_url);
if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
  console.error(`fetch: ${JSON.stringify(url)} is not an http(s) address`);
  process.exit(2);
}
const allowed = String(plan.allowed_host).toLowerCase();
const host = hostOf(url);
if (host !== allowed) {
  // 白名单之外：一个请求都不发。
  console.error(`fetch: ${JSON.stringify(host)} is not plan.allowed_host ${JSON.stringify(allowed)}; no request was sent`);
  process.exit(3);
}
let res;
try {
  res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/html;q=0.9, */*;q=0.5' } });
} catch (e) {
  console.error(`fetch: ${host} could not be reached (${e?.cause?.code ?? e?.name ?? 'error'})`);
  process.exit(4);
}
if (res.status >= 300 && res.status < 400) {
  console.error(`fetch: ${host} answered ${res.status}; redirects are not followed`);
  process.exit(4);
}
if (!res.ok) {
  console.error(`fetch: HTTP ${res.status} from ${host}`);
  process.exit(4);
}
const body = await res.text();
fs.writeFileSync('pages.json', JSON.stringify([{ url, kind: c.kind, status: res.status, body }], null, 2));
console.log(`fetch: ${c.kind} from ${host} (${body.length} bytes)`);
