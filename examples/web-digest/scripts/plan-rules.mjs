// 采集方案的规则（#流水线:#37）：flow 里的 judge 与脚本共用同一份判定。
//
//   { kind: "ok:feed" | "ok:list_page" | "feed" | "list_page" | "needs_login",
//     allowed_host: "<精确主机名>",
//     feed_url?: "http(s)://…",           # feed
//     list_url?: "http(s)://…",           # list_page
//     item_selector?: "<css selector>",   # list_page
//     fields: ["title","url","heat","time"] }
//
// `ok:` 前缀 = 方案完整（judge `check` 判的就是 `includes: ok`）；没有前缀的
// kind 是 agent 在说「这个站我采不了 / 要人给列表」。
export const PLAN_KINDS = ['feed', 'list_page', 'needs_login'];
export const PLAN_FIELDS = ['title', 'url', 'heat', 'time'];

export function planKind(plan) {
  return String(plan?.kind ?? '').replace(/^ok:/, '');
}
export function planMarkedOk(plan) {
  return String(plan?.kind ?? '').startsWith('ok:');
}

const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const httpUrl = (v) => {
  if (!isStr(v)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
};

// Host of a URL, or null. Only the exact host name counts (no ports, no wildcards).
export function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// Is the plan complete enough to fetch? { ok, kind, problems: [{field, reason}] }.
export function checkPlan(plan) {
  const problems = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return { ok: false, kind: null, problems: [{ field: 'plan', reason: 'the plan is a JSON object' }] };
  const base = planKind(plan);
  if (!PLAN_KINDS.includes(base)) problems.push({ field: 'kind', reason: `kind is one of ${PLAN_KINDS.join(' | ')} (with an optional ok: prefix)` });
  if (!isStr(plan.allowed_host) || /[\s/:]/.test(plan.allowed_host)) problems.push({ field: 'allowed_host', reason: 'allowed_host is one exact host name (no scheme, no port, no path)' });
  if (Array.isArray(plan.fields)) {
    for (const f of plan.fields) if (!PLAN_FIELDS.includes(f)) problems.push({ field: 'fields', reason: `field ${JSON.stringify(f)} is not one of ${PLAN_FIELDS.join(', ')}` });
  } else problems.push({ field: 'fields', reason: 'fields is a list (a subset of title,url,heat,time)' });
  if (base === 'feed') {
    if (!httpUrl(plan.feed_url)) problems.push({ field: 'feed_url', reason: 'kind=feed needs an absolute http(s) feed_url' });
  } else if (base === 'list_page') {
    if (!httpUrl(plan.list_url)) problems.push({ field: 'list_url', reason: 'kind=list_page needs an absolute http(s) list_url' });
    if (!isStr(plan.item_selector)) problems.push({ field: 'item_selector', reason: 'kind=list_page needs an item_selector' });
  } else if (base === 'needs_login') {
    // 人要给列表：这一版不猜、也不抓。
    problems.push({ field: 'kind', reason: 'needs_login: a person has to provide the list for this site' });
  }
  const url = base === 'feed' ? plan.feed_url : base === 'list_page' ? plan.list_url : null;
  if (url && isStr(plan.allowed_host) && hostOf(url) !== String(plan.allowed_host).toLowerCase()) {
    problems.push({ field: 'allowed_host', reason: `the url's host ${JSON.stringify(hostOf(url))} is not plan.allowed_host ${JSON.stringify(plan.allowed_host)}` });
  }
  // `ok:` 前缀与字段结论不一致：不完整的方案不许冒充完整。
  if (planMarkedOk(plan) && problems.length) problems.push({ field: 'kind', reason: 'a plan marked `ok:` must have every required field' });
  return { ok: problems.length === 0, kind: base, problems };
}
