// Probe: with `--flow`, manifest.flow.path and run.start.payload.flow must be
// the SAME string and must not carry the absolute prefix of the root
// (员工一号 a34c49e8 §4): a frozen run has to replay verbatim on another machine.
// usage: node flow-path-relative.mjs <repo>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = process.argv[2];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rel-'));
try {
  // Run from INSIDE the probe's own temp root (with flows/, blocks/, agents/, checks/
  // copied next to it), so
  // a relative --flow is valid there and an absolute one is rejected (26995e2e).
  // cwd = repo would make every --flow path "outside the root" by definition.
  // Only flows/ used to be copied: on #10 `run` validates the flow before it runs,
  // and a flow whose blocks/ cannot be found is refused (E_UNKNOWN_REF), so the
  // probe could no longer reach the manifest at all (found on 4de2dea, 08:5xZ).
  // roles/ too: since #25 an AgentSpec's `responsibility` is checked against it.
  for (const d of ['flows', 'blocks', 'agents', 'checks', 'roles']) if (fs.existsSync(path.join(repo, d))) fs.cpSync(path.join(repo, d), path.join(root, d), { recursive: true });
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(root, 'package.json'));
  const r = spawnSync(process.execPath, [path.join(repo, 'bin', 'forge.js'), 'run', '--run', 'rel-1', '--flow', 'flows/main.yaml'], {
    cwd: root,
    env: { ...process.env, FORGE_ROOT: root },
    encoding: 'utf8',
    timeout: 120_000,
  });
  const runDir = path.join(root, '.forge', 'runs', 'rel-1');
  if (r.status !== 0 || !fs.existsSync(path.join(runDir, 'manifest.json'))) {
    process.stdout.write(JSON.stringify({ ok: false, rc: r.status, stderr: (r.stderr || '').trim().split('\n').slice(-1)[0] ?? '' }) + '\n');
    process.exitCode = 1;
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
  const first = JSON.parse(fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').split('\n')[0]);
  const mp = manifest.flow?.path ?? null;
  const ep = first.payload?.flow ?? null;
  const ok = r.status === 0 && typeof mp === 'string' && mp === ep && !path.isAbsolute(mp) && !mp.startsWith(root);
  process.stdout.write(JSON.stringify({ ok, rc: r.status, manifest: mp, event: ep }) + '\n');
  process.exitCode = ok ? 0 : 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
