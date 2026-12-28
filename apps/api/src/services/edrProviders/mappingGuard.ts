import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { edrConnections, edrTenants } from '../../db/schema';
import type { EdrSyncTx } from './persist';

/*
 * One live mapping per vendor tenant (#8169).
 *
 * A partner may hold several connections to one vendor, and two of them can
 * reach the same vendor tenant (the partner's key and that customer's own key).
 * Each connection has its own edr_tenants row, so without this guard the rows
 * could be mapped to two different orgs, and one customer's endpoints and
 * detections would show under another customer.
 *
 * Not a unique index: provider lives on edr_connections, and an index would fail
 * to build where a duplicate already exists. So every writer that can set
 * edr_tenants.org_id must come through here first;
 * mapping.writer.contract.test.ts pins that list.
 */

/** Rows that map one of this partner's tenants of this vendor, whatever the state of their connection. */
const mappedRowOf = (o: { partnerId: string; provider: string }) => and(
  eq(edrTenants.partnerId, o.partnerId),
  eq(edrConnections.provider, o.provider),
  isNotNull(edrTenants.orgId),
);

export interface EdrTenantHolder {
  tenantId: string;
  connectionId: string;
  connectionName: string;
}

export class EdrTenantClaimedError extends Error {
  readonly code = 'tenant_mapped_elsewhere';
  readonly other: EdrTenantHolder;
  constructor(other: EdrTenantHolder) {
    super(`This vendor tenant is already mapped through the connection "${other.connectionName}". Unmap it there first.`);
    this.name = 'EdrTenantClaimedError';
    this.other = other;
  }
}

/**
 * Serialize on the vendor tenant, then return another row that already maps it,
 * or null. Call it inside the caller's transaction BEFORE org_id is written; the
 * lock is held until that transaction ends, so a concurrent mapping of the same
 * vendor tenant waits and then sees this one.
 *
 * Two statements on purpose: under READ COMMITTED each statement takes its
 * snapshot when it starts, so a check in the same statement as the lock would
 * not see what the previous holder committed while this one waited.
 *
 * Any mapped row counts, on a disabled connection and for a tenant the vendor no
 * longer lists too: both come back on their own, mapping included.
 *
 * Lock order: a caller holds its own connection's `edr-provider-sync` lock first,
 * never asks for another connection's while holding this one, and takes several
 * of these in one fixed order. So two callers can never wait on each other.
 */
export async function lockAndFindOtherMapping(
  tx: EdrSyncTx,
  o: { partnerId: string; provider: string; vendorTenantId: string; exceptTenantId: string },
): Promise<EdrTenantHolder | null> {
  const lockKey = `edr_vendor_tenant:${o.partnerId}:${o.provider}:${o.vendorTenantId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`);
  const [other] = await tx
    .select({
      tenantId: edrTenants.id,
      connectionId: edrTenants.connectionId,
      connectionName: edrConnections.name,
    })
    .from(edrTenants)
    .innerJoin(edrConnections, eq(edrConnections.id, edrTenants.connectionId))
    .where(and(
      mappedRowOf(o),
      eq(edrTenants.vendorTenantId, o.vendorTenantId),
      ne(edrTenants.id, o.exceptTenantId),
    ))
    .orderBy(edrTenants.createdAt)
    .limit(1);
  return other ?? null;
}

/**
 * Vendor tenant ids the partner already maps through its OTHER connections to
 * this vendor. A plain read to choose candidates by; it decides nothing, since a
 * mapping can commit right after it. Only `lockAndFindOtherMapping` does.
 */
export async function vendorTenantsMappedElsewhere(
  tx: EdrSyncTx,
  conn: { id: string; partnerId: string; provider: string },
): Promise<Set<string>> {
  const rows = await tx
    .select({ vendorTenantId: edrTenants.vendorTenantId })
    .from(edrTenants)
    .innerJoin(edrConnections, eq(edrConnections.id, edrTenants.connectionId))
    .where(and(mappedRowOf(conn), ne(edrTenants.connectionId, conn.id)));
  return new Set(rows.map((r) => r.vendorTenantId));
}
