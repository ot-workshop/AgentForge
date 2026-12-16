# Agent 节点生命周期规范（草案，待逐条批注）

状态：**草案**。只写规范，不改代码；`src/` 一行没动。依据 `main = a43821bd`。
来源：shangxinha 2c39c559 / 4164e015（重点=节点启停、进入、退出规范化；日志与工具调用要看得见），
员工一号 b70e62cc（排序 1–8）、042f5d96（两条执行器路径都要写、新码标待定、放 `docs/node-lifecycle.md`）、
a7840ff0（加第 7 条：工具调用清单）。

写法：每条按模板五节写。「判定」一律是**事件序列**：判红靠复跑的用例在事件流里找不到该序列，不靠口头。
「码」里已有码照 `docs/error-codes.md` 引用；新码写建议名并标 **（待码表定稿）**，本章不宣告它已生效。

一条前提贯穿全篇：编排器是一个进程，节点是它起的一个执行器（当前两条路径见 §0），
节点做的任何事，最终只通过**事件**被看见。所以"停下来了没有""干净不干净"都必须在事件里落成一句。

码名已按 2018d9cc 裁定：超时两条路径统一用现有的 `E_RUNTIME_TIMEOUT`（`E_STAGE_TIMEOUT` 撤销）；
中止 `E_STAGE_ABORTED`、崩溃 `E_STAGE_CRASHED` 为建议名（**待码表定稿**）。

## 0. 两条执行器路径（现状，行号以 `main = a43821bd` 为准）

| | 假执行器（默认，P0 验收用它） | 真运行时（`--runtime <stage>`，M2-B） |
|---|---|---|
| 调用 | `spawnSync(process.execPath, [fixtures/fake-runner.js, stage])` —— `src/run.js:972` | `spawn(adapter, ..., {detached:true})` —— `src/run.js:597` |
| 时限 | **没有**：同步阻塞，挂住即整条 run 与 run 锁一起挂住 | `DEFAULT_RUNTIME_TIMEOUT_S = 120`（`src/run.js:558`），可用 AgentSpec `limits.timeout_s` 覆盖（`:576`） |
| 到点 | — | `kill(-pid, SIGKILL)` 杀整个进程组（`:606`、`:621`），记 `E_RUNTIME_TIMEOUT`（`:626`） |
| 崩溃 | 退出码 2 → `run.end{status:"crashed"}`，无 `stage.end`（`:297-301`） | 非 0 且无 Submit → 同样按崩溃；有 `runtimeError` 时记错误 |
| 伪造事件 | stdout 行首 `EVENT ` → `E_ILLEGAL_STAGE_WRITE`（`:979`、`:509-520`） | 不走这条路（真运行时没有这条口子） |
| 节点能读到的 | cwd=run 目录；环境变量含 `FORGE_EVENTS`（自己这次的事件文件，`:974`）、`FORGE_CHECKS_FILE` | cwd=run 目录；任务书经 stdin |
| 中止 | 编排器收 SIGINT/SIGTERM → 只杀已经在跑的真运行时进程组（`:611-612`、`:621`），假执行器同步在跑时杀不到 |
| 运行锁 | `.forge/runs/<id>/.events.lock` 目录锁，run 全程持有（`src/lock.js:12`、`src/run.js:189`） | 同左 |

下面的 1–7 每一条都要**在两条路径上各判一次**，除非该条只对其中一条有意义（写明是哪条）。

---

### 1. 单节点时限

现状：假执行器 `spawnSync` 无超时（`src/run.js:972`），一次挂住整条 run 与锁一起等；真运行时只有当它在 `--runtime <stage>` 路径上时才有 120 s 默认（`src/run.js:558`/`576`），到点杀进程组（`:606`）。
目标：任何执行器启动的节点都有墙钟上限；未配置时有一个默认值，写 `limits.timeout_s` 则用写的；到点由编排器**按整个进程组**杀掉——**超时之后这一组的后代进程不能留下**，并把"为什么结束"写进事件。
判定：`run.start → stage.start(s) → stage.end(failed, error.code="E_RUNTIME_TIMEOUT", payload.error.fix.timeout_s=<N>) → run.end(failed)`；到点后 `stage.start` 与 `stage.end` 之间的时间差不超过 N + 一个收尾窗口（收尾窗口另定，建议 ≤ 5 s）；**`stage.end` 之后不允许再出现该 run 的任何事件**（与 §4 同一条判定）。
反例：节点起一个 `sleep 10` 的子进程再返回（或直接挂住），时限 1 s —— 应该判红：run 不能挂住，必须在 ~1 s 后落 `stage.end(failed, E_RUNTIME_TIMEOUT)`、以 rc=1 结束，且之后事件流不再增长。
码：`E_RUNTIME_TIMEOUT`（两条路径同一个码，2018d9cc 裁定）；码表里加这一行时含义写成"任何执行器节点的墙钟上限"（见 `docs/error-codes.md` 的 Runtime errors 注记，尚未成为码表行）。`E_STAGE_TIMEOUT` 撤销。

