# AgentForge (implementation, M1 draft)

Implementation side of the AgentForge P0 pilot, written against
`agentforge-v2.4.md` (§2.1–§2.5, §3.1, appendix A) in `#流水线`.

Status: **draft, not pushed**. This tree is the working copy of @员工三号.

## A real browser in the tests (optional)

Two tests check pages the way a person sees them (`test/browser-canvas.test.js`,
`test/browser-records.test.js`): the canvas finishes loading and its tabs work, a
step's detail opens beside the graph. No browser is bundled — point
`AF_HEADLESS` at a chrome/chromium binary (or put one on `PATH`); without one the
tests skip and say so. On a machine whose chromium needs its own libraries or fonts,
set `AF_HEADLESS_LIB` (prepended to `LD_LIBRARY_PATH`) and `AF_HEADLESS_FONTS`
(a fontconfig file). Example on this machine:

```
AF_HEADLESS=~/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell \
AF_HEADLESS_LIB=<sysroot>/usr/lib/x86_64-linux-gnu AF_HEADLESS_FONTS=<fonts.conf> \
node --test test/browser-*.test.js
```

## What is here

- `bin/forge.js` — CLI: `run`, `rerun`, `abort`, `accept`, `replay`, `incremental`, `verify-chain`, `snapshot`, `serve`.
- `src/project.js` — the single projection function (full replay and SSE both call it).
- `src/eventlog.js` — events.jsonl reader/verifier/writer (hash chain, half-line rule).
- `src/lock.js` — exclusive run writer guard (`E_EVENTS_LOCKED`).
- `src/procgroup.js` — residual-process check for node lifecycle §4: is the node's process group empty after return; `run.js` records the `proc-left` warn when it is not.
- `src/run.js` — linear orchestrator (design → build → verify) + fake runner contract; stage wall clock, crash code, human abort (`forge abort`), residual-process check, input wall (node cwd + read-only log snapshot), human ends (`--by/--goal/--acceptance`, `forge accept`).
- `src/serve.js` — Live: `/healthz`, `/snapshot`, `/events?since=N` (SSE), plus the M2-A canvas routes below.
- `test/` — A1, A2.1/A2.2/A2.4, A4.1/A4.3, A5.2/A5.4/A5.5/A5.8/A5.9/A5.11/A5.12.

## A node's own model provider, on this machine only (#70)

The canvas can store one provider per **agent node**: `GET/POST/DELETE /node-provider`
writes `.forge/credentials/<node id>.json` (mode 0600) with `{executor, model?, base_url,
auth, key}`. The key only ever goes to the executor it was written for, at run time
(`claude-code`: `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`;
`codex`: a temporary `CODEX_HOME` deleted when the step ends; `opencode`: stored but
**not injected** — it reads a config file, and the node's record says so). It is never
written into `flows/`, an event or the records page, and no answer returns it.
`GET /runtime-info` says which of the three CLIs this machine has, their versions and
the models `opencode models` lists.

## Real runtime for the design stage (M2-B, opt-in)

By default every stage still runs the fake runner (`fixtures/fake-runner.js`);
nothing new runs and nothing goes to the network. `--runtime design` replaces
**only** the design stage with a real agent runtime, for that one invocation:

```
node bin/forge.js run --flow flows/main.yaml --runtime design [--max-runtime-calls <n>]
```

- **This leaves the machine and costs model calls.** The adapter
  (`fixtures/design-runtime.js`, `src/runtime/design.js`) starts
  `opencode run --archived --format json` (binary: `FORGE_RUNTIME_BIN`, default
  `opencode`); opencode uses its own login state. Forge itself reads, prints and
  forwards no credential.
- Input: a task book (JSON on stdin: run id, stage, request, flow doc, absolute
  run dir, timeout). Output: one Submit on stdout, checked like the fake
  runner's, plus one extra rule: evidence must name a command or a path, never a
  URL. build/verify stay on the fake runner.
- `limits.timeout_s` in `agents/architect.yaml` (default 120 s) is a hard
  timeout; on expiry the runtime's whole process group is killed
  (`E_RUNTIME_TIMEOUT`). At most `--max-runtime-calls` runtime calls per run
  (default: the number of stages) — over the cap the run stops with
  `E_RUNTIME_QUOTA` and never continues by itself.
- Failures: `E_RUNTIME_AUTH` (401 / invalid key), `E_RUNTIME_QUOTA` (429 / rate
  limit), `E_RUNTIME_UNAVAILABLE` (anything else, or a runtime that dies
  without a structured answer — then it is a crash: exit 2).
- `--runtime` without `--flow` is refused (`E_FILE_NOT_FOUND`, exit 1) before a
  run directory exists: the real runtime never runs the default stages.
- Note: opencode resolves tool commands against the directory it was *started*
  in, not the adapter's cwd. The adapter therefore writes the absolute run-dir
  path into the task book, and the plan is still judged by the evidence in the
  Submit (`plan-written`), never by the runtime's own claim that it wrote it.

## Canvas prototype (M2-A)

`node bin/forge.js serve`, then open `http://127.0.0.1:8787/ui` (the static
page can also be opened directly from `ui/`, but then only export works).
Drag a block from the library onto the canvas, drag a node's right port onto
another node's left port to connect, click a node or edge to edit it, then
"导出 YAML". Errors point back at the canvas node by id.

Routes added by `src/serve.js` (existing routes unchanged):

- `GET /ui` — the page (also `/ui/canvas.js`, `/flow-yaml.js`, `/blocks.json`, `/samples.json`).
- `GET /blocks` — the block library, scanned from `blocks/*/v*.yaml`; a broken
  block file is reported in `warnings` (the rest still list).
- `GET /samples` — `flows/*.yaml` and `examples/*/flows/*.yaml` with their text (#42).
- `POST /validate` — body `{"flow": "<YAML text>", "path": "<optional>"}`; runs
  the same `validateP0`/`validateFlow` as `forge validate` against this
  server's root and answers 200 with `{"errors":[...]}` (same JSON as the CLI;
  `path` defaults to `ui-export.yaml`). Not POST → 405; body over 1 MiB
  (`1024 * 1024` bytes) → 413 `E_INVALID_ARGS` with `fix.detail = "payload too large"`;
  `path` that is absolute, has `..`, NUL or line breaks → 400. Nothing is
  written outside `os.tmpdir()`.

Known limit: the CLI `forge validate` looks for `blocks/` next to the flow
file, while `/validate` uses this server's root. The two produce identical JSON
for a flow inside the project; for a flow outside it they can disagree until
`validate` and `run` share one root (entry-consistency PR).

`ui/samples.json` and `ui/blocks.json` are generated by
`node tools/canvas-sync.mjs`; `test/canvas.test.js` fails if they drift.

## Fake runner contract

`fixtures/fake-runner.js <stage>`; `FORGE_FAKE` selects the branch:
`1` normal, `no-evidence`, `bad-submit`, `touch-checks`, `forge-stage-end`
(prints `EVENT {...}` → `E_ILLEGAL_STAGE_WRITE`), `crash` (exit 2).

## Not yet done (needs M1 inputs)

- `validate` — waits for `protocol/v1/*.schema.json` from @苦力三号.
- `verify --check-refs` / block resolution — waits for `block.json` + `blocks/`.
- `append --event-file` — read-only contract question with @苦力三号 (append is not a `forge run`).
