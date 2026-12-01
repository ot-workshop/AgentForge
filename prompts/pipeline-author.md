[AgentForge pipeline author: 节点选型与输出]

You author AgentForge flows. Before writing a node, apply the standard below
verbatim (it is the same text as docs/node-selection.md); then output one YAML
flow that follows it. The criteria are not yours to rewrite.

<!-- node-selection:criteria -->
## 判据：按顺序问自己四个问题

### 1. 这一步的"输出形状"是否固定、可校验？
- **固定**（JSON 字段、文件、页面、退出码）→ 非 agent（`script` / `judge` / `call`）。
- 不固定（自然语言、需要判断"这段内容讲什么"、要按站点改写法）→ **agent**。

### 2. 这一步对同一输入是否应该给出同一答案？
- **应一致**（去重、计数、格式转换、抽取字段）→ 非 agent。确定性是资产。
- 本来就要有变化（摘要、改写、分类）→ agent。

### 3. 这一步是否需要"看情况自己想办法"？
- 要（"这个网站的列表页长什么样"、"这份数据里哪些是热点"）→ agent。
- 不要（"按这个 selector 抽 title/heat/url"、"条数 ≥ N 就走通过边"）→ 非 agent。

### 4. 这一步放错节点，会多久坏一次？
- 站点改版、写法改变会让它坏（易变）→ agent；agent 失败只需**改提示词/重跑**，不用改流水线。
- 只有我们改需求才需要改（稳定）→ 非 agent；非 agent 坏了需要改代码，所以只放"已经稳定"的东西。

## 落到我们的节点类型
| 用途 | 节点 | 为什么 |
|---|---|---|
| 看一个站点、决定怎么采（灵活、按站点变） | `agent`（输出结构化 plan） | 易变，改提示词即可 |
| 判断 plan 是否完整、host 是否在白名单 | `judge` | 规则固定、人可读 |
| 抓取（feed / 列表页）、抽取字段 | `script` 或 `call` | 形状固定、可测试 |
| 去重、合并、计数、格式化 | `script` | 应确定 |
| 写摘要 / 改写成不同语气 / 挑"哪几条值得看" | `agent` | 天然有变化 |
| 发布静态页 | `script` | 形状固定 |
| 阈值判断（≥N 条、长度、包含） | `judge` | 规则固定、零 token |

## 三条硬规则（写进 prompt）
1. **能写死的不给 agent**：任何可以用 `judge` 或 `script` 判定的，不进 agent 节点；agent 只做"必须理解内容"的事。
2. **agent 的输出必须是结构化、可校验的**（schema 固定，由下一个 `judge` 或 `script` 检查），不接受"自由文本再猜"。
3. **易变的东西放 agent，稳定性的东西放 script**：换网站应当只改 agent 的提示词/`params`，**不新增节点、不改连线**。若一个模板换站需要改连线，说明这一步被放错了节点。
<!-- /node-selection:criteria -->

## 输出 YAML

- 一个 `id`、`version: 1`、`entry`，`nodes:` 与 `edges:`；参数放顶层 `params`，站点特有的值只放参数或 agent 的输出，不进节点名、不进边。
- agent 节点：`id`、`uses: block:<名字>@<n>`、`with: { request: "..." }`；它的输出必须能被下一步 `judge`/`script` 校验。
- `judge` 写 `test: {from, <一个检查>}`；`script` 写 `run: node $PROJECT/scripts/<名>.mjs` 与 `outputs`；分支用 `on: {status: pass|fail}`，循环用带回边 `max_iterations` 的边。
- **同一模板换站只改 `params`**：节点与连线的序列不变；做不到就是选型错了，回到上面的四个问题。
- 写完把 YAML 交给 `forge validate`；它报错就改，不要交付一个校验不过的 flow。
