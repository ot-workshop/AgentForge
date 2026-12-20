# Error codes (forge.protocol/v1)

Every error emitted by `validate`, `run` and `verify-chain` has exactly six keys:
`{code, severity, locatable, path, ids[], fix}`. `fix` is a machine-readable next
step; `null` means "no candidate could be computed" and is written explicitly.
Uncaught internal crashes are not in this table: exit code 2 + one stderr line.

`severity: block` → exit code 1. `severity: warn` → exit code 0, shown in output.

`class` is one of:

- `rule` — validation rule; has a fixture, or is listed in `# doc-only:` in the tsv.
- `sequence` — must be produced by an event stream; its criterion is appendix A5.
- `runtime` — produced at run/request time; its criterion is appendix A2.4/A4.6/A5.12.

### Fixture column `—`, and why

- `E_ILLEGAL_JUMP` [P0.5] — no P0 trigger source: under the back-edge definition,
  the entry edges of `illegal-jump.yaml` (`start -> b`, `start -> c`) land in the
  candidate family and cannot be told apart from a legal "enter this loop" edge
  (v2.4 A12.4; 员工一号 ab6557a6 第 8 条). The tsv keeps `# doc-only:
  E_ILLEGAL_JUMP`; `fixtures/illegal-jump.yaml` registers `{E_MISSING_EXIT, E_CYCLE}`
  — same code set as `missing-exit.yaml`, a different shape (one loop with two
  back edges, both unbounded).
- `E_LIMIT_UNBOUNDED` — produced by the **runtime** only: a loop that jumps more
  than `max_iterations` times ends with `stage.end status=failed` and this code
  (rc=1). The validator does not emit it (`# doc-only: E_LIMIT_UNBOUNDED`): a loop
  on which a back edge lacks a positive integer `max_iterations` is `E_CYCLE`, and
  a 100000 bound is a large value, not an unbounded one (#流水线:#10).

`E_CYCLE` is decided per strongly connected component (#流水线:#10, 员工一号 第 13 条
aadab14f): a back edge already carrying a positive integer `max_iterations` is
taken first, then the first edge whose removal leaves one endpoint reaching the
other; if any back edge so taken lacks a positive integer `max_iterations` the SCC
reports one `E_CYCLE` and `ids` is the closed node list starting at that back
edge's source (`[a, b, a]`, every step a real edge). A self-loop without a
positive integer `max_iterations` is `E_CYCLE` with `ids: ["u","u"]`.

#流水线:#10 第 15 条 (员工一号 a9da62b8): one loop is closed by one back edge; two
loops that share a single back edge are bounded by the runtime's counter (the
same `loopId`, stop when exhausted), not by the validator, because the graph
cannot tell "two loops sharing a counter" apart from "one loop that forks and
joins". `fixtures/loop-two-bounded.yaml` is the compliant way to write it (each
loop has its own bounded back edge, `{}`); it is not part of the tsv.

`E_MISSING_EXIT` and `E_CYCLE` are inseparable in a finite P0 graph: if every node
has an outgoing edge, the graph must contain a cycle; `missing-exit.yaml` registers
both codes and the test compares the full code set.

`LOOP_LIMIT_SUSPECT_THRESHOLD = 1000` is defined here only; the validator and
`fixtures/expected-codes.tsv` derive from this file.

