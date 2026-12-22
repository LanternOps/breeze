/**
 * Device org-move hook (#6354 W01): a workstation grant proves "someone at
 * THIS device in THIS org"; once the device leaves the org that proof is
 * void. Called from routes/devices/moveOrg.ts inside its explicit `tx`,
 * after the device row is locked FOR UPDATE and before `UPDATE devices SET
 * org_id`. Pending challenges expire, unconsumed grants are revoked;
 * consumed history is untouched (the gate rechecks the device's org under
 * the same subject locks on any retry, so a consumed-but-undispatched grant
 * cannot regain authorization after the move).
 *
 * Never opens a second DB context or uses ambient `db`: everything goes
 * through the caller's transaction handle.
 */
import { sql } from 'drizzle-orm';
import { withSubjectLocks, type Tx } from './locks';

export async function revokeWorkstationGrantsForMove(tx: Tx, sourceOrgId: string, deviceId: string): Promise<void> {
  await withWorkstationSubjectLocks(tx, sourceOrgId, deviceId, async () => {
    await tx.execute(sql`UPDATE caller_verifications
      SET status=CASE WHEN status='pending' THEN 'expired'::caller_verification_status ELSE 'revoked'::caller_verification_status END
      WHERE org_id=${sourceOrgId}::uuid AND workstation_device_ref=${deviceId}::uuid
      AND method='workstation' AND status IN ('pending','verified') AND consumed_at IS NULL`);
  });
}

/**
 * Lock the device's open verifications without changing them, for a transaction
 * that ends the device's commands before it revokes them (the install boundary).
 * The order is that of whoever withdraws a command: subject locks, verification,
 * then its command. An answer has its command first, but it takes the device row
 * before the verification, and the caller holds that row already.
 */
export async function lockWorkstationVerifications(tx: Tx, orgId: string, deviceId: string): Promise<void> {
  await withWorkstationSubjectLocks(tx, orgId, deviceId, async () => {
    await tx.execute(sql`SELECT id FROM caller_verifications
      WHERE org_id=${orgId}::uuid AND workstation_device_ref=${deviceId}::uuid
      AND method='workstation' AND status IN ('pending','verified') AND consumed_at IS NULL
      ORDER BY id FOR UPDATE`);
  });
}

async function withWorkstationSubjectLocks(tx: Tx, orgId: string, deviceId: string, fn: () => Promise<void>): Promise<void> {
  const rows = await tx.execute(sql`SELECT requester_binding_id, target_binding_id FROM caller_verifications
    WHERE org_id=${orgId}::uuid AND workstation_device_ref=${deviceId}::uuid
    AND method='workstation' AND status IN ('pending','verified')`);
  const ids = (rows as unknown as Array<{ requester_binding_id: string | null; target_binding_id: string | null }>)
    .flatMap((r) => [r.requester_binding_id, r.target_binding_id]);
  await withSubjectLocks(tx, ids, fn);
}
