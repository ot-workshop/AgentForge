import { checkTasksNode } from './task-dag.js';
// Sub-pipeline node (#流水线:#36): `type: pipeline` starts a separate run of the
// flow named by `pipeline:` (a new build in the bk-ci sense, polled by the parent
// for `wait: blocking`). This module holds the node's own declaration rules; the
// run itself lives in run.js (runSubPipeline), because it walks a child run.
//
//   - id: nightly
//     type: pipeline
//     pipeline: flows/daily.yaml          # required, must exist in the project
//     version: sha256:<hex>               # optional: the bytes this call is for
//     with: { source: "{{params.source}}" }  # the child flow's params
//     wait: blocking | async              # default blocking

export const PIPELINE_WAITS = ['blocking', 'async'];

export function checkPipelineNode(node) {
  const problems = [];
  if (node?.uses !== undefined) problems.push({ action: 'a pipeline node has no `uses:`; it names `pipeline:` instead', field: 'uses' });
  // #124: a pipeline node may name ONE flow (`pipeline:`) or SEVERAL to run at
  // the same time (`parallel: [flows/a.yaml, flows/b.yaml]`).
  const par = node?.parallel;
  if (par !== undefined && (!Array.isArray(par) || !par.length || par.some((p) => typeof p !== 'string' || !p.trim()))) {
    problems.push({ action: 'parallel is a non-empty list of flows (flows/<name>.yaml)', field: 'parallel' });
  }
  const hasTasks = node?.tasks !== undefined;
  if (hasTasks) {
    // 任务 DAG 调度（tasks: "{{planner.tasks}}"）：与 pipeline/parallel 互斥，字段规则见 task-dag.js
    problems.push(...checkTasksNode(node));
  } else if (!Array.isArray(par) || !par.length) {
    if (typeof node?.pipeline !== 'string' || !node.pipeline.trim()) problems.push({ action: 'a pipeline node names `pipeline: flows/<name>.yaml` (or parallel: [...] or tasks: "{{...}}")', field: 'pipeline' });
  }
  if (node?.run !== undefined) problems.push({ action: 'a pipeline node runs no command; use type script', field: 'run' });
  if (node?.test !== undefined) problems.push({ action: 'a pipeline node has no `test:`; use type judge', field: 'test' });
  if (node?.connector !== undefined) problems.push({ action: 'a pipeline node has no `connector:`; use type call', field: 'connector' });
  if (node?.wait !== undefined && !PIPELINE_WAITS.includes(node.wait)) problems.push({ action: 'wait is blocking or async (default blocking)', field: 'wait', got: node.wait ?? null });
  if (node?.version !== undefined && (typeof node.version !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(node.version))) problems.push({ action: 'version is `sha256:<64 lowercase hex>`', field: 'version', got: node.version ?? null });
  if (node?.with !== undefined && (!node.with || typeof node.with !== 'object' || Array.isArray(node.with))) problems.push({ action: '`with` is a map: the child flow\'s params', field: 'with' });
  if (node?.outputs !== undefined && Object.keys(node.outputs ?? {}).length) problems.push({ action: 'a pipeline node has one output, `sub_pipeline`; it is fixed by the node type', field: 'outputs' });
  if (node?.inputs !== undefined && Object.keys(node.inputs ?? {}).length) problems.push({ action: 'a pipeline node takes no `inputs:`; its `with:` names the child params', field: 'inputs' });
  return problems;
}

// Does a flow use a `type: pipeline` node anywhere?
export function hasPipelineNode(doc) {
  return (doc?.nodes ?? []).some((n) => n?.type === 'pipeline');
}
