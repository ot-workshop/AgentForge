# 量化起步：四步回测流水线（`examples/quant-steps/`）

用**普通节点**（`script` + `judge`，不调模型、不碰外网、不接下单）搭的一条最小回测：
**读入 → 清洗 → 算信号 → 数窗口 → 判断**。数据是自己造的假行情，不接真实账户。

```
examples/quant-steps/
  data/prices.csv            假行情：date,close,volume（含空行、重复日期、坏行、缺成交量）
  scripts/load.mjs           读入：原始行数（不清洗）
  scripts/clean.mjs          清洗：去空行/坏行/缺收盘价、缺成交量记 0、同日去重，按原因计数
  scripts/signal.mjs         算信号：5 日均线上穿/下穿 20 日均线 → +1 / -1 / 0
  scripts/check-window.mjs   数窗口：最近 N 条里 +1 的日期列表（判断节点的 count 读它）
  scripts/project-root.mjs   找项目根（FORGE_ROOT，否则从节点目录往上五级）
  flows/quant-steps.yaml     四步流程（五个节点：start + 三个脚本 + 数窗口 + 判断）
  flows/quant-fail-demo.yaml 失败演练：判断条件改成「最近 20 条里上穿 ≥20 次」，必然不成立
  test/quant-steps.test.js   数据形状、整条跑通、失败停在判断那步
```

## 怎么跑（在仓库根）

```sh
node bin/forge.js validate examples/quant-steps/flows/quant-steps.yaml
node bin/forge.js run --flow examples/quant-steps/flows/quant-steps.yaml --run quant-demo-ok
node bin/forge.js run --flow examples/quant-steps/flows/quant-fail-demo.yaml --run quant-demo-fail
```

- `validate` → `{"errors":[]}`。
- 正常跑：五个节点全 `ok`，`run.end {"status":"ok"}`。
- 失败演练：`load/clean/signal/window` 都 `ok`，**`check` 停下**，`run.end {"status":"failed","code":"E_JUDGE_FALSE","stage":"check"}`；
  命令行最后一行是 `E_JUDGE_FALSE: runs/<run id>/events.jsonl#check — the rule is false: …`。
- 记录页：`http://localhost:8787/records#<run id>`（本机部署是 `58654`）。

参数（`--param` 或页面「运行」旁的参数）：`file`（默认这份 CSV；相对项目根，**也可以给绝对路径**）、
`window`（最近几条，默认 20）。

## 每个节点：输入 → 输出

| 节点 | 类型 | 输入 | 输出（写进节点的 `<名字>.json`） |
| --- | --- | --- | --- |
| `load` | script | `file`（参数） | `raw`：`{file, raw_rows, header, rows:[{line,text}]}`——`raw_rows` 含空行、不含表头 |
| `clean` | script | `raw` | `clean`：`{rows:[{date,close,volume}], kept, dropped, reasons:{blank,bad_row,bad_date,missing_close,missing_volume,duplicate_date}}`——`kept + dropped = raw_rows`；`missing_volume` 记 0 不算丢行 |
| `signal` | script | `clean` | `signal`：`{rows:[{date,close,ma5,ma20,cross}], signals:[…], last}`，前 19 行 `ma20=null` 且 `cross=0`；`signals`：同一个 +1/-1/0 列表 |
| `window` | script | `signal`、`window` | `check`：`{window, rows, up, down, flat, window_up:[日期], window_down:[日期]}` |
| `check` | judge | `window.check.window_up` | 无输出；`count: {gte: 1}` 成立 → `ok`，不成立 → `failed` + `E_JUDGE_FALSE`（那条规则写在 `submit.judge.rule` 里） |

判断节点为什么数 `window_up` 而不数 `up`：`count` 只比较**列表长度**（`count of <from> is N`），
所以数窗口那步把窗口里的上穿日期列出来，判断节点的规则就是「这个列表至少 1 个」。

## 假数据里故意放的问题

`data/prices.csv`：50 行可用 + 1 个空行、1 个重复日期（完全重复的一行）、1 行字段不够（坏行）、
1 行收盘价写成 `oops`、1 行成交量缺失。`load` 读到 **53 行**（`raw_rows`），`clean` 后保留 50 行，
丢弃原因计数见 `clean.reasons`（跑完在记录页的 `clean` 节点输出里能看到）。
