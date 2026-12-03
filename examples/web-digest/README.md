# 网站采集模板（`examples/web-digest/`）

按 `docs/node-selection.md` 搭的一条"采一个网站"的流水线：**agent 只做两件事**
（看站、写摘要），其余全是 `script` / `judge`。换站只改 `params`，节点与连线不动。

```
analyze (agent)  →  check (script)  →  fetch (script)  →  extract (script)
      →  dedup (script)  →  enough (judge)  →  digest (agent)  →  publish (script)
```

## 采集方案（`analyze` 的结构化输出）

`analyze` 的块声明了 `plan: { type: json }`，它的回包最后一行必须是
`{"outputs": {"plan": {…}}}`（#54 的结构化末行合同）。plan 的字段：

```
kind: "ok:feed" | "ok:list_page" | "feed" | "list_page" | "needs_login"
allowed_host: "<精确主机名>"
feed_url?:     "http(s)://…"           # feed
list_url?:     "http(s)://…"           # list_page
item_selector?: "<css selector>"       # list_page
fields: ["title","url","heat","time"]   # 子集
```

`check`（script，`scripts/check-plan.mjs`）用 `plan-rules.mjs` 的 `checkPlan` 判**方案本身**
是否完整——这就是 `fetch` 用的同一份规则：`kind` 合法、`allowed_host` 是主机名、`fields`
合法，且按 kind 填齐 `feed_url` / `list_url` + `item_selector`，地址的主机等于
`allowed_host`。不完整（含 `needs_login`、缺字段、主机对不上）就在 `check` 停下
（`E_SCRIPT_FAILED`，stderr 逐条写字段与原因），`fetch` 不会被启动。
`ok:` 前缀（`ok:feed` / `ok:list_page`）仍能读，但**不再是判据**：真模型常常方案完整却忘写
它（#44 三次里两次），前缀不能拿来当质量门。
`analyze` 同时写一条 L2 记忆（`reason` = 站点类型），下次同站可以直接用。

## 抓取（`fetch` / `extract`）

- `fetch` **只访问 `plan.allowed_host`**：地址的主机与它不一致就不发请求（退出码 3）；
  不跟重定向；3xx/4xx/5xx 都算失败。
- `extract` 不引第三方包：feed 读 `<item>`/`<entry>`；list_page 用一个很小的 selector
  子集（标签、`.class`、`#id`、最后一个后代部分），超出子集直接报错，不猜。

## 跑一次

在仓库根（项目根有 `blocks/` 的那一层）：

```
forge run --run <run_id> --flow examples/web-digest/flows/web-digest.yaml \
  --runtime analyze --runtime-bin <模型 CLI 适配器> \
  --param goal="采这个站每天的新闻" --param feed_url=<feed 地址>
```

`digest` 在节点上写了自己的执行器（`runtime: { runner: opencode }`），生产上就是本机
opencode；测试用 `--agent-bin digest=<假 CLI>` 换成离线假件。

## 测试

`node --test examples/web-digest/test/`：假 agent（analyze / digest）+ 本机 `127.0.0.1`
假站点，不接模型、不出网。七条：feed 全链路（含 L2 写入）、list_page 抽取、needs_login /
缺字段、白名单之外不发请求、条数不够回边有上界不发布、第二次运行不再调用分析执行器。

## 记忆复用（#41）

第二次对同一个站点运行时，`analyze` 的执行器不会被启动：编排器在 `stage.start` 之前先检索本项目记忆，找到同一站点（`plan.allowed_host` 与本次 `feed_url`/`list_url` 的主机名相同）的 L2 方案就把这条方案直接当作本步的 `outputs.plan`。`stage.end` 上能看到：

- `submit.runtime = {name: "memory", id: "<记忆 id>"}`——不是任何执行器；
- `submit.evidence` 里的 `{check: "memory-hit", cmd: "memory:<id>", log: "from_run=<run> stage=<stage>"}`；
- `payload.memory.hit = {id, from_run, from_stage, allowed_host}`；未命中时是 `payload.memory.no_hit` 与原因。

命中读回的旧笔记会被下一次写入替换（`superseded_by` + `provenance`），版本链不断。换站点（`allowed_host` 不同）才会重新调用分析执行器——这就是「换站只改参数」的另一半：旧站的结果从记忆里来，新站重新分析。
