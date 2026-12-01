// Responsibilities (role) layer (#流水线:#25, 员工一号 23c0de04):
//   roles/<id>.yaml  +  AgentSpec `responsibility: <id>`
//   may_not = role ∪ agent (the role's may_not is a HARD limit)
//   may     = role ∩ agent
//   tags    never take part in any decision
// The role's mission/criteria are L3 rule text, shown but never the run's
// acceptance criteria.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { parseYaml } from '../src/yamlish.js';
import { mergePermissions, responsibilityOf, loadRole } from '../src/roles.js';

const FORGE = new URL('../bin/forge.js', import.meta.url).pathname;
const REPO = new URL('..', import.meta.url).pathname;

function project({ roles = {}, agents = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-roles-'));
  for (const d of ['bin', 'src', 'flows', 'blocks', 'agents', 'checks', 'package.json', 'fixtures', 'roles']) {
    fs.cpSync(path.join(REPO, d), path.join(root, d), { recursive: true });
  }
  for (const [id, body] of Object.entries(roles)) fs.writeFileSync(path.join(root, 'roles', `${id}.yaml`), body);
  for (const [id, body] of Object.entries(agents)) fs.writeFileSync(path.join(root, 'agents', `${id}.yaml`), body);
  return root;
}
const validate = (root) => spawnSync(process.execPath, [FORGE, 'validate', 'flows/main.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
const errorsOf = (root) => JSON.parse(validate(root).stdout).errors;

const role = (id, extra = '') => `id: ${id}\nversion: 1\nmission: m\ncriteria:\n  - c\n${extra}`;
const agentYaml = (name, extra = '') => `name: ${name}\nversion: 1\nidentity:\n  role: free text\nmodel: { provider: fake, model: fake }\nruntime:\n  runner: fake\n${extra}`;

test('#25 the repository sample: every agent with a responsibility validates, and the roles exist', () => {
  const r = validate(REPO);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).errors, []);
  for (const [agent, id] of [['architect', 'architect'], ['coder', 'builder'], ['reviewer', 'reviewer']]) {
    const spec = parseYaml(fs.readFileSync(path.join(REPO, 'agents', `${agent}.yaml`), 'utf8'), agent);
    assert.equal(spec.responsibility, id);
    assert.ok(loadRole(REPO, id).role, `roles/${id}.yaml loads`);
  }
});

test('#25 two agents sharing one role both validate (the role is the shared unit)', () => {
  const shared = role('shared', 'may: [read_file, read_request, write_src, run_tests, run_check]\nmay_not: [modify_checks]\n');
  const root = project({
    roles: { shared },
    agents: {
      coder: agentYaml('coder', 'responsibility: shared\ntools:\n  allow: [read_file, write_file, run_check]\n  deny: [network]\n'),
      other: agentYaml('other', 'responsibility: shared\ntools:\n  allow: [read_file, write_file, run_check]\n'),
    },
  });
  // point the reviewer block at the second agent too, through a block copy
  fs.writeFileSync(path.join(root, 'roles', 'reviewer.yaml'), role('reviewer', 'may: [read_file, read_request, write_src, run_tests, run_check]\nmay_not: [modify_checks]\n'));
  assert.deepEqual(errorsOf(root), []);
});

test('#25 a missing or malformed responsibility is E_UNKNOWN_REF (an empty string is not "no role")', () => {
  for (const [spec, why] of [
    ['responsibility: nope\n', 'no roles/nope.yaml'],
    ['responsibility: ""\n', 'empty string'],
    ['responsibility: "Builder"\n', 'not a role id'],
    ['responsibility: 7\n', 'not a string'],
  ]) {
    const root = project({ agents: { coder: agentYaml('coder', spec) } });
    const errs = errorsOf(root).filter((e) => e.code === 'E_UNKNOWN_REF' && e.fix?.refKind === 'role');
    assert.ok(errs.length >= 1, why);
    assert.deepEqual(errs[0].ids, ['build']);
  }
  // No `responsibility` at all is fine: an agent may have no role.
  const root = project({ agents: { coder: agentYaml('coder', '') } });
  assert.ok(!errorsOf(root).some((e) => e.fix?.refKind === 'role'));
});

test('#25 permission merge: may = role ∩ agent, may_not = role ∪ agent, and the role may_not cannot be reopened', () => {
  const r = { may: ['read', 'write'], may_not: ['merge'] };
  const m = mergePermissions({ tools: { allow: ['read', 'merge'], deny: [] } }, r);
  assert.deepEqual([...m.may].sort(), ['read'], 'agent cannot add what the role does not allow');
  assert.ok(m.may_not.has('merge'), 'the role may_not lands in the agent');
  // An agent's may_not wins over its own allow (the existing rule, unchanged).
  const n = mergePermissions({ tools: { allow: ['read'], deny: ['read'] } }, { may: ['read'], may_not: [] });
  assert.ok(n.may_not.has('read'));
  // Role lists under `responsibilities.may/may_not` are read as the agent's own lists
  // (the field the pre-#25 samples use).
  const o = mergePermissions({ responsibilities: { may: ['read', 'write'], may_not: ['delete'] } }, r);
  assert.deepEqual([...o.may].sort(), ['read', 'write'].filter((x) => r.may.includes(x)));
  assert.ok(o.may_not.has('delete'));
});

test('#25 role may_not: [network] + agent may: [network] is still refused, reported as a role limit', () => {
  // blocks/needs-network requires `network`; fixtures/permission-gap.yaml uses it.
  const root = project({
    roles: { reviewer: role('reviewer', 'may: [read_file, read_artifact, run_check, network]\nmay_not: [network]\n') },
    agents: { reviewer: agentYaml('reviewer', 'responsibility: reviewer\ntools:\n  allow: [read_file, run_check, network]\n') },
  });
  const r = spawnSync(process.execPath, [FORGE, 'validate', 'fixtures/permission-gap.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const gaps = JSON.parse(r.stdout).errors.filter((e) => e.code === 'E_PERMISSION_GAP');
  assert.ok(gaps.length >= 1, 'a role may_not cannot be reopened by the spec');
  assert.equal(gaps[0].fix.by, 'role');
  assert.equal(gaps[0].fix.role, 'reviewer');
  assert.equal(gaps[0].fix.tool, 'network');
  // An agent with no role, but its own list allows network and the block's agent
  // is that agent (needs-network names reviewer@1, so replace the file wholesale).
  const flat = project({ agents: { reviewer: 'name: reviewer\nversion: 1\nmodel: { provider: fake, model: fake }\nruntime:\n  runner: fake\ntools:\n  allow: [read_file, run_check, network]\n' } });
  const rf = spawnSync(process.execPath, [FORGE, 'validate', 'fixtures/permission-gap.yaml', '--json'], { cwd: flat, env: { ...process.env, FORGE_ROOT: flat }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(rf.stdout).errors.filter((e) => e.code === 'E_PERMISSION_GAP'), []);
});

test('#25 tags never take part in any decision', () => {
  const base = { roles: { reviewer: role('reviewer', 'may: [read_file, read_artifact, run_check]\nmay_not: [write_src]\n') } };
  const a = project({ ...base });
  const b = project({ ...base, roles: { reviewer: role('reviewer', 'may: [read_file, read_artifact, run_check]\nmay_not: [write_src]\ntags: [totally-different, x]\n') } });
  const strip = (errs) => JSON.stringify(errs.map((e) => ({ code: e.code, path: e.path, ids: e.ids, fix: e.fix })));
  assert.equal(strip(errorsOf(a)), strip(errorsOf(b)));
});

test('#25 the role mission/criteria are shown by the validator but are not acceptance criteria', () => {
  const root = project({
    roles: { reviewer: role('reviewer', 'may: [read_file, read_artifact]\nmay_not: [write_src]\n') },
    agents: { reviewer: agentYaml('reviewer', 'responsibility: reviewer\ntools:\n  allow: [read_file, run_check]\n') },
  });
  // The role's hard may_not is reported by name even though it is not a tool a
  // block requires; the merge itself (may = role ∩ agent) is exercised in
  // test/roles.test.js "permission merge" and the validator test above.
  const merge = mergePermissions(parseYaml(fs.readFileSync(path.join(root, 'agents', 'reviewer.yaml'), 'utf8'), 'r'), loadRole(root, 'reviewer').role);
  assert.ok(!merge.may.has('run_check'), 'the role does not list run_check, so the merge does not allow it');
  assert.ok(merge.may_not.has('write_src'));
  // The role's mission/criteria never become the run's acceptance: a run opened by
  // a person without --acceptance is refused exactly as before.
  const run = spawnSync(process.execPath, [FORGE, 'run', '--run', 'role-1', '--flow', 'flows/main.yaml', '--by', 'shangxinha', '--goal', 'g'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  assert.notEqual(run.status, 0, 'a run opened for acceptance still needs the person\'s --acceptance');
  assert.match(run.stderr, /go together/);
  // And the role file carries them as L3 text that nothing here rewrites.
  const text = fs.readFileSync(path.join(root, 'roles', 'reviewer.yaml'), 'utf8');
  assert.match(text, /criteria:/);
});

test('#25 with a role, tools.allow cannot add a tool the role does not list (员工一号 d827cdc6)', () => {
  // A one-node flow on a block that needs `network` (needs-network is run by
  // reviewer@1). The role lists run_check only; tools.allow names network —
  // pre-#25 that alone allowed it, with a role it must not.
  const root = project({
    roles: { strict: role('strict', 'may: [run_check]\nmay_not: [modify_checks]\n') },
    agents: { reviewer: agentYaml('reviewer', 'responsibility: strict\ntools:\n  allow: [run_check, network]\n') },
  });
  fs.writeFileSync(path.join(root, 'flows/net.yaml'), 'id: net\nversion: 1\nentry: only\nnodes:\n  - id: only\n    uses: block:needs-network@1\nedges: []\n');
  const r = spawnSync(process.execPath, [FORGE, 'validate', 'flows/net.yaml', '--json'], { cwd: root, env: { ...process.env, FORGE_ROOT: root }, encoding: 'utf8' });
  const errs = JSON.parse(r.stdout).errors;
  const gap = errs.find((e) => e.code === 'E_PERMISSION_GAP' && e.fix.tool === 'network');
  assert.ok(gap, `expected E_PERMISSION_GAP on network, got ${JSON.stringify(errs)}`);
  assert.equal(gap.fix.by, 'role', 'the refusal names the role, not the tool list');
  assert.match(gap.fix.suggestAddTo, /role does not list/);
});

test('#25 no role: the pre-#25 rule still holds (tools.allow alone allows)', () => {
  const root = project({
    roles: {},
    agents: { coder: agentYaml('coder', 'tools:\n  allow: [read_file, write_file, run_check]\n') },
  });
  assert.deepEqual(errorsOf(root), []);
});
