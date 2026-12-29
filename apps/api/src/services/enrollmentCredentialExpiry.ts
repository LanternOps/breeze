import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { extractRowCount } from '../db/rowCount';

/** Anything that runs a statement: the ambient `db`, or a transaction handle. */
export interface SqlExecutor {
  execute(statement: SQL): PromiseLike<unknown>;
}

export interface EnrollmentCredentialExpiryResult {
  enrollmentKeysExpired: number;
  installerTokensExpired: number;
}

/**
 * Expire every enrollment credential of the orgs: their installer bootstrap
 * tokens, then their enrollment keys. The one place suspension, deletion,
 * tenant deletion, offboarding, a partner suspension and an org merge expire
 * them, so all of them follow the same order. Run it inside the caller's
 * transaction (pass `executor` when the caller holds its own transaction
 * handle); the row locks it takes are held until that commits.
 *
 * Order, and why it closes the race with an installer redemption
 * (routes/installer.ts), which holds its parent key `FOR SHARE`, inserts a
 * child key in the token's org, then consumes the token re-checking the
 * token's own expiry against clock_timestamp():
 *
 *  1. Lock the keys this will expire and the parent keys of the orgs' live
 *     tokens, in id order, `FOR NO KEY UPDATE`. This conflicts with the
 *     redemption's `FOR SHARE`, so it waits for any redemption already
 *     holding a parent to commit, and a redemption that starts later waits
 *     for this transaction. Both sides take the parent key before the token,
 *     so the two cannot deadlock here. A caller that, before calling this,
 *     locks in a conflicting mode another row the redemption needs (the
 *     child key's org, site or token, which its foreign keys lock FOR KEY
 *     SHARE) can still deadlock with it; such a caller takes
 *     lockEnrollmentCredentialsForOrgIds first. Every caller does: the org
 *     merge before the loser's devices and sites, a suspension, delete or
 *     offboarding before the devices (the lock order is written out at the
 *     top of tenantLifecycle.ts).
 *  2. Expire the tokens. A later redemption's consume re-check then fails and
 *     it deletes its own child key.
 *  3. Expire the keys. Under READ COMMITTED this statement takes a new
 *     snapshot, so it sees, and expires, every child key a redemption
 *     committed while step 1 waited.
 *
 * Every unexpired token goes, exhausted ones included: a cancelled install
 * refunds a slot (installer.ts), which would otherwise reopen it. A token's
 * new expiry is `GREATEST(now(), created_at + 1ms)` because `expires_at >
 * created_at` is a CHECK and a token minted earlier in the same transaction
 * must not make the caller fail. Keys are compared and stamped in UTC
 * (`enrollment_keys.expires_at` is a timestamp without time zone, written in
 * UTC everywhere else), never against the API clock.
 */
export async function expireEnrollmentCredentialsForOrgIds(
  orgIds: readonly string[],
  executor: SqlExecutor = db,
): Promise<EnrollmentCredentialExpiryResult> {
  if (orgIds.length === 0) return { enrollmentKeysExpired: 0, installerTokensExpired: 0 };
  const ids = sql`ARRAY[${sql.join(orgIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`;

  await executor.execute(sql`
    SELECT ek.id
      FROM enrollment_keys ek
     WHERE (ek.org_id = ANY(${ids})
            AND (ek.expires_at IS NULL OR ek.expires_at > (now() AT TIME ZONE 'UTC')))
        OR ek.id IN (
             SELECT t.parent_enrollment_key_id
               FROM installer_bootstrap_tokens t
              WHERE t.org_id = ANY(${ids})
                AND t.expires_at > now())
     ORDER BY ek.id
       FOR NO KEY UPDATE OF ek`);

  const tokens = await executor.execute(sql`
    UPDATE installer_bootstrap_tokens
       SET expires_at = GREATEST(now(), created_at + interval '1 millisecond')
     WHERE org_id = ANY(${ids})
       AND expires_at > now()`);

  const keys = await executor.execute(sql`
    UPDATE enrollment_keys
       SET expires_at = (now() AT TIME ZONE 'UTC')
     WHERE org_id = ANY(${ids})
       AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'))`);

  return { enrollmentKeysExpired: extractRowCount(keys), installerTokensExpired: extractRowCount(tokens) };
}

/**
 * Step 1 of expireEnrollmentCredentialsForOrgIds on its own: lock the orgs'
 * live keys and the parent keys of their live tokens, in id order,
 * `FOR NO KEY UPDATE`, until the caller's transaction ends. A caller that
 * will later lock rows an installer redemption also locks (a child key insert
 * locks its org, site and token through its foreign keys) takes this first,
 * so it waits for a redemption holding its parent instead of deadlocking
 * with it. The org merge does: its walk moves sites long before it reaches
 * enrollment_keys (orgMerge.ts, Phase B). The statement must stay identical
 * to that step; enrollmentCredentialExpiry.test.ts compares the two.
 */
export async function lockEnrollmentCredentialsForOrgIds(
  orgIds: readonly string[],
  executor: SqlExecutor = db,
): Promise<void> {
  if (orgIds.length === 0) return;
  const ids = sql`ARRAY[${sql.join(orgIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`;
  await executor.execute(sql`
    SELECT ek.id
      FROM enrollment_keys ek
     WHERE (ek.org_id = ANY(${ids})
            AND (ek.expires_at IS NULL OR ek.expires_at > (now() AT TIME ZONE 'UTC')))
        OR ek.id IN (
             SELECT t.parent_enrollment_key_id
               FROM installer_bootstrap_tokens t
              WHERE t.org_id = ANY(${ids})
                AND t.expires_at > now())
     ORDER BY ek.id
       FOR NO KEY UPDATE OF ek`);
}