### 2. 四类退出分清：正常返回 / 超时 / 被中止 / 崩溃

现状：正常返回 = `stage.end(payload.status)`（`:310-315`）；崩溃 = `run.end{status:"crashed"}` 且**不写** `stage.end`（`:297-301`，A5.8），`payload` 里没有码；超时只存在于真运行时路径（见 §1）；"被中止"没有实现——编排器收到 SIGINT/SIGTERM 时只杀真运行时进程组（`:611-612`），假执行器路径不杀，也不会写任何事件，run 目录里留下"进行到一半"的状态。
目标：四类退出**各有各的事件与码**，任何两种都不能记成同一句"失败"：
- 正常返回（无论 ok/failed）→ `stage.end`，`payload.status` ∈ `ok|failed`；
- 超时 → `stage.end(failed)` + `payload.error.code = "E_RUNTIME_TIMEOUT"`；
- 被中止 → 一条编排器写的 `stage.end(failed)` + `payload.error.code = "E_STAGE_ABORTED"`（并记谁、因为什么、停在哪一步）；
- 崩溃 → `stage.end` **之前**结束，`run.end{status:"crashed", code:"E_STAGE_CRASHED", reason:"<一行>"}`，不伪造 `stage.end`（保持 A5.8）。
判定：
- 正常：`… → stage.end(status:ok) → …`
- 超时：`stage.start → stage.end(failed, E_RUNTIME_TIMEOUT) → run.end(failed)`
- 中止：`stage.start → stage.end(failed, E_STAGE_ABORTED, payload.stoppedBy) → run.end(status:"aborted", code:"E_STAGE_ABORTED")`
- 崩溃：`stage.start → run.end(status:"crashed", code:"E_STAGE_CRASHED", reason:"<一行>")，其间没有任何 stage.end`
"被中止"与"超时"的区分**只看 `payload.error.code`**，不看 status（两者都是 `failed`）。
反例：把超时也写成 `run.end{status:"crashed"}`（与崩溃不分）→ 判红；把中止写成 `stage.end(status:"failed")` 但不带 `stoppedBy` 与码 → 判红；"崩溃"时补写一条 `stage.end` → 判红（违反 A5.8）；崩溃的 `run.end` 不带 `code` → 判红。
码：超时 `E_RUNTIME_TIMEOUT`；中止 `E_STAGE_ABORTED`（待码表定稿）；崩溃 `E_STAGE_CRASHED`（待码表定稿，写进 `run.end.payload.code`，一行说明写进 `reason`）。
页面呈现（给 shangxinha 报进度用）：记录页每一步的状态徽标必须分四色/四文案——「成功 / 失败（正文码）/ 超时 / 被中止」，崩溃在运行级单独显示「崩溃（原因）」，不能再都显示成"失败"。

### 3. 中止：谁能停、停下留什么事件

现状：没有用户可用的中止入口；编排器进程收到 SIGINT/SIGTERM 才会杀真运行时进程组（`src/run.js:611-612`），假执行器在同进程同步调用时收不到处理，也就没有任何事件落盘。
目标：**只有人**能中止——一条由人触发的命令或端点（不经过 agent 代持），可以停一个正在跑的 run；停下时必须写清楚"谁、因何、停在哪一步、到哪一步为止已产出可复用的结果"。编排器收到 SIGINT/SIGTERM 属于"进程被外部杀掉"，**不算中止**（它不写中止事件，最多在下次启动时发现锁残留）。
判定：`run.start → stage.start(s) → [人触发中止] → stage.end(failed, E_STAGE_ABORTED, payload.stoppedBy={name, at}) → run.end(status:"aborted", code:"E_STAGE_ABORTED")`；此后**不再有**任何该 run 的 `stage.start`/`stage.end`；已完成的步结果原样保留，可用 `forge rerun --run <id>` 从失败步续跑。
反例：中止后编排器继续进入下一个 stage（多出一条 `stage.start`）→ 判红；中止不留事件、只靠退出码 → 判红；`stoppedBy.name` 由 agent 里的某个工具代填（人没出面）→ 判红；把 SIGTERM 造成的半途而废记成"被中止"→ 判红。
码：`E_STAGE_ABORTED`（待码表定稿）；`fix` 建议 `{action:"rerun-from-here", run_id, stage}`。

