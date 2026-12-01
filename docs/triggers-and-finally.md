# 触发、收尾与重试（#流水线:#39）

三件，都只作用于节点生命周期，不改"谁来推进"：推进仍然只有编排器。

## 1. Flow 顶层 `triggers`

```yaml
params:
  topic: { type: string, default: news }
triggers:
  - type: schedule
    cron: "0 8 * * *"               # 分钟 时 日 月 周（5 段）
    params: { topic: "morning" }    # 只写 flow 声明过的参数
  - type: manual                    # 默认：只能人手开
```

- **谁来起**：`forge serve` 进程里的调度器每 20 秒看一次时钟（第一次 tick 只记分钟），
  到了匹配的分钟就调用**同一个 `runLinear`** 起一次 run——没有第二条执行路径。
- **记在哪**：`run.start.payload.trigger = { type: "manual" | "schedule" | "webhook", cron?, at }`。
  人手 `forge run` 一定是 `manual`；`webhook` 这一版只认字段，没有 HTTP 入口。
- **防重复**：同一 flow 在同一分钟只起一次（进程内的 `seen` + `.forge/schedule/<flow>.last`
  记录上次触发的分钟）；上一次起的 run 还没结束时不会再起（`busy`）。
  **进程重启不补跑**：停机期间错过的分钟不会补，重启后的第一个 tick 只记当前分钟。
- **参数**：`trigger.params` 里只能是 flow 声明过的参数，值是字面量（模板与 `cred://` 都被拒），
  启动时与 `--param` 一样按声明类型合并、校验。
- **cron 子集**：数字、`*`、列表 `a,b`、范围 `a-b`、步长 `*/n` 与 `a-b/n`；不认名字（`MON`、`JAN`）
  与 `@daily` 这类宏，见到就是 `E_SCHEMA_INVALID`。时区是**服务器本地时区**。
  日（day-of-month）与周（day-of-week，0 和 7 都是周日）按「任一命中」处理（与常见 cron 相同）。
- `triggers` 只在 `flows/` 目录下的 `.yaml` 里被读到；其它目录不扫描。

## 2. 收尾：`on: {always: true}` 与节点 `finally: true`

- **`on: {always: true}`**（或 `on: always`）：一条兜底边——`pass`/`fail`/`error` 边都没匹配时走它；
  匹配时它不抢。这条边只能写 `{always: true}` 一个键。
- **节点 `finally: true`**：无论 run 怎么结束（成功、失败、中止），该节点都会**在退出前跑一次**
  （每轮一次，`stage.start` 的 `payload.finally: true` 标明）。它自己的失败**不改变 run 的最终状态**，
  但会在该节点的 `stage.end` 上记 failed，并把 `{stage, code}` 列进 `run.end.payload.finallyErrors`。
  `finally` 节点不受可达性约束；`on: always` 边指向的节点即使不写 `finally` 也算可达。
- 中止（人的 `forge abort`）之后不再跑收尾——中止就是停。

## 3. 节点级 `retry`

```yaml
  - id: fetch
    type: script
    retry: { count: 2, backoff_s: 5 }   # 再试 2 次，每次之前等 5 秒（默认 0）
```

- **只重试 `failed`**：超时（`E_RUNTIME_TIMEOUT`）与中止（`E_STAGE_ABORTED`）不重试。
- **每次尝试单独一对事件**：同一个节点、同一轮，每次尝试各写一条 `stage.start`（重试的那条带
  `payload.retry = <第几次尝试，从 2 起>`）与一条 `stage.end`（还有下一次时带
  `payload.retry = {attempt, of, next}`）。**轮次号不变**——重试不是进入新的一轮。
- 次数用完仍失败，才按失败处理并走边；`retry.count` 0–10，`backoff_s` 0–300。

## 4. script 节点也响应中止

`type: script` / `type: judge` 的节点现在与 agent 节点一样轮询中止请求：人中止后，脚本的**整个进程组**
被杀死，该次 `stage.end(failed, E_STAGE_ABORTED)` 带 `stoppedBy`，`run.end` 是 `aborted`。
（#36 里记录的"script 不轮询 ABORT"边界由此关闭。）
