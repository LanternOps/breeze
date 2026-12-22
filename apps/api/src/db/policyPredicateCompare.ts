/**
 * The comparison step of the policy round trip in ./policyPredicateChecks.ts:
 * the policies on one table as recorded before the round trip against the
 * same table afterwards. Pure; no database access.
 */
import type { RoundTripFailure } from './policyPredicateChecks';

/** One policy, with USING and WITH CHECK as pg_get_expr returns them under a pinned search path. */
export interface PolicyRow {
  oid: number;
  name: string;
  cmd: string;
  permissive: boolean;
  roles: string;
  qual: string | null;
  with_check: string | null;
}

/**
 * One 'compare' failure per field that differs, per policy (matched by oid),
 * plus one for each policy that is gone or appeared.
 */
export function comparePolicies(table: string, before: PolicyRow[], after: PolicyRow[]): RoundTripFailure[] {
  const failures: RoundTripFailure[] = [];
  const fail = (policy: string, detail: string) =>
    failures.push({ table, policy, stage: 'compare', sqlstate: null, detail });
  const kind = (permissive: boolean) => (permissive ? 'permissive' : 'restrictive');
  const afterByOid = new Map(after.map((p) => [p.oid, p]));
  for (const b of before) {
    const a = afterByOid.get(b.oid);
    afterByOid.delete(b.oid);
    if (a === undefined) {
      fail(b.name, 'policy is gone after the round trip');
      continue;
    }
    if (a.name !== b.name) fail(b.name, `name changed to ${JSON.stringify(a.name)}`);
    if (a.cmd !== b.cmd) fail(b.name, `command changed from ${b.cmd} to ${a.cmd}`);
    if (a.permissive !== b.permissive) fail(b.name, `kind changed from ${kind(b.permissive)} to ${kind(a.permissive)}`);
    if (a.roles !== b.roles) fail(b.name, `roles changed from ${b.roles} to ${a.roles}`);
    if (a.qual !== b.qual) {
      fail(b.name, `USING changed from ${JSON.stringify(b.qual)} to ${JSON.stringify(a.qual)}`);
    }
    if (a.with_check !== b.with_check) {
      fail(b.name, `WITH CHECK changed from ${JSON.stringify(b.with_check)} to ${JSON.stringify(a.with_check)}`);
    }
  }
  for (const a of afterByOid.values()) fail(a.name, 'policy appeared during the round trip');
  return failures;
}
