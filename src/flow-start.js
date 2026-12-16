// The flow's start node (#流水线:#43 ②, 员工一号 8eb0da43): the first node of a flow
// is `type: start` and carries the flow's own configuration — params, triggers and
// the per-flow concurrency limit — and nothing executable. It is not a stage: no
// process, no `stage.start`, no run of its own; a run reads it and walks from its
// one outgoing edge.
//
//   - id: start
//     type: start            # fixed: one start per flow, its id is `start`
//     params: {...}          # the flow's parameter declarations (was: top-level params)
//     triggers: [...]        # the flow's own triggers (was: top-level triggers)
//     concurrency: 10        # 1..32, default 10: how many runs of THIS flow the
//                            # server starts at once (a person's `forge run` is
//                            # never held back by it)
//
// A goal is deliberately NOT here: who asked for a run and what they accept is the
// person's (`--by`/`--goal`/`--acceptance` on `run.start`), and one source of truth
// is what makes acceptance checkable.
//
// Pure: reads a parsed flow document; no file system.
export const START_TYPE = 'start';
export const START_ID = 'start';
export const MAX_CONCURRENCY = 32;
// #97 (shangxinha 2026-12-16): a flow may run 10 at once; the 11th waits in line.
// A flow that says nothing gets this; an explicit start-node `concurrency` wins.
export const DEFAULT_CONCURRENCY = 10;
// Fields a start node may carry. Anything executable (`uses`, `run`, `test`,
// `runtime`, `connector`, `outputs`, `checks`, `retry`, `finally`, `this…`) is
// refused: the start node is configuration, not a step.
export const START_FIELDS = ['id', 'type', 'params', 'triggers', 'concurrency'];

export function isStartNode(n) {
  return !!n && typeof n === 'object' && n.type === START_TYPE;
}

// The start node of a document (or null), and whether a document has one at all.
export function startNodeOf(doc) {
  const nodes = Array.isArray(doc?.nodes) ? doc.nodes : [];
  return nodes.find(isStartNode) ?? null;
}

// `params`/`triggers` are read where they live: the start node when there is one,
// else the flow's own top level (a flow from before #43 still runs in the
// transition period).
export function flowConfigOf(doc) {
  const start = startNodeOf(doc);
  const src = start ? start : doc;
  const params = src?.params !== undefined ? src.params : undefined;
  const triggers = src?.triggers !== undefined ? src.triggers : undefined;
  const concurrency = Number.isInteger(start?.concurrency) && start.concurrency > 0 ? Math.min(start.concurrency, MAX_CONCURRENCY) : DEFAULT_CONCURRENCY;
  return { start, params, triggers, concurrency, moved: !!start, legacy: !start };
}

// The summary a run records on `run.start.payload.start`: the configuration only —
// never a goal, never a value taken from it.
export function startSummary(doc) {
  const { start, params, triggers, concurrency, legacy } = flowConfigOf(doc);
  const names = params && typeof params === 'object' && !Array.isArray(params) ? Object.keys(params).sort() : [];
  const list = Array.isArray(triggers) ? triggers : [];
  const schedules = list.filter((t) => t && t.type === 'schedule').map((t) => String(t.cron ?? ''));
  return {
    node: start?.id ?? null,
    ...(legacy ? { legacy: true } : {}),
    params: names,
    triggers: { count: list.length, cron: schedules },
    concurrency,
  };
}