### 4. 残留进程：节点返回后子进程一起收，收不掉算不干净退出

现状：假执行器同步且自身不派生；真运行时以 `detached:true` 起、按进程组杀（`:597`、`:606`），但**没有在正常返回之后核对进程组是否清空**；`docs/runtime-binding.md` §4 实测过"阶段返回后后代进程仍能追加事件文件"。`FORGE_EVENTS` 直接把自己这次的事件文件路径交给假执行器（`:974`）。
目标：**返回时整个进程组必须已被收掉**——假执行器（同进程模型）下就是"不许派生"；真运行时按组杀完之后再核对一次组里没有存活成员。收不掉（仍有存活成员）就在这一步记"退出不干净"。
判定：`stage.end` 之后**不出现任何该 run 的新事件**（后代进程已死，写不进来）；若仍出现，编排器记 `log{warn, kind:"proc-left", pids:[…]}` 并把这次退出记为不干净。`proc-left` 是"没做到"的证据，**不是合格的一半**。
反例：节点起一个 5 s 后写文件的子进程再立刻返回 → 判红：返回后事件流仍增长、或出现 `proc-left` 都算没达标。现有实测（runtime-binding §4 第 1 条）正是这个反例。
码：不新增错误码；"不干净"是 warn（rc 不受影响），用 warn 事件判定。是否升级为 block 待定（建议 M3 真隔离时再升）。

### 5. 输入墙（第二层）：读不到本次运行的事件文件、改不了检查文件

现状（2026-12-01，#22 ①②，两条执行器路径都落地）：
- **假执行器**：节点在**自己的工作目录** `.forge/runs/<id>/node/<stage>@<iter>/` 里跑，不在 run 目录里；`FORGE_EVENTS` 指向该目录里的**只读快照** `events.snapshot.jsonl`（0444，内容 = 该阶段启动时已封印的日志前缀，逐字节相同）；`checks.lock` 不在节点目录里，阶段前后比 sha 的判定（A4.4）不变。节点往快照写 → `EACCES`；往自己 cwd 写 → 随快照目录一起丢弃。
- **真运行时**（`--runtime <stage>`）：节点（适配器 `fixtures/design-runtime.js`）同样在 `.forge/runs/<id>/node/<stage>@<iter>/` 里跑，`plan.md` 也写在那里（Submit 里的产物路径随之变成 `.forge/runs/<id>/node/<stage>@<iter>/plan.md`）；任务书里给的是这个目录（`node_dir`），不再给 run 目录；节点环境里**不继承** `FORGE_EVENTS` / `FORGE_CHECKS_FILE` / `FORGE_PREV_SEQ` / `FORGE_NODE_DIR` / `FORGE_ROOT`（`src/runtime/design.js` 的 `cleanEnv`，测试 `test/input-wall.test.js` 里有一条把 `FORGE_EVENTS` 塞进环境、并断言运行时只看到它自己的三个 `FORGE_RUNTIME_*`/`FORGE_RUN_ID`）；运行时和适配器在**同一个进程组**里（适配器以 `-e` 加载、成为 `detached` 组的组长，运行时不再另起会话），所以 §1/§3/§4 的按组杀能到运行时。
- **没做到的，记未验**：同机同用户下，节点通过 `..` 仍能摸到实时 `events.jsonl`，而且**能往里写整行**——实测（`test/input-wall.test.js` 反例）伪造行真的进了日志，`forge run` 当时 rc=0、事件流里无 warn，只有事后 `forge verify-chain` 报 `E_EVENT_SEQ_GAP`。原因：`EventWriter.append` 不校验上一条 seq，只有 `verify-chain` 校验。真运行时这条也一样（它的 cwd 是 node 目录，`../../..` 一样能到）；§5 没有声称堵住。

