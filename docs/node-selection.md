# 节点选型标准

shangxinha c94d3796 / d6dade5a：**灵活多变的功能交给 agent 节点，稳定的交给非 agent 节点**，避免换一个网站就重构流水线。
这份文件是给人看的规范；`prompts/pipeline-author.md` 里的判据段落与它**逐字相同**（`test/pipeline-author.test.js` 守着）。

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

## 怎么自检一条流水线

拿两个目标站点（或同一流程的两个 `params`），把它们写成同一模板的两次运行，然后断言：

- 两次运行 `stage.start` 的节点与轮次序列**完全相同**（连线没变），只有 `run.start.payload.params` 和 agent 的提示词/任务书不同；
- 每个 agent 节点的输出都有固定 schema，且下一步由 `judge`/`script` 校验（`analyze` → `check`、`digest` → `publish`）；
- 站点特有的东西（selector、feed 地址、host）只出现在 agent 的输出（plan/记忆）或 `params` 里，不出现在 flow 的节点或边上。

`examples/web-digest/` 是这条流水线的实例（#流水线:#37）：`analyze`/`digest` 两个 agent 节点，其余全是 `script`/`judge`；换站只改 `params` 与 agent 提示词。
`test/pipeline-author.test.js` 用同一模板的两个站断言"节点与连线完全相同"。
