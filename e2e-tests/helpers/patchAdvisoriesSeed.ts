import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeArgs } from './topologyPhysicalSeed';

/**
 * One candidate and one active instance advisory on the REAL worktree stack (#14136). The rows are
 * instance-level and system-only to everything but the platform admin routes, so they go in over
 * psql with the system scope elected in the same transaction. Package ids carry a run suffix so a
 * re-run against a live stack never collides with an earlier run's withdrawn row.
 */
export type PatchAdvisoriesFixture = {
  candidate: { id: string; packageId: string; version: string };
  active: { id: string; packageId: string; version: string };
};

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

function psql(sql: string): string {
  return execFileSync('docker', [...composeArgs(), 'exec', '-T', 'postgres', 'psql', '-U', 'breeze', '-d', 'breeze', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { cwd: repoRoot, encoding: 'utf8' }).trim();
}

export function seedPatchAdvisories(): PatchAdvisoriesFixture {
  const run = Date.now().toString(36);
  const candidate = { packageId: `E2e.Candidate${run}`, version: '1.0.0' };
  const active = { packageId: `E2e.Active${run}`, version: '2.0.0' };
  const out = psql(`
    BEGIN;
    SELECT set_config('breeze.scope', 'system', true);
    INSERT INTO patch_advisories (origin, source, package_id, version, severity, state, expires_at)
      VALUES ('instance', 'winget', '${candidate.packageId}', '${candidate.version}', 'removes_app', 'candidate', now() + interval '30 days');
    INSERT INTO patch_advisories (origin, source, package_id, version, severity, state, activated_at, expires_at)
      VALUES ('instance', 'winget', '${active.packageId}', '${active.version}', 'fails_to_install', 'active', now(), now() + interval '30 days');
    SELECT package_id || '=' || id FROM patch_advisories WHERE package_id IN ('${candidate.packageId}', '${active.packageId}');
    COMMIT;`);
  const ids = new Map(out.split('\n').filter((l) => l.includes('=')).map((l) => l.split('=') as [string, string]));
  const idOf = (pkg: string) => {
    const id = ids.get(pkg);
    if (!id) throw new Error(`patch advisory seed returned no id for ${pkg}:\n${out}`);
    return id;
  };
  return { candidate: { id: idOf(candidate.packageId), ...candidate }, active: { id: idOf(active.packageId), ...active } };
}

/** The stored state and withdrawal reason of one seeded advisory. */
export function advisoryRow(id: string): string {
  return psql(`BEGIN; SELECT set_config('breeze.scope', 'system', true); SELECT state || ':' || coalesce(withdrawal_reason, '') FROM patch_advisories WHERE id = '${id}'; COMMIT;`)
    .split('\n').find((l) => /^(candidate|active|withdrawn|expired):/.test(l)) ?? '';
}

const ADMIN_EMAIL = 'admin@breeze.local';

/**
 * The stack's seeded admin is not a platform admin; the page and its routes are for platform
 * admins only. Returns the value to put back, so the spec leaves the stack as it found it.
 */
export function setPlatformAdmin(on: boolean): boolean {
  const before = psql(`SELECT is_platform_admin FROM users WHERE email = '${ADMIN_EMAIL}'`) === 't';
  psql(`UPDATE users SET is_platform_admin = ${on} WHERE email = '${ADMIN_EMAIL}'`);
  return before;
}
