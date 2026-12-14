# 并行「job」：一个并行节点组（#流水线:#96 B 的方案）

一句话：**一个 job = 一个 fan-out 节点和它并发的实例**。它在同一个 run 里并行跑同一节点
的多份实例（同一份块、不同的输入项），把结果按输入顺序汇总成一个 `json` 输出给下游；
它**不是**跨机器调度。这篇是 #96 B 的方案与边界——fanout 运行语义与画布/记录页的 job 折叠块
按此实现（#96 B 的后续 PR），跨机器调度本文说明为什么不做。

## 1. 「一个 job」对应 AgentForge 里的什么

- 一个 **fan-out 节点**：在 flow 里声明的普通节点，多一个 `fanout` 字段：
  ```yaml
  - id: prompt
    uses: block:prompt@1
    fanout:
      over: "{{params.topics}}"   # 或某个上游节点的 json 数组输出
      as: "item"                   # 每项在节点上下文里的名字（默认 item）
      max: 4                       # 并发上限（默认 2）
  ```
- **job = 这个 fan-out 节点 + 它的实例集合**。现在每个节点每轮的工作目录是
  `.forge/runs/<run>/node/<stage>@<iteration>/`，记录是 `node/<stage>@<iteration>.json`
  （见 `src/run.js` 的 `nodeWorkdir`）；实例沿用同一规则，实例名 `<stage>~<i>`（i 从 1 起，按输入
  顺序），即目录 `node/prompt~1@1/`、记录 `node/prompt~1@1.json`，是现有 `stage@iteration`
  名字的扩展；`/snapshot` 的 `stages[]`、产物、归档按现有读取路径都能读到。
- 下游看到的仍是**一个节点**：主节点的 `outputs` 里多一个 `{items: [...]}`，顺序与 `over`
  的输入一致；实例不直接连边。

## 2. 与蓝鲸 job 的对应与差异

| | 蓝鲸 job | AgentForge 的 job |
|---|---|---|
| 是什么 | 一个步骤里并行执行的子任务组，包给多台 **CI 构建机/容器** 跑 | 一个 fan-out 节点及其并发实例，跑在**同一个服务进程**里（同一台机器） |
| 分发方式 | 调度中心按队列下发到不同 agent | 进程内并发（`Promise` 池），每个实例有独立节点目录 |
| 状态 | 每个容器状态汇总到 job | 每实例状态在主节点的 `stage.start/stage.end` 事件里按实例记录；主节点 `stage.end` 汇总成功/失败与计数 |
| 失败 | 可重试、跳过 | 任一项失败则该节点失败，已成功的项保留在事件与目录里；重跑只补失败项（`cache: reuse` 的节点才可复用已有结果） |
| 跨机器 | 是核心能力 | **不做**（见第 4 节） |

保留的蓝鲸式概念只有「并行分组、组内每个实例有状态、整组有汇总状态、可展开看每个实例」。

## 3. 要水平扩展（多机）需要改的运行语义，以及为什么先不做

现状是 **单 run 单事件流**：`<run>/events.jsonl` 由单个 orchestrator 顺序追加，事件序号 `seq`
是单流全序；每步的目录、产物、复用指纹（`cache: reuse`）都假定在本机同一项目目录下。多机要改：

1. **事件序号**：多机各自写事件不再是全序流——要改成每机分片 + 合并排序，或者由一个中心
   分配 seq；记录页、`snapshot()`、重放、`resume` 全部依赖「按 seq 排的全序」。
2. **分片与调度**：`over` 的数组拆片、每片派给哪个执行机、怎么派（队列/HTTP/共享盘）、
   执行机上的项目根目录与块/角色文件怎么同步。
3. **汇总**：所有分片的结果按输入顺序合并（分片完成顺序 ≠ 输入顺序，需要按 index 归位）；
   任一分片失败时整组的失败语义与已成功分片的保留。
4. **失败重试**：只补失败分片要靠每实例的指纹/事件可寻；跨机的产物（文件输出、archive）
   得回传或放共享存储。
5. **凭据与隔离**：每台执行机的模型凭据、写文件权限（见 #49 的隔离方案）都是独立问题。

这是把 orchestration 从「一个进程里的顺序状态机」改成「分布式调度」，改动覆盖 `run.js`、
`eventlog.js`、`project.js`、`reuse.js` 与记录页，**不是节点级小改**；目前也没有多机需求证明。
所以 **跨机器调度先不做**，只在单机进程内并发。

## 4. 近期更便宜的替代（已选）

1. **节点级 `fanout` 并发**（本次）：同一节点对数组每一项并发执行，默认并发 2、上限 `max`。
   不改单 run 单事件流：主节点的事件仍在原流里，实例只是主节点多轮并发执行。
2. **一个节点内脚本自并发**：`type: script` 节点自己用 `Promise.all`/`xargs -P` 并发调用。
   零框架改动，但没有每实例状态、没有汇总、没有可展开的 job 视图。