| code | severity | locatable | fix | class | fixture |
|---|---|---|---|---|---|
| `E_SCHEMA_INVALID` | block | false | `{action, path}` | rule | `fixtures/broken-yaml.yaml` |
| `E_UNKNOWN_REF` | block | false | `{ref, refKind, available[]}` | rule | `fixtures/missing-check.yaml` |
| `E_CYCLE` | block | true | `{cycle: [ids]}` | rule | `fixtures/cycle.yaml` |
| `E_ILLEGAL_JUMP` | block | true | `{from, to}` | rule | — |
| `E_UNREACHABLE` | block | true | `{nodeId}` | rule | `fixtures/unreachable.yaml` |
| `E_MISSING_ENTRY` | block | false | `{action}` | rule | `fixtures/missing-entry.yaml` |
| `E_MISSING_EXIT` | block | false | `{action}` | rule | `fixtures/missing-exit.yaml` |
| `E_CONTRACT_MISMATCH` | block | true | `{from:{nodeId,output}, to:{nodeId,input}, expected, actual}` | rule | `fixtures/contract-mismatch.yaml` |
| `E_CONTRACT_MISMATCH` | block | true | `{from:{nodeId,output}, to:{nodeId,input}, expected, actual}` | rule | `fixtures/contract-vs-unbound.yaml` |
| `E_CONTRACT_MISMATCH` | block | true | `{from:{nodeId,output}, to:{nodeId,input}, expected, actual}` | rule | `fixtures/contract-unresolved-ref.yaml` |
| `E_UNBOUND_INPUT` | block | true | `{input, slotOf, reason, candidates[]}` | rule | `fixtures/unbound-input.yaml` |
| `E_UNBOUND_INPUT` | block | true | `{input, slotOf, reason, candidates[]}` | rule | `fixtures/contract-unbound-only.yaml` |
| `E_UNBOUND_INPUT` | block | true | `{input, slotOf, reason, candidates[]}` | rule | `fixtures/p0-unsupported-on.yaml` |
| `E_PERMISSION_GAP` | block | true | `{tool, requiredBy, agentSpec, suggestAddTo}` | rule | `fixtures/permission-gap.yaml` |
| `E_CHECKER_NOT_FOUND` | block | true | `{check, searched[]}` | rule | `fixtures/checker-not-found.yaml` |
| `E_GATE_NO_APPROVER` | block | true | `{gate}` | rule | `fixtures/gate-no-approver.yaml` |
| `E_LIMIT_UNBOUNDED` | block | false | `{action, loop_id, max_iterations}` | runtime | — |
| `E_FANOUT_EXCEEDED` | block | true | `{nodeId, fanout, max}` | rule | `fixtures/fanout-9.yaml` |
| `E_NODE_COUNT_EXCEEDED` | block | false | `{count, max}` | rule | `fixtures/nodes-101.yaml` |
| `E_DEPTH_EXCEEDED` | block | false | `{depth, max}` | rule | `fixtures/depth-4.yaml` |
| `E_P0_UNSUPPORTED` | block | true | `{field, reason: "field is P0.5"}` | rule | `fixtures/p0-unsupported-max_iterations.yaml` |
| `E_P0_UNSUPPORTED` | block | true | `{field, reason: "field is P0.5"}` | rule | `fixtures/p0-unsupported-group.yaml` |
| `E_P0_UNSUPPORTED` | block | true | `{field, reason: "field is P0.5"}` | rule | `fixtures/p0-unsupported-loop_id.yaml` |

Since #流水线:#10 the edge-level fields `on`, `max_iterations` and `on_exhausted`
are P0 (the validator checks `on` shape and loop bounds); `loop_id` and `group`
stay P0.5, and a flow-level `limits.max_iterations` stays P0.5 as well.
`fixtures/p0-unsupported-on.yaml` therefore now registers `E_UNBOUND_INPUT` (its
`on` is accepted; its node has nothing upstream for `plan`).
`fixtures/contract-vs-unbound.yaml` shows cb43dbad 第 2 条: a node with a seam
error is named once by `E_CONTRACT_MISMATCH`, not also by `E_UNBOUND_INPUT`.
| `E_BLOCK_CONTENT_DRIFT` | block | false | `{block, recordedSha256, actualSha256}` | sequence | — |
| `E_FLOW_CONTENT_DRIFT` | block | false | `{flow, recordedSha256, actualSha256}` | sequence | — |
| `E_EVENT_CORRUPT` | block | false | `{action, detail}` | sequence | — |
| `E_CHAIN_HASH_MISMATCH` | block | false | `{action, recordedHash}` | sequence | — |
| `E_EVENT_SEQ_GAP` | block | false | `{action, expectedSeq, actualSeq}` | sequence | — |
| `E_REF_DRIFT_ORDER` | block | false | `{action}` | sequence | — |
| `E_ILLEGAL_STAGE_WRITE` | block | false | `{action}` | sequence | — |
| `E_STAGE_FAILED` | block | false | `{action, hint}` | sequence | — |
| `E_EVENTS_LOCKED` | block | false | `{action}` | runtime | — |
| `E_INVALID_QUERY` | block | false | `{action}` | runtime | — |
| `E_FILE_NOT_FOUND` | block | false | `{action, path}` | runtime | — |
| `E_UNKNOWN_RUN` | block | false | `{action, available[]}` | runtime | — |
| `E_INVALID_ARGS` | block | false | `{action}` | runtime | — |
| `E_FANOUT_INPUT` | block | false | `{action, got?}` | runtime | — |
| `E_FANOUT_ITEM_FAILED` | block | false | `{action, failed[], first?}` | runtime | — |
| `E_RUNTIME_TIMEOUT` | block | false | `{action, stage, timeout_s}` | runtime | — |
| `E_RUN_ENDED` | block | false | `{action}` | runtime | — |
| `E_RUN_NOT_ACTIVE` | block | false | `{action}` | runtime | — |