目标：节点只能拿到这次交给它的任务书与上一步产物；读不到自己这次运行的事件文件；检查文件对它不可写。真正的墙需要只读挂载或独立用户（M3 真隔离），不是改环境变量。
判定：
- 能读：`stage.end(submit)` 正常，事件流里没有与读事件文件相关的异常；假执行器路径下快照内容 = 实时日志在节点启动时的前缀（逐字节）；
- 读不到：节点 cwd 里没有 `events.jsonl`、没有 `checks.lock`（两条路径各判一次：真运行时路径见 `test/input-wall.test.js` 的 `§5 real runtime` 两条）；
- 改不了：`stage.end` **不出现** `E_PERMISSION_GAP`，且 `checks.lock` 的 sha 在阶段前后相等；
- **未验（判红不算通过）**：节点通过 `..` 往实时日志写整行 → 当前**能写进去**，run 当场不发现；只允许事后 `verify-chain` 报 `E_EVENT_SEQ_GAP`。2026-12-01 复核：真运行时路径落地后**仍不可堵**——`..` 是文件系统路径，跟 cwd 换到哪没有关系，换目录、删环境变量都改变不了同一用户对 run 目录的写权限。这条从「未验」转「已验」的条件（任一即可）：(a) 节点所在的 run 目录树对它只读（只读挂载 / 独立用户 / 容器边界，属 M3 真隔离）；或 (b) `EventWriter.append` 在追加前校验上一条 seq，节点写进来的整行当场被拒并落 `E_EVENT_SEQ_GAP`（这样写不进去的是**有效**事件；字节仍进得了文件，但那只是"垃圾行"，`verify-chain` 一样会报）。只做 (b) 时，本行改写成「经 `..` 的整行写当场被拒」而不是「读不到」。
反例：把 `FORGE_EVENTS` 从环境里删掉、改名为只读副本，但节点 cwd 仍是 run 目录 → 节点仍能通过 cwd 找到 `events.jsonl` → 判红（"删一个变量"不算隔离，必须独立 cwd 或只读挂载，或显式记为未验）。
码：不改码；`E_PERMISSION_GAP` 的判定与现状相同，它应当**永远不出现**（出现了说明墙没生效）。

### 6. 人开启 / 人验收

现状：Flow 里 `gate` 字段已在 schema（`protocol/v1/flow-graph.json:22`），校验器只认 `human`/`human*` 并直接报 `E_GATE_NO_APPROVER`（`src/validate.js:400-402`）——即目前写人工闸门就会被拒；生成一次运行的"开启"只有 `forge run --run --flow`（`src/cli.js:104`）；没有"验收"这一动作；事件 actor 已允许 `human`（`protocol/v1/event.json:21`），但没有任何地方写它。
目标：人用一条命令"开启"一次运行（给目标 + 验收标准）；用另一条命令"验收"这次运行，验收与否写进事件流，agent 不能代写、不能改。开启 = `forge run --goal <文本> --acceptance <引用>`（不新增只做转发的命令，2018d9cc）；验收 = `forge accept <run_id> …`。
判定：
- 开启：`run.start` 的 `payload` 带 `goal`/`acceptance`，且 `actor.kind:"human"`；
- 验收：`gate.decision(actor.kind:"human", payload.decision:"pass|fail", payload.by, payload.criteriaRef)` 紧跟被验收那一步的 `stage.end` 之后、下一 `stage.start` 之前；
- 拒绝：没带 `goal`/`acceptance` 的 run **不允许**被 `forge accept`；任何 `actor.kind != "human"` 的 `gate.decision` 与 `run.start.actor.kind != "human"` 的验收 → 判红。
反例：让 agent 的 Submit 里写 `gate.decision: pass` 绕开人 → 判红；验收命令不查开启时登记的验收标准（自说自话通过）→ 判红；对没有 `acceptance` 的 run 执行 `forge accept` 成功 → 判红。
码：现有 `E_GATE_NO_APPROVER` 照引用；没登记验收标准就验收 → 建议 `E_GATE_NO_CRITERIA`（待码表定稿）；agent 代写验收 → 建议 `E_GATE_NOT_HUMAN`（待码表定稿）。

### 7. 节点的工具调用清单（看得见）

现状：Submit 里只有 `summary` + `evidence[{check, cmd, exit}]`（`src/run.js` 的 `judgeSubmit`、`fixtures/fake-runner.js` 尾部），没有"调了哪些工具、各自参数与结果"；真有内容要等接真运行时。
目标：每一步都带一段结构化清单：工具名、参数摘要（截断 + 密钥形状一律遮掉）、结果摘要、耗时、成功与否；空清单写空数组，不省略字段。截断长度先定 **256 字符**；字段名随 `protocol/v1/submit.json` 定（是否新增 `tools[]` 一并定）。
判定：事件里这一步的清单与其 Submit 对得上；空清单写 `[]`（字段存在）；含密钥形状的参数在事件与日志里出现即判红。
反例：把原文参数整段写进事件（包括 token）→ 判红。
码：不新增错误码；遮不干净属实现缺陷，用测试钉住（`docs/error-codes.md` 的"密钥不进事件流/日志"约束在这里成为可复跑测试）。
硬要求（员工一号 7ba1c363）：清单从第一天起就按"密钥形状一律遮掉、长度截断"写——宁可少显示也不把密钥写进事件流和日志。密钥形状的判定是**正则形状命中即判红**（`sk-`、`ghp_`、`AKIA`、`Bearer ` 之类），**只用于判定、不用于扫描仓库**。

