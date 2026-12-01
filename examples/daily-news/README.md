# 每日新闻（`examples/daily-news/`）

一个只用**普通节点**（`type: script` / `type: judge`）搭起来的网站：抓取 → 去重 → 判断 → 摘要 → 发布页。
不调模型，构建过程离线；feed 只从本机文件或 `127.0.0.1` 取（测试里的假 HTTP 服务就是 `127.0.0.1`）。

```
flows/daily.yaml        抓取 → 去重 → 判断 → 摘要 → 发布页
scripts/fetch.mjs       读 RSS/Atom（文件或 http）→ items.json
scripts/dedup.mjs       按链接/标题去重 → unique.json
scripts/digest.mjs      离线摘要草稿（前 N 条 + 截断模板）→ digest.json
scripts/publish.mjs     写 <out_dir>/index.html → page.json
scripts/project-root.mjs 找项目根（FORGE_ROOT，否则从节点目录往上五级）
test/daily-news.test.js 5 条 node --test
```

## 跑一次

**在仓库根**执行（样例的 `run:` 写的是 `$PROJECT/examples/daily-news/scripts/…`，`$PROJECT` 就是仓库根）：

```
forge run --run <run_id> --flow examples/daily-news/flows/daily.yaml \
  --param source=examples/daily-news/feed.xml
```

- `source`（必填）：RSS 2.0 / RSS 1.0(RDF) / Atom 的地址。**指向本机文件时按项目根（仓库根）解析**（例如 `examples/daily-news/feed.xml`）；也可以是 `http://127.0.0.1:…`。
- `site_title`（默认「每日新闻」）、`digest_limit`（默认 3）、`out_dir`（默认 `site`）可覆盖。
- 成功后页面在 `<仓库根>/<out_dir>/index.html`（默认 `site/index.html`）。

## 流程怎么跑

```
fetch ──► dedup ──► enough（judge：unique 条数 ≥ 3）── pass ──► digest ──► publish
                       └── fail ──► fetch（max_iterations: 1，回边）
```

- `fetch` 失败（读不到、HTTP 错误、格式不认识）没有出边，run 在这里停下。
- `enough` 在条数不够时走回边再抓一轮；回边只允许再抓 1 次（`max_iterations: 1`），
  第二次还不够就停在判断节点，**不会**发布。
- `digest` 是离线草稿：取前 `digest_limit` 条、标题截断、固定模板。要真模型写摘要时，
  把 `digest` 换成 agent 节点（`uses: block:design@1` + `runtime.model`），并在 18991 上用
  `forge run --runtime design --max-runtime-calls 1` 跑——这一步需要人确认后做，测试里不调模型。

## 约定（写 flow 时踩过的坑）

- script 节点的 `with:` 里可以写 `{{params.x}}`：**先展开成值**，再按值交给脚本
  （`FORGE_SCRIPT_INPUTS`）。参数要进命令时，`run:` 里的 `{{params.x}}` 也会展开。
- script 的 `run:` 不经过 shell：管道、重定向、`$(…)`、通配符一律拒绝；参数写成普通词。
- 脚本的 cwd 是自己的节点目录（`.forge/runs/<run>/node/<stage>@<n>`），找不到项目根时用
  `FORGE_ROOT`，或从节点目录往上五级。
- 结果一律写文件：每个声明的输出 `<name>.json` 放在节点目录里。

## 测试

```
node --test examples/daily-news/test/
```

5 条，全部假执行器、只连 `127.0.0.1`。前三条**就是 README 的跑法**：在仓库根、对仓库里的 flow 与脚本原样跑，
每次用临时 run id + 临时 `out_dir`，跑完删掉对应的 `.forge/runs/<id>` 与输出目录（不拷贝、不改路径）：

1. 第一轮 1 条 → 判断失败 → 回边 → 第二轮 3 条 → 发布页里有 3 条；
2. 永远 1 条 → 回边用满后停在判断节点，不发布；
3. feed 服务器返回 404 → `fetch` 失败，run 停在那里；
4. 去重：同标题（大小写/空白不同）、同链接（末尾斜杠）只留第一条；
5. 样例里除了 `127.0.0.1` 没有别的主机名。

## 这个例子用到哪些节点类型

| 节点 | 类型 | 作用 | 关键字段 |
|---|---|---|---|
| `fetch` | `script` | 读 feed，写 `items` / `fetched_at` | `run:`、`with: {source: "{{params.source}}"}`、`outputs:` |
| `dedup` | `script` | 按链接、标题去重，写 `unique` | `with: {items: "{{fetch.items}}"}`（按值取上游输出） |
| `enough` | `judge` | `dedup.unique` 条数 ≥ 3 才算通过；不跑进程、不调模型 | `test: {from, count: {gte: 3}}` |
| `digest` | `script` | 离线摘要草稿，写 `digest` | `with:` 同时取上游输出和参数 |
| `publish` | `script` | 写静态页 `site/index.html`，写 `page` | `with:` 里带标题、输出目录 |

用到的 flow 能力：顶层 `params`（类型/默认/必填）、`{{params.x}}` 在 `with:` 与 `run:` 里展开、
普通节点的 `outputs` 声明、judge 通过 `stage.end.status` 让 `on: {status: pass|fail}` 边分支、
带 `max_iterations` 与 `on_exhausted: fail` 的回边。

没有用到的：`type: call`（连接器）、agent 节点（`uses: block:…`）、`type: pipeline` 子流水线、凭据对象。
