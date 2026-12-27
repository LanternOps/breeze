import { sql } from 'drizzle-orm';
import { db, runAfterDbContextExit, withSystemDbAccessContext } from '../db';
import type { PartnerTrustState } from '../db/schema/orgs';
import { createDeviceExecuteBatchGate, type DeviceExecuteTrustSnapshot } from './partnerTrust.commands';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The org's partner and that partner's trust state, read on the CALLER'S
 * transaction through `breeze_org_partner_trust_state` (migration
 * 2026-12-05-110000). An org-scoped context cannot read `partners`, and the
 * alternative, the system-context readers in `partnerTrust.repo`, borrows a
 * second pooled connection while the caller still holds this one (#1105,
 * #15416). Savepointed, so a failure leaves the transaction usable.
 */
export async function readOrgTrustSnapshot(tx: Pick<Tx, 'transaction'>, orgId: string): Promise<DeviceExecuteTrustSnapshot> {
  return tx.transaction(async (sp) => {
    const rows = (await sp.execute(
      sql`SELECT partner_id, trust_state FROM public.breeze_org_partner_trust_state(${orgId}::uuid)`,
    )) as unknown as Array<{ partner_id: string | null; trust_state: string | null }>;
    return {
      partnerId: rows[0]?.partner_id ?? null,
      // Any value other than 'trusted' is denied by the gate, so an
      // unexpected string can only fail closed.
      trustState: (rows[0]?.trust_state ?? null) as PartnerTrustState | null,
    };
  });
}

let lastDenialAudit: Promise<unknown> = Promise.resolve();

/**
 * After the transaction, and one at a time: a run over many devices denies each
 * of them, and each audit takes a pooled connection of its own.
 */
function auditDenialInTurn(label: string, work: () => unknown): void {
  runAfterDbContextExit(label, () => {
    const audit = lastDenialAudit.then(work);
    lastDenialAudit = audit.catch(() => undefined);
    return audit;
  });
}

/**
 * `assertDeviceExecuteAllowed` for a caller that holds a transaction: the same
 * verdict, read on that transaction, with the denial audit written after it has
 * settled. With no context held it opens a system one for the read.
 */
export function assertDeviceExecuteAllowedOnHeldTransaction(
  device: { id: string; orgId: string },
  commandType: string,
  userId?: string | null,
): Promise<void> {
  return createDeviceExecuteBatchGate(
    device.id,
    () => withSystemDbAccessContext(() => readOrgTrustSnapshot(db, device.orgId)),
    auditDenialInTurn,
  )(commandType, userId);
}
