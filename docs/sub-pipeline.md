# 子流水线节点 `type: pipeline`（#流水线:#36）

一句话：**一个节点 = 一次独立的子 run**。父 run 在自己的事件链里只记这件事的结果摘要；
子 run 有自己的 run 目录、事件链、manifest，可以单独打开、单独校验、单独重跑。

```yaml
  - id: nightly
    type: pipeline
    pipeline: flows/daily.yaml      # 必填：项目内的另一个 flow
    version: sha256:<64 hex>        # 可选：这次调用针对的字节（见「版本」）
    with:                           # 子 flow 顶层 params 的取值
      source: "{{params.source}}"   # 父的参数；也可以是 {{node.output}} 或字面量
    wait: blocking                  # 默认 blocking；async = 起了就走
```

## 父里记了什么

- `stage.start.payload.pipeline = { path, sha256, version, wait }`：调用那一刻子 flow 的
  相对路径和内容 sha256；`version` 是节点上写的钉（没有就是 `null`）。
- `stage.end.payload.submit.outputs.sub_pipeline`：
  - blocking：`{ run_id, status, code? }`，`status` 是子 `run.end` 的 status；
  - async：`{ run_id, status: "running", wait: "async" }`。
- 子 run 的 `run.start.payload.parent = { run_id, stage, iteration }`（父的 run、节点、轮次），
  它的 manifest `flow.sha256` 与父 `stage.start.payload.pipeline.sha256` 是同一份字节。
- 子 run 的名字是 `<父 run>-<节点>[-<轮次>]`（轮次 > 1 才有后缀），重名且已结束的子 run 顺延
  `-2`、`-3`……；同名却仍在跑的 run 不会被覆盖，节点报 `E_SUBPIPELINE_NOT_FOUND`。
- `GET /records/runs` 每行带 `parent`（父 run 的 `{ run_id, stage, iteration }`，或 `null`），
  记录页可以把子 run 和父 run 连起来看。**async 的父 `run.end=ok` 不代表子成功**：子行的
  `status` 自己说它还在跑，还是成功/失败。

## 失败

- 子 run 失败（blocking）→ 父 `stage.end(failed)`，错误码 `E_SUBPIPELINE_FAILED`，
  `fix` 里点名 `run_id` 和子自己的失败码；`on: {status: fail}` 边照常走。
- 子 flow 不在项目里 → `E_SUBPIPELINE_NOT_FOUND`（结构化；不建 run）。
- `version` 对不上 → `E_FLOW_VERSION_MISMATCH`（不建 run）。

## 版本

`version: sha256:<hex>` 钉的是「这次调用要跑的字节」。目前**没有历史版本存储**：只有
当前 flow 的 sha256 与钉一致时才能跑；否则 `E_FLOW_VERSION_MISMATCH`。也就是说，
`version` 能证明「跑的是我写这个钉时的那份内容」，不能回放旧版本。

## 中止

人对父 run `forge abort` 时，在跑的子 run 会收到**它自己的** abort 请求（同一份
`ABORT` 文件、同一条 §3 路径），原因是父被中止。子 run 已结束的不动。

> 已知边界：script 节点当前不轮询 ABORT（它在自己的时限内跑完），所以子 run 收到请求后
> 可能仍以 `ok` 收尾；节点级的中止行为与脚本节点一致，没有额外的强制停止。

## 校验

- `wait` 只接受 `blocking` / `async`，其它值是 `E_SCHEMA_INVALID`；
- `pipeline` 必须存在（`E_SUBPIPELINE_NOT_FOUND`）；
- `pipeline` 节点没有 `run` / `uses` / `test` / `connector` / `inputs` / 自己的 `outputs`；
- 旧的 `block:subflow@1` 只是保留、不执行：不要再用它搭子流水线。

## 例子

`test/fixtures/pipeline/` 下的 9 个小 flow 是测试用的（parent / child / fail / async / abort /
version / bad-wait / missing）。跑法：`node --test test/pipeline.test.js`（全部假执行器，无网络）。

## 任务 DAG 调度：`tasks:`（#流水线, 2026-12-20 shangxinha「有联系的流水线之间如何规划任务串行调度约束，无关联任务保持并行」）

一个 `type: pipeline` 节点可以不起一条子流水线，而按一份**任务清单**起多条：

```yaml
  - id: do-domains
    type: pipeline
    tasks: "{{planner.tasks}}"    # 必填：解析成 JSON 数组（planner 节点的 json 输出或 --param）
    tasks_max: 4                  # 可选，默认 4，1..16：同时最多几个任务
```

清单里每个任务是一个对象，一个任务 = 一个子 run（`<父 run>-<stage>-<任务 id>`）：

| 字段 | 说明 |
| --- | --- |
| `id` | 可选（小写字母开头，a-z 0-9 `-`，≤32）；缺省用 `<domain>` 或 `task-<n>` |
| `domain` | 子流水线域：`flows/<domain>.yaml`；没有该文件时匹配 `flows/<domain>-*.yaml`（如 `frontend` → `flows/web-frontend.yaml`） |
| `flow` | 直接写子 flow 路径（优先于 `domain`） |
| `task` / `request` / `params` | 交给子 flow 的参数：`params` 整体给出，否则 `{task, request}`（字符串里可写 `{{params.x}}`） |
| `depends_on` | 依赖的任务 id（或 0 起下标）列表：这些任务都 ok 后本任务才起 |
| `writes` | 本任务要改的文件列表：**后写的任务自动依赖先写的任务**（同一文件两个写任务永远串行） |

调度规则（`src/task-dag.js` + `run.js` 的 `runTaskDag`）：

- 只有依赖全部 ok 的任务才能起；同时最多 `tasks_max` 个 → 无关联的任务同时跑，有依赖的按序跑。
- 依赖环、未知依赖 id、非数组 → 节点 `failed`，错误 `E_TASKS_INPUT`，不建任何子 run。
- 任一任务失败 → 它的下游标 `blocked`（不建子 run、不再等），无关分支照常跑完；
  节点 `failed`，错误 `E_TASKS_FAILED`（`fix.tasks` 列出失败/被阻塞的任务 id）。
- 节点 `stage.end`：`payload.tasks: true`，`submit.outputs.sub_pipeline = { tasks: [...], ok, failed, blocked, max }`，
  `tasks` 按清单顺序，每项 `{id, domain, flow, status, run_id?, code?, deps, ...}`。
- 每个任务是一个普通子 run（`run.start.payload.parent = {run_id, stage, iteration}`），
  有自己的事件链和 manifest，可以单独打开 / 校验 / 重跑。

### 校验

- `tasks` 必须是 `"{{…}}"` 模板；与 `pipeline:` / `parallel:` 互斥；`tasks_max` 是 1..16 的整数。
- flow 的 `validate` 不检查 `tasks` 指向的子 flow 是否存在（它是运行时数据），
  单个任务的 `flow` 不存在时该任务失败（`E_SUBPIPELINE_NOT_FOUND`），其它任务照常。

### run 锁的 stale 清理

`.events.lock` 的 `owner.json` 里 pid 已不在本机进程表里（编排进程死了、被 kill、并行子 run 的父崩了），
这个锁算 stale：下一个取得锁的人清掉它并接管（`owner.json` 记 `staleCleared: true`）。owner 还活着时照旧
`E_EVENTS_LOCKED` 拒绝。没有 pid 的旧锁保守当作活着。