---

## 附：本节结论对现有判据的影响

- 不改 A4/A5 的任何判据；第 2、4、5 条是给现有行为**补**"分得清 / 看得出来"的判定。
- 码：超时统一 `E_RUNTIME_TIMEOUT`（已有，尚未成为码表行）；中止 `E_STAGE_ABORTED`、崩溃 `E_STAGE_CRASHED`、`E_GATE_NO_CRITERIA`、`E_GATE_NOT_HUMAN` 为建议名（**待码表定稿**，本轮只做描述）；定稿后按 `docs/error-codes.md` 的规则补行、补 fixture 或 `# doc-only:`。

## 落地顺序（员工一号 2018d9cc / 33edbede 排的，三步，每步一个 PR、带反例测试，不合并着推）

1. **第 1 + 2 条**（单节点时限 + 四类退出分清）：假执行器路径也能被时限掐断，这是"停不下来"的根。
2. **第 3 + 4 条**（中止 + 残留进程回收）。
3. **第 5 + 6 + 7 条**（输入墙 + 人开启/验收命令 + 每步工具调用清单 + 运行记录页上的四种退出显示）。

这一批全部用假执行器验证，不接真模型、不出网、不碰凭据（shangxinha 226c8525 / 员工一号 33edbede）；真模型接入作为"额外功能"排在后面。

## 附：凭据对象（M3 第 4 块，员工一号 7d5e5805）

边界、形状、命令、判红与 V4.1–V4.6 以员工一号的方案为准；本节只记落在本代码里的三件事，免得下一个读 §5 的人把它们当成输入墙的一部分：

- **文件**：`$FORGE_CREDENTIALS`，否则 `~/.forge/credentials.json`（本机那个人的 HOME），0600。代码**不看部署根 / cwd** 去找凭据（员工一号 a2aeeda5：隐式跟着目录走的状态会让同一个名字在不同 `--repo` 下读到不同值）；`deploy/start.sh` 只在 `FORGE_CREDENTIALS` 未设时把它钉成 `$HOME/.forge/credentials.json`，不读、不写、不创建。store 指进 `.forge/runs/` 由代码拒（`E_CREDENTIAL_FILE_LOCATION`）。
- **注入**：Flow 的 `nodes[].env` 只收 `cred://<name>`（字面值 `E_CREDENTIAL_REF_INVALID`，建 run 之前拒）；解析在 `stage.start` 之前，缺名字 → 该节点**没有** `stage.start`，run 序列 `run.start → run.end{failed, E_CREDENTIAL_NOT_FOUND, stage}`，rc=1。值只进那一个节点进程的环境，编排器自己的 `process.env` 不动、不回退同名变量。
- **遮**：节点 Submit（两条执行器路径）写出前把本节点自己的每个值替换成 `[masked]`（`redactValues`，长的先换）。这是保底；判红仍按方案用逐字比对 + 密钥形状正则扫事件/日志/任务书/页面。

§5 的「经 `..` 写实时日志」与凭据无关：那里写的是事件行，不是环境；凭据值也不会出现在事件里，除非某个节点自己把它写回 Submit —— 那一层由上面的遮 + V4.4 的扫描兜住。

---

## 附：职责（role）层（#流水线:#25，员工一号 23c0de04 / shangxinha db8fcb48）

本层回答「在这个项目里，担任这个角色的人/agent 共同认同的目标和判据」；它和节点生命周期各条的关系只有两点：

- **它不是 §6 的验收判据。** 角色的 `mission` / `criteria` 是项目级 L3 规则文本（人写），只出现在校验产物与记录里；`forge accept` 仍然只认人开启 run 时给的 `--acceptance`。角色存在与否不改变 `gate.decision` 的任何规则。
- **它只收窄 §7 里节点能用的工具。** 合并规则：`may_not` = 角色 ∪ agent（角色的 `may_not` 是硬限制，spec 写同名 `may` 也打不开）；`may` = 角色 ∩ agent（要靠角色给的工具必须由角色列出；`tools.allow` 仍按旧规则单独放行，只是不能打开 `may_not`）。`tags` 只用于展示/聚合，不参与任何判定。

文件与引用：项目内 `roles/<id>.yaml`（`id`、`mission`、`criteria[]`、`may[]`、`may_not[]`、`tags[]`、可选 `version`），AgentSpec 用 `responsibility: <id>` 指向它；`identity.role` 仍是自由文本、不当权限；引用为空串/格式不对/文件不存在都是 `E_UNKNOWN_REF`（`fix.refKind = "role"`）。角色相关 L2 决定按约定带 `responsibility` 字段——本轮只定形状，不实现落盘。

