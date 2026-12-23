/**
 * One active audit baseline per organization and system. Every write that can
 * change which one is active (the route and the assistant's create) takes the
 * lock first and reads the baselines after it, in the same transaction.
 */
import { and, eq, ne, sql } from 'drizzle-orm';
import type { db } from '../db';
import { auditBaselines } from '../db/schema';
import type { AuditBaselineOsType } from './auditBaselineService';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface SwitchedOffBaseline { id: string; name: string }

/**
 * Makes other baseline writes of this organization wait until the transaction
 * ends. An advisory lock, because a row lock does not cover a baseline that is
 * being created. One lock for all systems, because an update can move a
 * baseline from one to another.
 */
export async function lockAuditBaselines(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`audit-baselines:${orgId}`}, 0))`);
}

/** Switches off the active baseline of a system, except `exceptId`, and returns what it switched off. */
export async function switchOffActiveBaselines(
  tx: Tx,
  target: { orgId: string; osType: AuditBaselineOsType; exceptId?: string; now: Date },
): Promise<SwitchedOffBaseline[]> {
  return tx
    .update(auditBaselines)
    .set({ isActive: false, updatedAt: target.now })
    .where(and(
      eq(auditBaselines.orgId, target.orgId),
      eq(auditBaselines.osType, target.osType),
      eq(auditBaselines.isActive, true),
      target.exceptId ? ne(auditBaselines.id, target.exceptId) : undefined,
    ))
    .returning({ id: auditBaselines.id, name: auditBaselines.name });
}

/** For the audit entry of a write: names what it switched off, if anything. */
export function switchedOffDetails(switchedOff: SwitchedOffBaseline[]) {
  return switchedOff.length > 0 ? { switchedOff } : {};
}