3. **子流水线 `type: pipeline`**（已有）：把整套流程作为一个子 run 跑；是「多条流水线」的复用，
   不是「同一节点多份实例」的并行。

选 1 的理由：它是唯一既有并发、又有每实例状态和汇总、又不动事件流的层。

## 5. fanout 运行语义（#96 B 已实现，`src/fanout.js` + `src/run.js`）

```yaml
  - id: paint                       # 任何非 start 节点：script / agent(uses block) / call / judge
    type: script
    run: node $PROJECT/.../fan.mjs
    fanout:
      over: "{{params.themes}}"     # 必填：一个 {{…}} 模板，解析结果必须是 JSON 数组
      as: item                      # 可选（默认 item）：每项在实例的 with / FORGE_SCRIPT_INPUTS 里的名字
      max: 2                        # 可选（默认 2，1..16）：同时最多几个实例
    with: { ... }                   # 实例看到节点自己的 with 外加 { <as>: <该项> }
    outputs: { out: { type: json } }
```

- **`over`**：`{{params.<name>}}` 或上游节点的 `{{<node>.<output>}}`。`params` 的值是字符串时
  若是 JSON 数组（`'[{"id":"a"},…]'`）会解析成数组；解析后不是数组 → 节点 `stage.end` 为
  `failed`、error `E_FANOUT_INPUT`、run 结束 `failed`（该节点之前没有 stage.start 之外的实例）。
  空数组 `[]` 是合法 job：零实例，主节点 `ok`，`items: []`，`0/0 完成`。
- **并发**：`max` 个实例同时在跑（进程池 `pool`）；每个实例是独立的进程/一次独立的 agent
  回合，共享 run 的 `--max-runtime-calls` 配额。假执行器下用时间重叠证明并发（`test/fanout.test.js`）。
- **实例**：第 i 项（输入顺序，从 1 起）的 stage 名是 `<stage>~<i>`（如 `paint~1`），
  目录 `node/<stage>~<i>@1/`，记录 `node/<stage>~<i>@1.json`，context `context/<stage>~<i>@1.json`，
  stage.start/stage.end 用实例名写进同一事件流（`stage.start.payload.fanout = {of, index, total, item}`）。
  archive 的 `**/*.html`、`/records/artifact`、`/records/artifact-bundle`、`/records/run/<id>` 的
  `cells[]` 都能直接读到实例目录（`nodeDirsOf` 的 `^[^@]+@\d+$` 本来就收 `~`）。
- **汇总**：主节点只有一条 `stage.start`/`stage.end`（stage = 节点 id）。`stage.end.payload`：
  `status`（全部实例 ok → ok，否则 failed）、`submit.outputs.items`（按输入顺序的实例
  `outputs` 数组，失败实例位置为 `null`）、`fanout: { total, ok, failed, max, as, items, okIndexes, results }`
  （`items`/`okIndexes`/`results` 给重跑补失败项用）。错误 `E_FANOUT_ITEM_FAILED` 列出失败实例。
  任一项失败 → 节点失败，成功实例的事件与目录都保留；没有 `on: fail` 边时 run 以 failed 结束。
- **重跑只补失败项**：节点带 `cache: reuse` 时，重跑（同 flow、同 items）从上一份 job 的
  `fanout` 记录里取 `okIndexes`/`results`：已成功的实例不再启动，只跑失败/缺的项，`items` 仍是
  全部项的输入顺序。整个 job 不会整体复用（失败的一定重跑）；条目变了就全部重跑。
- **页面**：
  - 画布：fan-out 节点（有 `<id>~<n>` 实例 cell）底下多一行「▸ 3/4 完成（共 4 个实例，失败 1）」，
    点 ▸ 展开每个实例的 `paint~1 · ok` / `paint~2 · failed`；节点徽标仍是 `/snapshot` 的主 cell 状态。
  - 记录页：主节点那行下面多一行「job paint：4/4 完成 失败 1 [展开实例]」；展开后逐实例列出
    stage/iteration/状态/最后 seq/入参/出参（实例行缩进、可点开详情）；实例不另占顶层行。
    终态：`done = ok + failed`（进行中时 `3/4 完成` 也可出现），「失败 N」只在有失败时出现。
- **样例**：`examples/fanout-gallery/flows/fanout-gallery.yaml`（5 个主题、`max: 2`、5 张
  page.html 由 archive `**/*.html` 收齐；`forge run --flow examples/fanout-gallery/flows/fanout-gallery.yaml`）。
- **不做**：跨机器调度、分布式事件流、实例间直接连线、实例内再 fanout（一个节点一个 `fanout`）。

## 6. 建议现在做哪一步

已完成：**节点级 fanout + job 折叠视图**（单机、进程内并发，PR #96 B）；跨机器调度保持
不做，等出现真实的吞吐需求再单开设计（第 3 节的五点就是那时的清单）。
