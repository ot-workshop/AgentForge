// Responsibilities (role) layer (#流水线:#25, 员工一号 23c0de04, shangxinha db8fcb48).
//
// A role is a project object shared by every agent assigned to it:
//   roles/<id>.yaml: id, mission, criteria[], may[], may_not[], tags[], version?
// An AgentSpec points at one with `responsibility: <role-id>`.
//
// The merge is deliberately one-directional (the role can only narrow):
//   may_not = role.may_not ∪ agent.may_not        — a role's may_not is a HARD limit;
//             an agent listing the same tool under `may` cannot reopen it
//   may     = role.may ∩ agent.may                — a tool that has to come from the
//             role must be listed by the role; `tools.allow` still allows on its
//             own (the rule before #25), it only cannot reopen a may_not
//   tags    — presentation/aggregation only; never read by any decision here.
//
// The role's mission/criteria are project-level L3 rule text (a person edits
// them); they are shown in validation output and records but are never the run's
// acceptance criteria — `forge accept` still only checks the person's
// run.start acceptance.
import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from './yamlish.js';

export const ROLE_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

// Load one role file. Returns { role, file } or { missing: true } / { invalid, error }.
export function loadRole(projectRoot, id) {
  const file = path.join(projectRoot, 'roles', `${id}.yaml`);
  if (!fs.existsSync(file)) return { file, missing: true };
  let role;
  try {
    role = parseYaml(fs.readFileSync(file, 'utf8'), file);
  } catch (e) {
    return { file, invalid: true, reason: `roles/${id}.yaml is not valid YAML: ${e.message}` };
  }
  if (!role || typeof role !== 'object' || Array.isArray(role)) return { file, invalid: true, reason: `roles/${id}.yaml is not an object` };
  if (role.id !== id) return { file, invalid: true, reason: `roles/${id}.yaml declares id ${JSON.stringify(role.id ?? null)}` };
  const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return {
    file,
    role: {
      id,
      mission: typeof role.mission === 'string' ? role.mission : '',
      criteria: listOf(role.criteria),
      may: listOf(role.may),
      may_not: listOf(role.may_not),
      tags: listOf(role.tags),
    },
  };
}

// The `responsibility` pointer of an AgentSpec, as a status the validator can
// report: absent is fine (an agent may have no role), anything else must be a
// well-formed id naming an existing roles/<id>.yaml.
export function responsibilityOf(agent) {
  const r = agent?.responsibility;
  if (r === undefined || r === null) return { status: 'absent', id: null };
  if (typeof r !== 'string' || r.trim() === '') return { status: 'invalid', id: r ?? null, reason: 'responsibility must be a non-empty role id' };
  if (!ROLE_ID_RE.test(r)) return { status: 'invalid', id: r, reason: 'a role id is 1-64 chars: a-z 0-9 - starting with a letter' };
  return { status: 'ok', id: r };
}

// Merge a role into an AgentSpec's own tool permissions. `role` may be null.
export function mergePermissions(agent, role) {
  const ownMay = new Set(Array.isArray(agent?.tools?.allow) ? agent.tools.allow : []);
  const ownNot = new Set(Array.isArray(agent?.tools?.deny) ? agent.tools.deny : []);
  // Legacy `responsibilities.may/may_not` on the spec: kept as the agent's own
  // list (the field the existing samples already use), same as tools.allow/deny.
  for (const x of Array.isArray(agent?.responsibilities?.may) ? agent.responsibilities.may : []) ownMay.add(x);
  for (const x of Array.isArray(agent?.responsibilities?.may_not) ? agent.responsibilities.may_not : []) ownNot.add(x);
  const roleMay = new Set(role?.may ?? []);
  const roleNot = new Set(role?.may_not ?? []);
  // With a role, `may` is exactly the role's `may` narrowed by the agent's own
  // lists: a tool the role does not list is not allowed, and `tools.allow` cannot
  // add it back (员工一号 d827cdc6: the role layer is stricter than the pre-#25
  // rule, where tools.allow alone allowed; there `mergePermissions(agent, null)`).
  const may = role ? new Set([...ownMay].filter((x) => roleMay.has(x))) : new Set(ownMay);
  const may_not = new Set([...ownNot, ...roleNot]);
  const fromRole = [];
  for (const t of may) if (roleNot.has(t)) fromRole.push({ tool: t, rule: 'role may_not is a hard limit' });
  return { may, may_not, fromRole };
}

// The tools this agent can actually use per the merge above.
export function allowedTools(projectRoot, agent) {
  const ptr = responsibilityOf(agent);
  let role = null;
  if (ptr.status === 'ok') {
    const r = loadRole(projectRoot, ptr.id);
    role = r.role ?? null;
  }
  return { ...mergePermissions(agent, role), role, pointer: ptr };
}
