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
