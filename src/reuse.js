// Step fingerprints and reuse decisions (#流水线:#40).
//
// A node may declare `cache: reuse`. For such a node the orchestrator asks: is
// there an earlier stage.end in this project whose inputs were, byte for byte,
// the same as what this step is about to use? If yes it may skip the wake-up and
// keep the earlier products; if no, the step runs as usual.
//
// What "the same" means, all of it required:
//   kind        the node kind (agent / script / judge / call / pipeline)
//   content     the block file's sha256 (agent nodes) or the script text and
//               declared outputs (script), the connector file (call), the child
//               flow (pipeline) — whatever defines what the step does
//   executor    the executor and model an agent node would start
//   prompt      the fixed prompt prefix version (an agent's prompt changed = new
//               behaviour, so a different fingerprint)
//   context     the stage context file's sha256 (its inputs, the retrieved notes)
//   params      the flow params the step can read, key by key
//   credentials the credential NAMES and their content hashes the node uses — a
//               rotated value gives a different fingerprint, without storing it
//   timeout     the deadline the step would run under
//
// Never reused, whatever the fingerprint says: a failed step (a failure would be
// inherited), the human gates (a verdict is a person's act, not a product) and a
// step whose node does not declare `cache: reuse`.
//
// This module is pure: it computes fingerprints and decides. Writing the event
// and showing the badge are the orchestrator's and the page's work.
import crypto from 'node:crypto';

export const FINGERPRINT_VERSION = 1;

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

// JSON with sorted keys, so the same value always hashes the same way.
export function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// The fingerprint of one step. `parts` holds what the caller knows; anything it
// leaves out is simply not part of the identity (and so cannot make two different
// steps collide).
export function fingerprint(parts) {
  const body = {
    v: FINGERPRINT_VERSION,
    kind: parts.kind ?? 'agent',
    content: parts.content ?? null,
    executor: parts.executor ?? null,
    prompt: parts.prompt ?? null,
    contextSha256: parts.contextSha256 ?? null,
    params: Object.fromEntries(Object.entries(parts.params ?? {}).sort(([a], [b]) => a.localeCompare(b))),
    credentials: Object.fromEntries(Object.entries(parts.credentials ?? {}).map(([k, v]) => [k, sha(String(v))]).sort(([a], [b]) => a.localeCompare(b))),
    timeoutS: parts.timeoutS ?? null,
  };
  return `sha256:${sha(canon(body))}`;
}

// May this node be reused at all? Only an explicit `cache: reuse`; default off.
export function reuseEnabled(node) {
  return node?.cache === 'reuse';
}

// One candidate from an earlier run: what its stage.end says about the step.
// Returns a plain record the chooser can read; never the products themselves.
export function candidateOf({ runId, event, fingerprint: fp }) {
  const p = event?.payload ?? {};
  return {
    runId: String(runId ?? ''),
    stage: event?.stage ?? null,
    iteration: event?.iteration ?? null,
    seq: event?.seq ?? null,
    at: event?.ts ?? null,
    status: p.status ?? null,
    reused: p.reused ?? null,
    fingerprint: fp ?? p.fingerprint ?? null,
    submit: p.submit ?? null,
  };
}

// Pick the candidate to reuse: same fingerprint, status ok, the newest one, and
// never a step that was itself only a reuse of something (so a chain of reuses
// cannot point back at a lost product across many runs — it always names the run
// that actually produced it). A candidate whose products are gone (`keep: false`)
// is skipped.
export function chooseReuse({ fingerprint: fp, candidates }) {
  const ok = (candidates ?? [])
    .filter((c) => c && c.fingerprint === fp && c.status === 'ok' && !c.reused && c.runId)
    .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || (Number(b.seq) || 0) - (Number(a.seq) || 0));
  return ok[0] ?? null;
}

// The stage.end payload of a reused step: it says what it reused in full, so the
// page and a person can both see it was not run now.
export function reusedPayload({ candidate, submit }) {
  return {
    status: 'ok',
    submit: submit ?? candidate?.submit ?? null,
    tools: [],
    fingerprint: candidate?.fingerprint ?? null,
    reused: {
      from_run: candidate.runId,
      stage: candidate.stage,
      iteration: candidate.iteration,
      seq: candidate.seq,
      at: candidate.at,
    },
  };
}

// The run.end summary line: how many steps were reused in this run.
export function reuseSummary(chosen) {
  const n = (chosen ?? []).filter(Boolean).length;
  return n ? { reusedSteps: n } : {};
}
