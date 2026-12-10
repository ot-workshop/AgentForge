// #85 (员工一号's test: a run id written in Chinese made `.forge/runs/animal-html2-猫`,
// the run succeeded, and the records page then could not open any of its products —
// 400 「run 是 run id」). ONE rule for a run id, used by every entry that names one:
// the CLI (`run --run`, `rerun --new-run`), the server (`/run`, `/records/run/<id>`,
// `/records/artifact?run=`, the bundle) and any old path check. A run id is a single
// directory name: a letter or digit first, then letters, digits, `.`, `_`, `-`, at most
// 128 characters — no path separator, no space, no CJK, nothing that changes directory.
export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validRunId(id) {
  return RUN_ID_RE.test(String(id ?? ''));
}

// The sentence a refusal uses, so every entry says the same thing.
export const RUN_ID_HINT = 'a run id is one directory name: start with a letter or digit, then letters, digits, "." "_" "-" (no spaces, no "/", no Chinese) — e.g. animal-html2-cat';