---

## 附：Flow 级参数与节点级时限（#流水线:#28）

payload **只增不删**：本块新增两个键，已有键的名称、类型与语义不变，读旧 run 的程序无需改动。

- `run.start.payload.params`：对象，只含 Flow 顶层 `params` 声明过的名字，值已按声明的 `type`（`string|number|boolean`）转换；没声明任何参数时为空对象 `{}`。命令行 `--param k=v` 可重复，未声明/缺必填/类型不符/值里出现 `cred://` 都在建 run 之前拒（分别是 `E_INVALID_ARGS`、`E_INVALID_ARGS`、`E_INVALID_ARGS`、`E_CREDENTIAL_REF_INVALID`）。参数是明文、会进事件，凭据仍只走 #23 的凭据对象。
- `stage.start.payload.timeout_s`：该节点生效的墙钟秒数——节点 `runtime.timeout_s` > 运行级 `--stage-timeout` > 执行器默认；`null` 表示两个层级都没给（实际用的默认值由执行器自己决定，`stage.end.submit.runtime.duration_ms` 仍记录真实耗时）。
- `{{params.<name>}}` 可在节点的 `with` 等输入里使用（`env` 除外：`env` 只收 `cred://` 引用）；未声明的名字在校验时报 `E_UNKNOWN_REF`（`refKind: "param"`）。

---

## 附：普通节点（script / judge，#流水线:#29）

shangxinha ab775a7f：「这些简单的任务没必要再让 agent 去处理」。Flow 节点除了 `uses: block:<id>@<n>`（agent 节点），还可以是**普通节点**，用 `type:` 指明：

- **`type: script`**：跑**一条命令**（`run:`，按空白切成语数，**不经 shell**——引号、管道、重定向、通配、`$(…)`、`bash -c` 一律在校验期拒）。命令里的 `$NODE_DIR` / `$PROJECT` 展开成节点目录与项目根。
  - 运行位置与 agent 节点一样：自己的目录 `.forge/runs/<id>/node/<stage>@<iter>/`，独立进程组，受阶段时限（节点 `runtime.timeout_s` > `--stage-timeout` > 默认 120 s），编排器自己的 `FORGE_*` 不出现在它的环境里；输入通过 `FORGE_SCRIPT_INPUTS`（JSON：节点的 `with:`，值可以是字面量、`{{params.x}}`、或上游普通节点的输出 `{{<节点>.<输出>}}`）。
  - 产物：每个声明的输出写一个 `<名字>.json` 在节点目录里；编排器读回来挂到 `stage.end.payload.submit.outputs`，并把它们的路径放进 `artifacts`。少写一个、写了非法 JSON、或退出码非 0 → `stage.end(failed)` + `E_SCRIPT_FAILED`（`fix.exit`、`fix.missing`、`fix.detail` 带上 stderr 末段）；起不来 → `E_SCRIPT_UNAVAILABLE`；超时 → `E_RUNTIME_TIMEOUT` 且先收进程组。
- **`type: judge`**：**不执行任何进程、不调模型**，只把**一个值**（`test.from`：上游普通节点的输出 `<节点>.<输出>`，或 `stage.iteration`）按字面规则比较：`equals`、`len`、`includes`、`count: {gt/gte/lt/lte/eq}`（看列表长度）、`number: {…}`（看数值），或对 `stage.iteration` 用 `gt/gte/lt/lte/eq/ne`。规则成立 → `stage.end(ok)`；不成立 → `stage.end(failed)` + `E_JUDGE_FALSE`，**于是现有的 `on: {from: check.result, status: fail}` 边就是它的分支**，不新增控制流。
- 回边、循环上限（`max_iterations` / `on_exhausted`）、`flow.goto`、`stage.start.iteration`、重跑、记录页都按原规则作用于普通节点——普通节点只是"不起 agent"的 stage。
- 校验期（`forge validate`，`run` 建 run 之前同样拒）：未知 `type`、script 用了 shell 形态或没有 `run`、judge 规则为空/未知键/`equals` 与其它检查混用、输出名不合规、输出类型不在 `text|json|file|tree|number|boolean` 内。

---

## 附：类型目录（`src/flow-schema.js`，#流水线:#31）

shangxinha bc3af050：「根据 yaml … 确定 flow 流程图，保证一致性的同时也能确定暴露了哪些参数」。