## Error-structure tests (one list, consumed by the validator unit tests)

| id | entry point | sample | expects |
|---|---|---|---|
| S1 | `validate` | `fixtures/cycle.yaml --json` | exit 1, every error has six keys, `fix` present |
| S2 | `run` | `FORGE_FAKE=no-evidence` | the error in `stage.end.payload.error` has six keys |
| S3 | `verify-chain` | tampered line `--json` | exit 1, six keys, `ids` contains `seq:5` |
| S4 | `run` | `FORGE_FAKE=crash` | exit 2, one stderr line, **no** error event added |
| S5 | `validate` | `fixtures/p0-unsupported-<field>.yaml --json` | exactly one error, `E_P0_UNSUPPORTED`, `path` names that field |

## Runtime errors (M2-B, #流水线:#9) — notes only

Notes for the four `E_RUNTIME_*` codes the `--runtime <stage>` path produces.
They are **not** rows of the table above and change no existing row's
`severity` / fixture column; they can become rows once the acceptance suite has
a criterion for each. All four follow the v2.4 §2.3 six-key rule
(`code`, `severity`, `locatable`, `path`, `ids`, `fix`).

- `E_RUNTIME_AUTH` (block, not locatable) — the runtime answered 401; `fix` is
  `{action, runtime, detail}` and `detail` carries no key material.
- `E_RUNTIME_QUOTA` (block, not locatable) — the runtime reported a quota or
  rate limit (429), or one run exceeded `--max-runtime-calls` (default: the
  number of stages); `fix` is `{action: "stop; …", used, limit}`. A run stops
  and never continues by itself.
