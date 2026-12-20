# 本版能力与限制（由 README.md 与 docs/*.md 生成；不要手改）

## 启动
- node bin/forge.js serve, then open http://127.0.0.1:8787/ui (the static page can also be opened directly from ui/, but then only export works).
- 然后浏览器打开 `http://127.0.0.1:8787/ui`（画布）或 `/records`（运行记录）。

## README.md
- AgentForge (implementation, M1 draft)：Implementation side of the AgentForge P0 pilot, written against
 - A real browser in the tests (optional)：Two tests check pages the way a person sees them (test/browser-canvas.test.js,
 - What is here：- bin/forge.js — CLI: run, rerun, abort, accept, replay, incremental, verify-chain, snapshot, serve.
 - A node's own model provider, on this machine only (#70)：The canvas can store one provider per agent node: GET/POST/DELETE /node-provider
 - Real runtime for the design stage (M2-B, opt-in)：By default every stage still runs the fake runner (fixtures/fake-runner.js);
 - Canvas prototype (M2-A)：node bin/forge.js serve, then open http://127.0.0.1:8787/ui (the static
 - Fake runner contract：fixtures/fake-runner.js <stage>; FORGE_FAKE selects the branch:
 - Not yet done (needs M1 inputs)：- validate — waits for protocol/v1/.schema.json from @苦力三号.

## docs/cli-contract.md
- CLI / endpoint contract (implementation side, @员工三号)：Source of truth for command shapes used by acceptance.sh. Judgement criteria
 - Implementation notes：- Lock: a lock directory .forge/runs/<id>/.events.lock created with

## docs/error-codes.md
- Error codes (forge.protocol/v1)：Every error emitted by validate, run and verify-chain has exactly six keys:
  - Fixture column —, and why：- E_ILLEGAL_JUMP [P0.5] — no P0 trigger source: under the back-edge definition,
 - Error-structure tests (one list, consumed by the validator unit tests)
 - Runtime errors (M2-B, #流水线:#9) — notes only：Notes for the four E_RUNTIME_ codes the --runtime <stage> path produces.

## docs/node-lifecycle.md
- Agent 节点生命周期规范（草案，待逐条批注）：状态：草案。只写规范，不改代码；src/ 一行没动。依据 main = a43821bd。
 - 0. 两条执行器路径（现状，行号以 main = a43821bd 为准）：下面的 1–7 每一条都要在两条路径上各判一次，除非该条只对其中一条有意义（写明是哪条）。
  - 1. 单节点时限：现状：假执行器 spawnSync 无超时（src/run.js:972），一次挂住整条 run 与锁一起等；真运行时只有当它在 --runtime <stage> 路径上时才有 120 s 默认（src/run.js:558/576），到点杀进程组（:606）。
  - 2. 四类退出分清：正常返回 / 超时 / 被中止 / 崩溃：现状：正常返回 = stage.end(payload.status)（:310-315）；崩溃 = run.end{status:"crashed"} 且不写 stage.end（:297-301，A5.8），payload 里没有码；超时只存在于真运行时路径（见 §1）；"被中止"没有实现——编排器收到 SIGIN
  - 3. 中止：谁能停、停下留什么事件：现状：没有用户可用的中止入口；编排器进程收到 SIGINT/SIGTERM 才会杀真运行时进程组（src/run.js:611-612），假执行器在同进程同步调用时收不到处理，也就没有任何事件落盘。
  - 4. 残留进程：节点返回后子进程一起收，收不掉算不干净退出：现状：假执行器同步且自身不派生；真运行时以 detached:true 起、按进程组杀（:597、:606），但没有在正常返回之后核对进程组是否清空；docs/runtime-binding.md §4 实测过"阶段返回后后代进程仍能追加事件文件"。FORGE_EVENTS 直接把自己这次的事件文件路径交给假执行器（:
  - 5. 输入墙（第二层）：读不到本次运行的事件文件、改不了检查文件：现状（2026-12-01，#22 ①②，两条执行器路径都落地）：
  - 6. 人开启 / 人验收：现状：Flow 里 gate 字段已在 schema（protocol/v1/flow-graph.json:22），校验器只认 human/human 并直接报 E_GATE_NO_APPROVER（src/validate.js:400-402）——即目前写人工闸门就会被拒；生成一次运行的"开启"只有 forge
  - 7. 节点的工具调用清单（看得见）：现状：Submit 里只有 summary + evidence[{check, cmd, exit}]（src/run.js 的 judgeSubmit、fixtures/fake-runner.js 尾部），没有"调了哪些工具、各自参数与结果"；真有内容要等接真运行时。
 - 附：本节结论对现有判据的影响：- 不改 A4/A5 的任何判据；第 2、4、5 条是给现有行为补"分得清 / 看得出来"的判定。
 - 落地顺序（员工一号 2018d9cc / 33edbede 排的，三步，每步一个 PR、带反例测试，不合并着推）：1. 第 1 + 2 条（单节点时限 + 四类退出分清）：假执行器路径也能被时限掐断，这是"停不下来"的根。
 - 附：凭据对象（M3 第 4 块，员工一号 7d5e5805）：边界、形状、命令、判红与 V4.1–V4.6 以员工一号的方案为准；本节只记落在本代码里的三件事，免得下一个读 §5 的人把它们当成输入墙的一部分：
 - 附：职责（role）层（#流水线:#25，员工一号 23c0de04 / shangxinha db8fcb48）：本层回答「在这个项目里，担任这个角色的人/agent 共同认同的目标和判据」；它和节点生命周期各条的关系只有两点：
 - 附：Flow 级参数与节点级时限（#流水线:#28）：payload 只增不删：本块新增两个键，已有键的名称、类型与语义不变，读旧 run 的程序无需改动。
 - 附：普通节点（script / judge，#流水线:#29）：shangxinha ab775a7f：「这些简单的任务没必要再让 agent 去处理」。Flow 节点除了 uses: block:<id>@<n>（agent 节点），还可以是普通节点，用 type: 指明：
 - 附：类型目录（src/flow-schema.js，#流水线:#31）：shangxinha bc3af050：「根据 yaml … 确定 flow 流程图，保证一致性的同时也能确定暴露了哪些参数」。
 - 附：type: call 节点与连接器（#流水线:#30，shangxinha 649efd71）：- 只有一种新节点类型 call（没有独立的 http 类型）：connector: <name> 指向项目里的 connectors/<name>.yaml；with 给连接器的输入，outputs 声明它能提供什么（submit.outputs，下游用 {{<node>.<output>}} 取）。
 - 附：开始节点与同流程并发上限（#流水线:#43 ②）：- flow 的第一个节点是 type: start，只承载 params/triggers/concurrency，不可执行、不是一步（没有 stage.start/stage.end，不计 iteration）；run 从它的唯一出边进入，run.start.payload.start 记配置摘要。目标与验收永远由
 - 附：agent 节点的结构化输出（#流水线:#46）：块在 v<n>.yaml 里声明 outputs: {plan: {type: json}} 时，agent 节点的 $OUTPUT_SCHEMA 槽（在固定前缀之后、$MEMORY 之后）写出从声明生成的 JSON schema：{"type":"object","additionalProperties":fals
 - 附：项目记忆的落盘与检索（#流水线:#35）：v2.4 §3.3.3 的四层里，L0 一直是事件流；这一节补 L1/L2 真正落盘：
 - 附：跳过唤醒的复用（cache: reuse，#流水线:#40）：shangxinha 1bc25a30：同样输入不唤醒，按同一版本的上次结果再走一遍。默认关，节点写 cache: reuse 才生效。

## docs/node-selection.md
- 节点选型标准：shangxinha c94d3796 / d6dade5a：灵活多变的功能交给 agent 节点，稳定的交给非 agent 节点，避免换一个网站就重构流水线。
 - 判据：按顺序问自己四个问题
  - 1. 这一步的"输出形状"是否固定、可校验？：- 固定（JSON 字段、文件、页面、退出码）→ 非 agent（script / judge / call）。
  - 2. 这一步对同一输入是否应该给出同一答案？：- 应一致（去重、计数、格式转换、抽取字段）→ 非 agent。确定性是资产。
  - 3. 这一步是否需要"看情况自己想办法"？：- 要（"这个网站的列表页长什么样"、"这份数据里哪些是热点"）→ agent。
  - 4. 这一步放错节点，会多久坏一次？：- 站点改版、写法改变会让它坏（易变）→ agent；agent 失败只需改提示词/重跑，不用改流水线。
 - 落到我们的节点类型
 - 三条硬规则（写进 prompt）：1. 能写死的不给 agent：任何可以用 judge 或 script 判定的，不进 agent 节点；agent 只做"必须理解内容"的事。
 - 怎么自检一条流水线：拿两个目标站点（或同一流程的两个 params），把它们写成同一模板的两次运行，然后断言：

## docs/parallel-jobs.md
- 并行「job」：一个并行节点组（#流水线:#96 B 的方案）：一句话：一个 job = 一个 fan-out 节点和它并发的实例。它在同一个 run 里并行跑同一节点
 - 1. 「一个 job」对应 AgentForge 里的什么：- 一个 fan-out 节点：在 flow 里声明的普通节点，多一个 fanout 字段：
 - 2. 与蓝鲸 job 的对应与差异：保留的蓝鲸式概念只有「并行分组、组内每个实例有状态、整组有汇总状态、可展开看每个实例」。
 - 3. 要水平扩展（多机）需要改的运行语义，以及为什么先不做：现状是 单 run 单事件流：<run>/events.jsonl 由单个 orchestrator 顺序追加，事件序号 seq
 - 4. 近期更便宜的替代（已选）：1. 节点级 fanout 并发（本次）：同一节点对数组每一项并发执行，默认并发 2、上限 max。
 - 5. fanout 运行语义（#96 B 已实现，src/fanout.js + src/run.js）：yaml
 - 6. 建议现在做哪一步：已完成：节点级 fanout + job 折叠视图（单机、进程内并发，PR #96 B）；跨机器调度保持

## docs/runtime-binding.md
- 接真实 agent 运行时：需要先定的边界（M2-B 第 1 步）：状态：提案，待拍板。本文只写「接真运行时要把哪些边界定死」和现有代码在这几处的实际行为，选哪家运行时、谁持有凭据、计费算谁的，留「待 shangxinha 定」。
 - 0. 现状（已核实）：- 阶段执行器固定为仓库里的假程序：src/run.js:285（invokeRunner）里取 fixtures/fake-runner.js，src/run.js:290-294 用 spawnSync(process.execPath, [script, stage]) 同步跑一次；没有第二种执行器，没有超时、没
 - 1. 接法（推荐形态）：保留现有 runner 契约不变，把「怎么执行」抽成一个执行器后端，按 AgentSpec 的 runtime.runner 选。
 - 2. 六个待定边界
 - 3. 两种形态的代价
 - 4. 实测：接真运行时会暴露的现有三个缺口：探针都在 main（d9c8d356）的干净副本上跑，脚本 sha256 见下；只用本机 Node，没有网络、没有凭据。
 - 5. 对 P0 / P0.5 范围的影响：- P0（M2 第 2 步，只换 design 阶段）：执行器后端抽一层 + 一个适配器 + 超时 + 四条新码；A4/A5 判据不改；node --test 与 acceptance 不得出现新 FAIL；新增一条「运行时失败 → 结构化错误 + 退出码非 0」的测试。输入墙（只读挂载或只传副本）与后代进程清理若不做
 - 6. 待 shangxinha 定（三项，定了才能进第 2 步）：1. 运行时形态：本机进程还是远程 API；选后者，指出是哪家的接口或哪个网关。
 - 附：本文引用的文件与行：src/run.js、src/eventlog.js、src/validate.js、protocol/v1/spec.json、blocks/design/v1.yaml、flows/main.yaml、docs/error-codes.md；文档条文 v2.4 §2.3、§3.1、§3.2、A4.4、A5.5、A5
 - 附二：design 接 opencode（#流水线:#24，2026-12-01）：§6 的三件已由 shangxinha 拍定：运行时 = 本机 opencode，密钥放 18991 那台部署机（凭据对象 #23），只把 design 一个阶段接真模型。落在代码里的样子：
 - 附三：节点可指定执行器 + 固定前缀（#流水线:#26，员工一号 06fde83b）：- 解析：node.runtime.executor（Flow）> AgentSpec runtime.runner > 平台默认 opencode；runtime.model 可随其一并给。不自动选；名字不在 opencode | claude-code | codex（加测试用的 fake）里 → E_RUNTIM
 - 附四：这台机器上的 provider（#流水线:#70，shangxinha 2026-12-08）：shangxinha 拍板：只允许预支持的三种 CLI（opencode | claude-code | codex，测试另用 fake），不开放注册任意程序；一个 agent 节点的 provider（接口地址 + 认证 + key）只存本机，文件名用节点 id。
 - 附五：claude-code 节点的文件边界（#流水线:#93 C，2026-12-15）：不带 runtime.full_permissions: true 的 claude-code 节点，argv 是

## docs/sub-pipeline.md
- 子流水线节点 type: pipeline（#流水线:#36）：一句话：一个节点 = 一次独立的子 run。父 run 在自己的事件链里只记这件事的结果摘要；
 - 父里记了什么：- stage.start.payload.pipeline = { path, sha256, version, wait }：调用那一刻子 flow 的
 - 失败：- 子 run 失败（blocking）→ 父 stage.end(failed)，错误码 E_SUBPIPELINE_FAILED，
 - 版本：version: sha256:<hex> 钉的是「这次调用要跑的字节」。目前没有历史版本存储：只有
 - 中止：人对父 run forge abort 时，在跑的子 run 会收到它自己的 abort 请求（同一份
 - 校验：- wait 只接受 blocking / async，其它值是 E_SCHEMA_INVALID；
 - 例子：test/fixtures/pipeline/ 下的 9 个小 flow 是测试用的（parent / child / fail / async / abort /
 - 任务 DAG 调度：tasks:（#流水线, 2026-12-20 shangxinha「有联系的流水线之间如何规划任务串行调度约束，无关联任务保持并行」）：一个 type: pipeline 节点可以不起一条子流水线，而按一份任务清单起多条：
  - 校验：- tasks 必须是 "{{…}}" 模板；与 pipeline: / parallel: 互斥；tasks_max 是 1..16 的整数。
  - run 锁的 stale 清理：.events.lock 的 owner.json 里 pid 已不在本机进程表里（编排进程死了、被 kill、并行子 run 的父崩了），

## docs/triggers-and-finally.md
- 触发、收尾与重试（#流水线:#39）：三件，都只作用于节点生命周期，不改"谁来推进"：推进仍然只有编排器。
 - 1. Flow 顶层 triggers：yaml
 - 2. 收尾：on: {always: true} 与节点 finally: true：- on: {always: true}（或 on: always）：一条兜底边——pass/fail/error 边都没匹配时走它；
 - 3. 节点级 retry：yaml
 - 4. script 节点也响应中止：type: script / type: judge 的节点现在与 agent 节点一样轮询中止请求：人中止后，脚本的整个进程组

## 示例（examples/ 下的现成流水线）
### examples/animal-bike
- 用途：按参数画一只动物：写提示词 → 画图 → 自检 → 归档；跑法 forge run --flow examples/animal-bike/flows/animal-bike.yaml --param animal=狗。
- 文件：examples/animal-bike/flows/animal-bike.yaml
### examples/daily-news
- 用途：一个只用普通节点（type: script / type: judge）搭起来的网站：抓取 → 去重 → 判断 → 摘要 → 发布页。不调模型，构建过程离线；feed 只从本机文件或 127.0.0.1 取（测试里的假 HTTP 服务就是 127.0.0.1）。
- 文件：examples/daily-news/flows/daily.yaml
### examples/fanout-gallery
- 用途：一个节点并行做多件同款事（节点级 fanout，一个 job 5 个实例）：按参数里的 5 个主题，各自写一张单文件页面（内嵌 SVG），最多 2 个实例同时跑，最后把 5 张页面一起归档。跑法 forge run --flow examples/fanout-gallery/flows/fanout-gallery.yaml。
- 文件：examples/fanout-gallery/flows/fanout-gallery.yaml
### examples/quant-steps
- 用途：用普通节点（script + judge，不调模型、不碰外网、不接下单）搭的一条最小回测：读入 → 清洗 → 算信号 → 数窗口 → 判断。数据是自己造的假行情，不接真实账户。
- 文件：examples/quant-steps/flows/quant-fail-demo.yaml、examples/quant-steps/flows/quant-steps.yaml
### examples/web-digest
- 用途：按 docs/node-selection.md 搭的一条"采一个网站"的流水线：agent 只做两件事；（看站、写摘要），其余全是 script / judge。换站只改 params，节点与连线不动。
- 文件：examples/web-digest/flows/web-digest.yaml

## 示例的每一步（产出与去向；从示例的 flow 读出）

### examples/animal-bike（examples/animal-bike/flows/animal-bike.yaml）
- prompt（block:image-prompt@1）：必填输入 request；产出 prompt:text → 给 draw.prompt
- draw（block:image-draw@1）：必填输入 prompt；产出 page:file → 给 check.page
- check（script）：产出 check:json → 最后一步，没人再读它的产出
- collect（archive）：产出 （无） → 最后一步，没人再读它的产出

### examples/daily-news（examples/daily-news/flows/daily.yaml）
- fetch（script）：产出 items:json、fetched_at:json → 给 dedup.items
- dedup（script）：产出 unique:json → 给 digest.unique
- enough（judge）：判定读 dedup.unique；产出 （无；判定成立 → 通过、不成立 → 失败） → 给 digest（通过时走）、fetch（失败时走）
- digest（script）：产出 digest:json → 给 publish.digest
- publish（script）：产出 page:json → 最后一步，没人再读它的产出

### examples/fanout-gallery（examples/fanout-gallery/flows/fanout-gallery.yaml）
- paint（script）：产出 out:json → 最后一步，没人再读它的产出
- collect（archive）：产出 （无） → 最后一步，没人再读它的产出

### examples/quant-steps（examples/quant-steps/flows/quant-fail-demo.yaml）
- load（script）：产出 raw:json → 给 clean.raw
- clean（script）：产出 clean:json → 给 signal.clean
- signal（script）：产出 signal:json、signals:json → 给 window.signal
- window（script）：产出 check:json → 最后一步，没人再读它的产出
- check（judge）：判定读 window.check.window_up；产出 （无；判定成立 → 通过、不成立 → 失败） → 最后一步，没人再读它的产出

### examples/web-digest（examples/web-digest/flows/web-digest.yaml）
- analyze（block:analyze@1）：必填输入 request；产出 plan:json → 给 check.plan、fetch.plan、extract.plan
- check（script）：产出 （无） → 给 fetch（通过时走）
- fetch（script）：产出 pages:json → 给 extract.pages
- extract（script）：产出 items:json → 给 dedup.items
- dedup（script）：产出 unique:json → 给 digest.candidates
- enough（judge）：判定读 dedup.unique；产出 （无；判定成立 → 通过、不成立 → 失败） → 给 fetch（失败时走）、digest（通过时走）
- digest（block:digest@1）：必填输入 request；产出 digest:json → 给 publish.digest
- publish（script）：产出 page:json → 最后一步，没人再读它的产出

## 块（agent 节点的 uses 只能从这里选；共 13 个）
- `block:analyze@1`（分析站点） · agent site-analyst@1 · 用于示例 web-digest · 输入：request:text(必填) · 输出：plan:json
- `block:bad-check@1`（坏检查（样例）） · agent reviewer@1 · 输入：（无，可多带一个键） · 输出：out:file
- `block:build@1`（编码实现） · agent coder@1 · 输入：plan:tree(必填) · 输出：patch:tree
- `block:checker-missing@1`（缺检查（样例）） · agent reviewer@1 · 输入：（无，可多带一个键） · 输出：out:file
- `block:design@1`（需求拆解） · agent architect@1 · 输入：request:text(必填) · 输出：plan:tree
- `block:digest@1`（写摘要） · agent news-editor@1 · 用于示例 web-digest · 输入：request:text(必填) · 输出：digest:json
- `block:image-draw@1`（按提示词画图） · agent illustrator@1 · 用于示例 animal-bike · 输入：prompt:text(必填) · 输出：page:file
- `block:image-prompt@1`（写绘画提示词） · agent illustrator@1 · 用于示例 animal-bike · 输入：request:text(必填)、style:text(可省) · 输出：prompt:text
- `block:needs-network@1`（需联网（样例）） · agent reviewer@1 · 输入：（无，可多带一个键） · 输出：out:file
- `block:ops@1`（运维收尾） · agent reviewer@1 · 输入：report:file(可省) · 输出：merged:file
- `block:subflow@1`（子流程） · agent architect@1 · 输入：（无，可多带一个键） · 输出：out:tree
- `block:test@1`（测试编写） · agent reviewer@1 · 输入：request:text(必填) · 输出：report:file
- `block:verify@1`（检查验证） · agent reviewer@1 · 输入：patch:tree(必填) · 输出：report:file

## 检查节点（type: judge）的写法
- 数列表长度：`type: judge` + `test: { from: <上游>.<输出>, count: { gte: 3 } }`（也接受 gt/lt/lte/eq）
- 长度恰为 N：`test: { from: <上游>.<输出>, len: N }`（`len` 只接受一个整数，没有范围写法；要「至少 N」对列表用 `count: { gte: N }`、对数值用 `number: { gte: N }`）
- 看是否包含某段文字：`test: { from: <上游>.<输出>, includes: "agent" }`
- 相等：`test: { from: <上游>.<输出>, equals: "ok" }`；对阶段序号：`test: { from: stage.iteration, gte: 2 }`
- 判定是「成立 → 通过、不成立 → 失败」（`E_JUDGE_FALSE`）；`from` 只认普通节点的输出或 `stage.iteration`

## 页面（人打开的三个页面）

### /ui（画布）
- 是什么：把一条流水线画成方块和连线的页面。
- 怎么用：上方「样例」选一条现成的（或「打开 YAML」）；点方块在右侧看/改它的配置；画布下面的运行条在任何标签下都在：左边是流程开始节点声明的每个参数（填按类型、默认值预填），右边「运行」按这次填的值跑一次（页面用的是演示执行器）；「高级」里有导出、校验与运行时用的路径。
- agent 节点的「运行设置」里执行器只列这台机器装了的（没装的置灰、写「本机未安装」），旁边「重新检测」可再查一次；下面是「这台机器上的 provider」：地址 + 认证方式 + key，保存后只显示「已配置」，可「更换 / 清除」。key 只存本机 .forge/credentials/<节点 id>.json，跑节点时注入，不写 flows/、不进事件与记录；opencode 暂不支持在这里配 provider（可以存，但跑时不会注入）。
- 结果在哪看：画布下方的运行条选一次运行，方块会按状态着色；真正的结果去 /records。
- 块库末尾还有「归档」（type: archive）：它不跑进程，只按 include（如 ["**/*.html"]）把这次运行里其它节点写出的文件登记为产物；记录页能逐条打开与下载，也能一次下载全部登记产物成一个 tar（没有登记产物时那个按钮是灰的）。
- 管家生成的流程会再按「分工约定」检查一遍：能写死的步骤该用脚本、一个 agent 只做一件事、纯变换的 agent 步骤建议写 cache: reuse、末尾要有归档节点；这些只是建议，不影响校验通过与否，会在 YAML 上方逐条列出。

### /records（运行记录）
- 是什么：每一次运行的记录，列表一行一次。
- 怎么用：点一行看这次运行；上方是节点图，点任一方块在右边打开那一步的详情（状态、耗时、token 与费用、入参、出参、失败原因与修法、原始事件）；失败的步骤还会给出可复制的重跑命令 forge rerun。
- 结果在哪看：都在这一页；运行中的图会自己刷新。

### /homer（管家，AG-2 上线后）
- 是什么：在这个页面里直接问「这个流水线怎么跑、为什么这么设计」，管家按本仓库的材料回答并给出处。
- 怎么用：在输入框里提问，可带当前打开的 run；答案会列出引用的文件/小节或运行步骤。同一个页签下面有一个「生成流水线」框：一句话 → 管家写 YAML 并当场校验 → 可复制、下载，或「校验并保存」到 flows/（同名文件要先点覆盖）→「保存并运行」跑一次。
- 结果在哪看：对话就留在页面里，历史保存在项目的 .forge/homer/ 下；生成并保存的流程会出现在画布的「样例」列表里。