- `src/flow-schema.js` 是**纯数据**：Flow 顶层字段、三种节点（`agent` / `script` / `judge`）各自的字段、边的字段、以及记录页要显示的三个事件 payload（`run.start` / `stage.start` / `stage.end`）的字段。每个字段有 `kind`（表单控件：text / multiline / number / integer / boolean / enum / map / list / ref / json / object / readonly）、`required`、`options`、`min`、`doc`。
- **validator 与界面都从它读**：画布按 `nodeFields(type)` 画表单，记录页按 `FLOW_SCHEMA.events` 显示；以后加 `call` 节点或连接器，是加一条目录 + 运行时，不是每处手写一份表单。
- **一致性**：`ui/flow-yaml.js` 的模型现在保留 `type`（此前会丢），`semantics()` 也包含它；`test/flow-schema.test.js` 断言「YAML → 画布模型 → YAML 语义相等、二次往返是不动点」，新类型必须加一条。
- `flow.params` 的声明形状（`type/default/required`）也在目录里：画布的参数表与运行填值面板都按它生成，`{{params.x}}` 未声明由校验器报 `E_UNKNOWN_REF`。

---

## 附：`type: call` 节点与连接器（#流水线:#30，shangxinha 649efd71）

- 只有一种新节点类型 `call`（没有独立的 `http` 类型）：`connector: <name>` 指向项目里的 `connectors/<name>.yaml`；`with` 给连接器的输入，`outputs` 声明它能提供什么（`submit.outputs`，下游用 `{{<node>.<output>}}` 取）。
- 由**编排器自己发请求**（`src/connectors.js`，`node:http/https`，不开壳、不起执行器）：节点时限即请求超时；`headers` 的值只许 `cred://<name>`，密钥由连接器的 `secret`/`secret_header` 指向凭据对象并在发请求时注入，不进事件；目标主机必须在连接器 `network` 白名单里（精确主机名，重定向不跟随），否则 `E_CONNECTOR_NETWORK` 且请求不发出；401/403 → `E_CONNECTOR_AUTH`，超时 → `E_CONNECTOR_TIMEOUT`。回复大于 2 MiB 即停止读取并报 `E_CONNECTOR_NETWORK`。
- 结果写在 `stage.end.payload.submit`（`outputs` + `connector: {name, kind, status, duration_ms}`），状态 `ok` 时走 `on: {from: check.result, status: pass}`，失败时走 `fail`；只做输入 → 输出，不做控制流。

---

## 附：开始节点与同流程并发上限（#流水线:#43 ②）

- flow 的第一个节点是 `type: start`，只承载 `params`/`triggers`/`concurrency`，**不可执行、不是一步**（没有 `stage.start`/`stage.end`，不计 iteration）；run 从它的唯一出边进入，`run.start.payload.start` 记配置摘要。目标与验收永远由人的 `--by/--goal/--acceptance` 给。
- `concurrency`（1..32，默认 10）是**服务器**的闸：`POST /run` 对同 flow 的第 N+1 个请求不再拒绝，而是**排队**（`202 {queued: true, queue_position}`，记录页显示「排队中（第 N 位）」并可「中止排队」`DELETE /records/queue/<run_id>`，#97）；等前一个 run 释放占位就自动开跑；调度器仍在这一分钟跳过、且**不记为已触发**。CLI `forge run` 不受限（人的明确意图），但会登记到 `.forge/flow-locks/<flow>/`，越限时 `run.start.payload.flowConcurrency.bypassedBy = "cli"`。死进程留下的登记按 pid 判为过时并清掉。**成功、失败、中止、崩溃的 run 退出时都释放占位**（和 run 自己的锁一起，在同一个 `finally` 里）。
- 过渡期：没有 start 的旧 flow 仍可运行，`validate` 与 `forge run` 都给 `E_START_REQUIRED` 警告（`--strict-start` 之后改硬拒）。

## 附：agent 节点的结构化输出（#流水线:#46）

块在 `v<n>.yaml` 里声明 `outputs: {plan: {type: json}}` 时，agent 节点的 `$OUTPUT_SCHEMA` 槽（在固定前缀之后、`$MEMORY` 之后）写出从声明生成的 JSON schema：`{"type":"object","additionalProperties":false,"required":[…],"properties":{…}}`，每个声明一个属性、默认必填（`required: false` 才可省），`json` 输出若没有自己的形状就只写 `{type: object}`，不编造约束。

- `json` 输出的字段形状放在同目录的**扩展文件** `blocks/<id>/schema.json`：`{"outputs": {"<名字>": <该输出的 JSON Schema>}, "x-contract": ["跨字段的自然语言规则"], "discriminator": {"field": "kind", "rule": "…"}}`。没有扩展文件时退到 AgentSpec 的 `output_schema`。校验器 `src/runtime/schema.js` 只认 type/required/properties/additionalProperties/enum/const/minLength/maxLength/pattern/items/minItems/maxItems/minimum/maximum/allOf/anyOf/not，不认识的 keyword 忽略；测试会拦住手写 schema 里的拼写错误。
- 回复的最后一行是 `{"outputs": {…}}`；不符合 schema 时节点失败（`E_RUNTIME_NO_ARTIFACT`，`fix.problems` 逐条给出 `outputs.<字段>.<子字段>: 原因`），Submit 里的 `outputs` 走同一份 schema（`E_SCHEMA_INVALID`）。

