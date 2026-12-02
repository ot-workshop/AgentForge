// Flow-level triggers (#流水线:#39): when a flow may start on its own.
//
//   triggers:
//     - type: schedule            # the one kind the server runs
//       cron: "0 8 * * *"         # minute hour day-of-month month day-of-week, 5 fields
//       params: { goal: "..." }   # only names the flow declares; checked like --param
//     - type: manual              # default: the flow only runs when a person starts it
//     - type: webhook             # recorded, no HTTP entry point yet
//
// The cron reader here is a deliberately small subset: numbers, `*`, lists `a,b`,
// ranges `a-b`, steps `*/n` and `a-b/n`. Names (`MON`, `JAN`) and the `@hourly`
// macros are refused, not guessed. The day-of-week field is 0-7 with 0 and 7 both
// Sunday and is matched together with day-of-month as "either" (the usual cron
// reading, and the one that makes `0 8 1 * 1` mean "8:00 every 1st and every
// Monday"), which is written down because cron implementations differ there.
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yamlish.js';
import { flowConfigOf } from './flow-start.js';

export const TRIGGER_TYPES = ['manual', 'schedule', 'webhook'];
const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]; // minute, hour, dom, month, dow

// Parse one cron field into the set of numbers it allows, or `null` when it is
// not this subset. `*` is the whole range; `*/n` every n-th value from the bottom.
export function parseCronField(field, [lo, hi]) {
  if (typeof field !== 'string' || field.trim() === '') return null;
  const values = new Set();
  for (const part of field.split(',')) {
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) return null;
    const [range, stepRaw] = stepSplit;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (step < 1) return null;
    }
    let a;
    let b;
    if (range === '*') {
      a = lo;
      b = hi;
    } else {
      const m = /^(\d+)(?:-(\d+))?$/.exec(range);
      if (!m) return null;
      a = Number(m[1]);
      b = m[2] === undefined ? (stepRaw === undefined ? a : hi) : Number(m[2]);
      if (a < lo || a > hi || b < lo || b > hi || b < a) return null;
    }
    for (let v = a; v <= b; v += step) values.add(v);
  }
  return values.size ? values : null;
}

// Parse a 5-field expression into five Sets, or null with a reason.
export function parseCron(expr) {
  if (typeof expr !== 'string') return { ok: false, reason: 'cron is a 5-field string' };
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return { ok: false, reason: `cron has 5 fields (minute hour day month weekday), got ${fields.length}` };
  const sets = [];
  for (let i = 0; i < 5; i++) {
    const s = parseCronField(fields[i], FIELD_RANGES[i]);
    if (!s) return { ok: false, reason: `field ${i + 1} (${['minute', 'hour', 'day', 'month', 'weekday'][i]}) is not supported: ${JSON.stringify(fields[i])}` };
    sets.push(s);
  }
  return { ok: true, sets, fields };
}

const msOf = (d) => (d instanceof Date ? d.getTime() : Number(d));
const minOf = (d) => Math.floor(msOf(d) / 60000) * 60000;

// Does the local minute `date` (server time zone) satisfy the expression?
export function cronMatches(expr, date) {
  const parsed = typeof expr === 'string' ? parseCron(expr) : expr;
  if (!parsed || !parsed.ok) return false;
  const [min, hour, dom, mon, dow] = parsed.sets;
  if (!min.has(date.getMinutes()) || !hour.has(date.getHours()) || !mon.has(date.getMonth() + 1)) return false;
  const domHit = dom.has(date.getDate());
  const dowHit = dow.has(date.getDay()) || (date.getDay() === 0 && dow.has(7));
  // Either day field matching is enough (documented above); `*` on both is every day.
  return domHit || dowHit;
}

// The local minute a schedule last fired on, if the scheduler recorded it.
// `.forge/schedule/<flow>-<n>.last` holds one epoch-ms line; a minute that was
// missed while the server was down is NOT made up (it fires at or after the next
// matching minute; the scheduler starts its clock at "now").
function stampFile(rootDir, id) {
  return path.join(rootDir, '.forge', 'schedule', `${String(id).replace(/[^A-Za-z0-9_.-]+/g, '_')}.last`);
}

export function readLastFired(rootDir, id) {
  try {
    const raw = fs.readFileSync(stampFile(rootDir, id), 'utf8').trim();
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function writeLastFired(rootDir, id, ms) {
  const f = stampFile(rootDir, id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${minOf(ms)}\n`);
}

// Every flow under `<root>/flows/*.yaml` with a `schedule` trigger, in file order.
export function scheduledFlows(rootDir, dir = 'flows') {
  const out = [];
  const base = path.join(rootDir, dir);
  if (!fs.existsSync(base)) return out;
  for (const name of fs.readdirSync(base).sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    let doc;
    try {
      doc = parseYaml(fs.readFileSync(path.join(base, name), 'utf8'));
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    // #43 ②: triggers live on the flow's start node (or still at the top level).
    const configured = flowConfigOf(doc).triggers;
    const triggers = Array.isArray(configured) ? configured : [];
    triggers.forEach((t, i) => {
      if (t?.type === 'schedule' && typeof t.cron === 'string' && parseCron(t.cron).ok) {
        out.push({ id: `${dir}/${name}#${i}`, flow: `${dir}/${name}`, cron: t.cron, params: t.params && typeof t.params === 'object' && !Array.isArray(t.params) ? t.params : {} });
      }
    });
  }
  return out;
}

// Decide what the scheduler starts for the tick that sees instant `now`. It fires
// only when this tick crosses into a new minute; a flow fires once per matching
// minute (its recorded `lastFired`, then a per-process `seen` set), and not while a
// run it started is still going (`open`). Minutes missed while the process was down
// are not made up: only the minute this tick landed in is judged.
export function dueStarts({ flows, now, lastTick, firedThisMinute = new Set(), open = new Set() }) {
  const minute = minOf(now);
  if (lastTick !== null && lastTick !== undefined && minute <= minOf(lastTick)) return { starts: [], minute };
  const starts = [];
  for (const f of flows) {
    if (open.has(f.id)) continue; // a previous run of this flow has not ended
    if (firedThisMinute.has(f.id)) continue;
    const prev = f.lastFired ?? 0;
    if (prev >= minute) continue; // this minute was already started (restart, rerun of a tick)
    if (!cronMatches(f.cron, new Date(minute))) continue;
    starts.push({ id: f.id, flow: f.flow, cron: f.cron, params: f.params, at: minute });
  }
  return { starts, minute };
}
