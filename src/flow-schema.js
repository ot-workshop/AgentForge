// The one declaration of what a Flow node may be (#流水线:#31, shangxinha bc3af050:
// "根据 yaml … 确定一个 flow 流程图，保证一致性的同时也能确定暴露了哪些参数").
//
// Plain data, no behaviour: the validator, the canvas form and the records page
// all read this file, so a new node type is one entry here plus its runtime (and
// one round-trip test), not a new hand-written form per surface.
//
// kinds (what a form control is), by field:
//   text       one line                multiline  a text area
//   number     a number                integer    a whole number
//   boolean    true/false              enum       one of `options`
//   map        name → value            list       an ordered list
//   ref        a `{{…}}`-able reference (text with a check)
//   json       any JSON value
//   readonly   shown, never edited (the runtime writes it)
//
// `required` is for the author's form; `bounds` is what the validator enforces.

// #74: `archive` registers the files other nodes of this run wrote (no process).
const NODE_KINDS = ['agent', 'script', 'judge', 'call', 'archive'];
const TYPES = ['text', 'json', 'file', 'tree', 'number', 'boolean'];

const SLOT = (doc) => ({ kind: 'map', values: TYPES, doc });

export const FLOW_SCHEMA = {
  version: 1,
  // ---- the flow document ---------------------------------------------------
  flow: {
    fields: [
      { name: 'id', kind: 'text', required: true },
      { name: 'version', kind: 'integer', min: 1 },
      { name: 'entry', kind: 'ref', refTo: 'node', required: true },
      { name: 'params', kind: 'map', value: {
        kind: 'object',
        fields: [
          { name: 'type', kind: 'enum', options: ['string', 'number', 'boolean'], required: true },
          { name: 'default', kind: 'json' },
          { name: 'required', kind: 'boolean', default: false },
        ],
      }, doc: 'flow-level parameters; `forge run --param k=v` fills them, `{{params.k}}` reads them' },
      { name: 'nodes', kind: 'list', item: { kind: 'ref', refTo: 'node' }, required: true },
      { name: 'edges', kind: 'list', item: { kind: 'ref', refTo: 'edge' } },
    ],
  },
  // ---- a node --------------------------------------------------------------
  node: {
    common: [
      { name: 'id', kind: 'text', required: true },
      { name: 'type', kind: 'enum', options: NODE_KINDS, doc: 'agent nodes leave it out and name `uses`; script/judge set it' },
      // #96 B: node-level fanout — the node runs once per element of an array (a job)
      { name: 'fanout', kind: 'object', optional: true, fields: [
        { name: 'over', kind: 'text', required: true, doc: 'a template naming the array: {{params.topics}} or {{node.output}}' },
        { name: 'as', kind: 'text', doc: 'the name each instance sees its element under (default item)' },
        { name: 'max', kind: 'integer', min: 1, doc: 'at most this many instances at once (default 2)' },
      ], doc: 'fan-out: run this node once per element of an array, up to max at once; outputs.items is in input order' },
    ],
    // `runtime` is shared by every node that starts a process.
    runtime: [
      { name: 'executor', kind: 'enum', options: ['opencode', 'claude-code', 'codex'] },
      { name: 'model', kind: 'text' },
      { name: 'timeout_s', kind: 'integer', min: 1 },
      // #117: no activity for this many seconds → E_RUNTIME_IDLE (default 300); no wall-clock cap unless timeout_s is named.
      { name: 'idle_timeout_s', kind: 'integer', min: 1 },
      { name: 'sandbox', kind: 'text' },
      // #51: opt-in, claude-code only. Off unless written true; the canvas shows
      // the consequence next to it, never as a generic switch.
      { name: 'full_permissions', kind: 'boolean', doc: 'claude-code only: during an automatic run the model may read and write any file this machine\'s user can, and reach the network. Off unless set true.' },
    ],
    kinds: {
      // #67: the fields of each kind come in the order a person fills them — the kind's
      // own fields first, then the ones they share. `runtime` is the same group for
      // every kind that starts a process, but the panel only shows it once it is set.
      agent: {
        when: { uses: { kind: 'ref', refTo: 'block', required: true } },
        fields: [
          { name: 'uses', kind: 'ref', refTo: 'block', required: true },
          { name: 'with', kind: 'map', doc: 'inputs for the block; `{{node.output}}`, `{{params.k}}`' },
          { name: 'env', kind: 'map', values: ['cred'], doc: 'credential references only: cred://<name>' },
          { name: 'runtime', kind: 'object', fields: 'runtime', optional: true },
        ],
      },
      script: {
        when: { type: 'script' },
        fields: [
          { name: 'run', kind: 'text', required: true, doc: 'one command, no shell; $NODE_DIR / $PROJECT expand' },
          { name: 'with', kind: 'map', doc: 'the script inputs: literals, {{params.k}}, {{node.output}}' },
          { name: 'inputs', ...SLOT('declared inputs (name → {type, required?})') },
          { name: 'outputs', ...SLOT('each output is written as <name>.json'), required: true },
          { name: 'env', kind: 'map', values: ['cred'] },
          { name: 'runtime', kind: 'object', fields: 'runtime', optional: true },
        ],
      },
      call: {
        when: { type: 'call' },
        fields: [
          { name: 'connector', kind: 'text', required: true, doc: 'a name in connectors/<name>.yaml' },
          { name: 'with', kind: 'map', doc: 'the connector inputs; header values are cred://<name> only' },
          { name: 'outputs', ...SLOT('what the connector output provides (read by downstream nodes)') },
          { name: 'runtime', kind: 'object', fields: 'runtime', optional: true },
        ],
      },
      archive: {
        // #74: the only field is what to collect — a glob or a list of globs over the
        // node directories this run has written so far (`**/*.html`, `design/cat-bike.html`)
        when: { type: 'archive' },
        fields: [
          { name: 'include', kind: 'list', item: { kind: 'text' }, required: true, doc: 'globs of files other nodes wrote: "**/*.html" or ["**/*.html", "design/cat-bike.html"]' },
        ],
      },
      judge: {
        when: { type: 'judge' },
        fields: [
          { name: 'test', kind: 'object', required: true, fields: [
            { name: 'from', kind: 'ref', required: true, doc: '<node>.<output> or stage.iteration' },
            { name: 'equals', kind: 'json' },
            { name: 'len', kind: 'integer', min: 0 },
            { name: 'includes', kind: 'text' },
            { name: 'count', kind: 'object', fields: ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'].map((k) => ({ name: k, kind: 'number' })) },
            { name: 'number', kind: 'object', fields: ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'].map((k) => ({ name: k, kind: 'number' })) },
          ] },
          { name: 'with', kind: 'map' },
          { name: 'runtime', kind: 'object', fields: 'runtime', optional: true },
        ],
      },
    },
  },
  // ---- an edge -------------------------------------------------------------
  edge: {
    fields: [
      { name: 'id', kind: 'text' },
      { name: 'from', kind: 'ref', refTo: 'node', required: true },
      { name: 'to', kind: 'ref', refTo: 'node', required: true },
      { name: 'on', kind: 'object', fields: [
        { name: 'from', kind: 'enum', options: ['check.result', 'check.status'], default: 'check.result' },
        { name: 'status', kind: 'enum', options: ['pass', 'fail', 'error'], required: true },
        { name: 'check', kind: 'text' },
      ] },
      { name: 'max_iterations', kind: 'integer', min: 1 },
      { name: 'on_exhausted', kind: 'text', doc: 'fail | human_gate:<id>' },
    ],
  },
  // ---- what the records page shows, by event payload ------------------------
  events: {
    'run.start': { fields: [
      { name: 'flow', kind: 'readonly' },
      { name: 'fake', kind: 'readonly' },
      { name: 'params', kind: 'readonly', doc: 'the resolved parameters of this run (#28)' },
      { name: 'goal', kind: 'readonly' },
      { name: 'acceptance', kind: 'readonly' },
    ] },
    'stage.start': { fields: [
      { name: 'inputs', kind: 'readonly' },
      { name: 'contextSha256', kind: 'readonly' },
      { name: 'timeout_s', kind: 'readonly', doc: 'the effective deadline (#28)' },
    ] },
    'stage.end': { fields: [
      { name: 'status', kind: 'readonly' },
      { name: 'submit', kind: 'readonly' },
      { name: 'tools', kind: 'readonly', doc: 'agent nodes (#22 §7)' },
      { name: 'error', kind: 'readonly' },
    ] },
  },
};

// The fields of one node, by its kind (absent `type` = agent).
export function nodeFields(type) {
  const kind = NODE_KINDS.includes(type) ? type : 'agent';
  return [...FLOW_SCHEMA.node.common, ...FLOW_SCHEMA.node.kinds[kind].fields];
}

// A node's authoring kind: `type` when it is one of ours, else agent.
export function nodeKind(node) {
  return NODE_KINDS.includes(node?.type) ? node.type : 'agent';
}

// A field's `fields` may name a shared group ('runtime'); resolve it for a form.
export function resolvedFields(field) {
  const f = field?.fields;
  if (Array.isArray(f)) return f;
  if (typeof f === 'string' && FLOW_SCHEMA.node[f]) return FLOW_SCHEMA.node[f];
  return [];
}