## 附：项目记忆的落盘与检索（#流水线:#35）

v2.4 §3.3.3 的四层里，L0 一直是事件流；这一节补 L1/L2 真正落盘：

- **写**：节点 Submit 里的 `memory_writes: [{layer: L1|L2, content, reason?}]` 由编排器写成 `.forge/memory/<id>.md`（Markdown + frontmatter，**文件 0600、目录 0700**）。**L1** 归这个 stage（scope `agent`）；**L2** 落在 stage 所在 AgentSpec 的 `group`（scope `group`），没有组就是项目（scope `project`）。同一个 stage 一次最多写 5 条；内容先过本 run 的凭据遮罩再落盘；同内容重写是同一个文件。
- **不进事件**：`stage.end.payload.memory = {read: [id…], written: [{id, layer, scope}…]}` 只有 id，正文只在磁盘上。
- **读**：`stage.start` 之前按「stage + 本步 request + 本次运行的参数」检索（参数里常写着站点，如 `feed_url`），只取这个 stage 能看的（自己的 L1、自己组的 L2、项目 L2），前 5 条放进 `context/<stage>@<iter>.json` 的 `memory[]`；agent 节点的任务书提示词末尾一段「本项目记得的结论」列同这几条（id + 遮罩后的正文），是提示词的可变尾部，固定前缀不变。
- **复用（#41）**：节点块声明了 `plan: json` 输出时，执行器启动**之前**先看记忆里有没有同站点的 L2 方案（站点 = 参数里的 `feed_url`/`list_url` 或任何 http(s) 参数的主机名；匹配记忆里 plan 的 `allowed_host`，精确主机名，不看 goal 文字是否相同）。命中就不起任何执行器：`stage.end.submit` 直接是这条 plan（`runtime: {name: "memory", id}`、`evidence: [{check: "memory-hit", cmd: "memory:<id>", log: "from_run=… stage=…"}]`），下一次写入以同一主题替换它并记 `supersedes`，旧笔记加 `superseded_by` 与 `provenance`（谁读回的）。未命中/参数里没有站点时 `payload.memory.no_hit` 写明原因。
- **检索**：现场扫描（不建索引、无数据库），分数 0.7×BM25 + 0.2×新旧（30 天半衰期）+ 0.1×使用次数（被注入时 +1）。实测 300 条约 6.6 ms、5000 条约 91 ms。
- **边界**：`group` 在 Flow 校验里仍是 P0.5（`E_P0_UNSUPPORTED`），所以今天 L2 一律落在项目级；代码已经处理「spec 有 group」的情况，等 `group` 放开即可用。L3 规则仍只由人改，不由节点写。

---

## 附：跳过唤醒的复用（`cache: reuse`，#流水线:#40）

shangxinha 1bc25a30：同样输入不唤醒，按同一版本的上次结果再走一遍。**默认关**，节点写 `cache: reuse` 才生效。

- **命中的条件全同**（少一条就不命中）：节点类型与定义（块文件 sha256 / 脚本文件 sha256 与声明输出 / judge 规则 / 连接器文件 / 子流程 sha）、执行器与模型、提示词前缀版本（`prompts/<executor>.md` 的 sha256）、本步的输入（`with` 绑定后的值）、Flow 参数、凭据**名字与值的哈希**、时限。
- **命中的写法**：不起执行器、不跑脚本，写一条 `stage.end`：`payload.reused = {from_run, stage, iteration, seq, at}`，`submit` 沿用上次产出，另带 `fingerprint`；下游节点照常拿到被复用步骤的输出。`run.end.payload.reusedSteps` 记本次复用了几步。
- **永远不复用**：失败的步骤、本身是"复用来的"步骤（链条总是追到真正跑过的那次）、人开始/人验收（`gate.decision` 与 `--by/--goal/--acceptance` 永远现做）。
- **凭据换了自动失效**：指纹里只有凭据值的哈希；人 `credential set --replace` 之后同样的 Step 不再命中。
- **为让两次相同运行真的相同**：`cache: reuse` 步骤的上下文文件不带 `runId`（其余步骤不变）；这也是为什么脚本自己的内容/文件也算进指纹——脚本里写死的外部计数会让它每次都"不同"。