- `E_RUNTIME_TIMEOUT` (block, not locatable) — **now a row of the table above**
  (#流水线:#20, node-lifecycle §1): the wall clock of any executor node. The
  fake runner takes it from `--stage-timeout` (default 120 s), the real runtime
  from `limits.timeout_s` (same default); `fix` is `{action, stage, timeout_s}`
  and the node's whole process group is killed. The run ends `failed`, rc=1.
- `E_STAGE_CRASHED` — not a six-key error but the `run.end.payload.code` of a
  crashed run (node-lifecycle §2, **待码表定稿**): `{status:"crashed",
  code:"E_STAGE_CRASHED", reason:"<one line>"}`, no `stage.end` (A5.8), rc=2.
- `E_STAGE_ABORTED` (block, not locatable) — a person stopped the run
  (node-lifecycle §3, `forge abort --run <id> --by <name>`; **待码表定稿**): the
  live stage gets one `stage.end{failed, error.code, payload.stoppedBy={name, at},
  payload.reason}`, then `run.end{status:"aborted", code:"E_STAGE_ABORTED"}`, and
  no `stage.start`/`stage.end` after it; rc=1; `fix` is `{action:
  "rerun-from-here", run_id, stage}`. SIGINT/SIGTERM is not an abort and writes
  none of this. `forge abort` itself refuses with `E_UNKNOWN_RUN` (no such run),
  `E_RUN_ENDED` (already has `run.end`) or `E_RUN_NOT_ACTIVE` (no orchestrator
  holds the run's lock).
- `E_RUNTIME_UNAVAILABLE` (block, not locatable) — the binary could not start,
  exited non-zero for another reason, or refused the task book; `fix` is
  `{action, detail}`.

Credential objects (M3 block 4, 员工一号 7d5e5805; **new names, unused until the
credential PR lands** — no row added to the table above yet):

- `E_CREDENTIAL_NOT_FOUND` (block, not locatable) — a flow's `env` names
  `cred://<name>` and this machine has no value under that name. The node is
  **not started** (no `stage.start`), the run gets one
  `run.start → run.end{status:"failed", code}` pair; rc=1; `fix.action` tells the
  person who runs the server to `forge credential set <name> --stdin` there.
  There is no fallback to a same-named variable already in the environment.
- `E_CREDENTIAL_EXISTS` (block, not locatable) — `forge credential set` for a name
  that already holds a value, without `--replace`. Nothing is written.
- `E_CREDENTIAL_REF_INVALID` (block, not locatable) — a node's `env` value is not
  exactly `cred://<name>` (a literal, a bad name, a bad variable name, or a
  malformed entry). Refused before the run dir, the lock or any event; `path` is
  `nodes.<id>.env[.<KEY>]`.
- `E_CREDENTIAL_FILE_INVALID` (block, not locatable) — the credential file is not
  JSON or not `{"v":1,"credentials":{…}}`. The command never overwrites it.
- `E_CREDENTIAL_FILE_LOCATION` (block, not locatable) — the store path is inside
  `.forge/runs/` (it would be copied with the run and reachable through `..`).

Plain nodes (script / judge, #流水线:#29; **new names, not in the table above yet**):

- `E_SCRIPT_FAILED` (block, not locatable) — a `type: script` node exited non-zero,
  or did not write every declared output as `<name>.json` in its directory.
  `fix` carries `exit`, `missing` (output names), `detail` (masked stderr tail).
- `E_SCRIPT_UNAVAILABLE` (block, not locatable) — the script's program could not be
  started at all (not found, not executable).
- `E_JUDGE_FALSE` (block, not locatable) — a `type: judge` node's rule is false.
  `stage.end.payload.submit.judge` carries the rule and the observed value; the
  stage status is `failed`, so a `on: {status: fail}` edge branches on it.

Connectors for `type: call` nodes (M3 block 3/3, 员工一号 649efd71; **new names,
not in the table above**):

- `E_CONNECTOR_NETWORK` (block, not locatable) — the target host is not in the
  connector's `network` allowlist (no request is sent; redirects are never
  followed), or the remote service answered with an error status / could not be
  reached. `fix` carries `status` / `host` / `allowed` when known.
- `E_CONNECTOR_AUTH` (block, not locatable) — the remote service answered 401 or
  403. The credential itself is never echoed; `fix` carries `status`.
- `E_CONNECTOR_TIMEOUT` (block, not locatable) — the request did not finish inside
  the node's effective timeout; `fix` carries `timeout_ms`.

The canvas run route (#32 step 3, **off by default**):

- `POST /run` returns `404` with `E_INVALID_ARGS` when the server was not started
  with `allowRun: true` / `FORGE_ALLOW_RUN=1`; `409` with `E_RUN_IN_PROGRESS` when
  another canvas run is still running (the request is first checked for shape, so
  a refused request is the `400` below, never a `409`). A refused parameter set
  (unknown name, missing required, wrong type, `cred://` in a value, a `flowPath`
  outside `flows/*.yaml` and `examples/*/flows/*.yaml`, #42) is `400` with the same
  codes `forge run --param` emits, and no run directory is created.

`--strict-start` (#43 ②): the transition period's `E_START_REQUIRED` warning (a
flow without a `type: start` node) becomes a block — same code, same path, same
fix, only `severity` moves. On: `forge validate --strict-start`, `forge run
--strict-start`, `forge serve --strict-start`, or `FORGE_STRICT_START=1` (also
honoured by `createServer({strictStart})`). With it `POST /run` answers `400` with
that error for a flow without a start node, `/validate` reports it as a block (the
route's status stays 200), and the schedule tick skips the flow without recording
the minute. Without the switch nothing changes.

The flow's concurrency limit (#43 ②, the start node's `concurrency`, default 10 — shangxinha 2026-12-16: 一个 flow 同时跑 10 个，超过的排队):

- `POST /run` no longer refuses with `E_FLOW_CONCURRENCY`: when this many runs of the
  same flow are already going, the new run takes a place in the flow's queue and the
  answer is `202` `{run_id, queued: true, queue_position}` (#97, shangxinha 2026-12-16).
  The queued run is a row in `GET /records/runs` (`status: "queued"`, `queue_position`)
  and in `GET /queue`; `DELETE /records/queue/<run_id>` (or `DELETE /queue/<run_id>`)
  cancels the wait (`E_NOT_QUEUED` when it is not waiting). Another flow is unaffected,
  and a malformed request is still the `400` above. The canvas-wide slot
  (`FORGE_RUN_CONCURRENCY`, default 10) queues the same way instead of answering 409.
- The schedule tick skips a minute whose flow is at its limit and does not record it
  as fired (`tick().held` names them) — the next minute is tried afresh.
- `forge run` is never held back (a person's run is an explicit act); it registers
  itself under the flow so the server sees it, and if it started past the limit its
  `run.start.payload.flowConcurrency = {limit, running, bypassedBy: "cli"}` says so.

A real runtime's Submit whose `evidence[].cmd` or `check` holds a URL is
`E_SCHEMA_INVALID` with `path` at that evidence entry: the runtime goes to the
network, the products may not depend on it.

Sub-pipeline node (`type: pipeline`, #流水线:#36; **new names, separate doc:
`docs/sub-pipeline.md`**):

- `E_FLOW_VERSION_MISMATCH` (block, not locatable) — the node pins
  `version: sha256:<hex>` and the child flow's bytes are not those. No child run is
  created; `fix` carries the wanted and the actual sha256. There is no history
  store, so a pin can only match the current bytes.
- `E_SUBPIPELINE_NOT_FOUND` (block, not locatable) — the child flow `pipeline:`
  names does not exist inside the project, or a run with the child's id is still
  live under it (nothing is overwritten). No child run is created.
- `E_SUBPIPELINE_FAILED` (block, not locatable) — the child run (blocking wait)
  ended without `status: ok`. The parent's `stage.end(failed)` carries it, `fix`
  names the child `run_id` and the child's own failure code. An aborted child
  keeps `E_STAGE_ABORTED`, an exhausted loop keeps `E_LIMIT_UNBOUNDED`.

Triggers / finally / retry (#流水线:#39; the behaviour is in `docs/triggers-and-finally.md`):

- No new error code. A bad `triggers` entry (unknown `type`, a cron outside the
  supported subset, `cron` on a non-schedule trigger, a param the flow does not
  declare or one holding `{{…}}` / `cred://`) is `E_SCHEMA_INVALID` (or
  `E_UNKNOWN_REF` for the undeclared param) from `validate` and from `run`.
  A bad `retry` (`{count: 0..10, backoff_s?: 0..300}`) is `E_SCHEMA_INVALID`.
  A bad `on: {always: true}` (other keys, or `status` next to `always`) is
  `E_CONTRACT_MISMATCH`.
- A finally node's own failure keeps its own code on its `stage.end` and is listed
  in `run.end.payload.finallyErrors` as `{stage, code}`; the run's status is the
  one the real turn ended with, unchanged.

- `E_TASKS_INPUT` (block, not locatable) — 任务 DAG 节点的 `tasks:` 解析不出数组，或依赖环/未知依赖；节点 failed，不建子 run。
- `E_TASKS_FAILED` (block, not locatable) — 任务 DAG 里一个或多个任务失败（下游标 `blocked`）；`fix.tasks` 列出它们。

任务 DAG 节点（`type: pipeline` + `tasks:`，见 `docs/sub-pipeline.md`）：
