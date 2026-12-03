// check：方案的检查（#流水线:#47）。看**方案本身是否完整**，不看模型有没有写 `ok:` 前缀。
//   输入 FORGE_SCRIPT_INPUTS = { plan }
//   规则就是 fetch 用的那一份（plan-rules.mjs），所以「检查通过」与「fetch 敢抓」一致：
//   缺字段、地址的主机不等于 allowed_host、kind 不认识、needs_login 都算不完整。
//   通过 → 退出码 0，run 继续；不完整 → 退出码 2，run 在这里停下（E_SCRIPT_FAILED，
//   stderr 逐条写明哪个字段、为什么），fetch 不会被启动。
import { checkPlan } from './plan-rules.mjs';

const input = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const c = checkPlan(input.plan);
if (!c.ok) {
  console.error(`check: the plan is not complete (kind=${c.kind ?? 'none'}): ${c.problems.map((p) => `${p.field}: ${p.reason}`).join('; ')}`);
  process.exit(2);
}
console.log(`check: the plan is complete (kind=${c.kind})`);
