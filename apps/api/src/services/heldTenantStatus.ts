import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { agentTenantStateFromRow, isTenantStateActive } from './tenantStatus';

type TenantStatusRow = {
  org_status: string | null;
  org_deleted_at: string | null;
  partner_status: string | null;
  partner_deleted_at: string | null;
};

/**
 * Whether the organization and its partner are active, read on the CALLER'S
 * transaction: the rule of `deviceTenantAcceptsCommand` for a caller that holds
 * locks and so must not open a second connection (#15416).
 *
 * Row level security hides `partners` from an organization-scoped context, so a
 * plain join there finds no partner and would answer false for an active
 * tenant. `breeze_org_tenant_status` (migration 2027-03-02-130200) returns the
 * statuses for an organization the caller has access to, as
 * `readOrgTrustSnapshot` does for partner trust. No access or no row answers
 * false. Savepointed, so a failure leaves the transaction usable. With no
 * context held it opens a system one for the read.
 */
export function orgAcceptsWorkOnHeldTransaction(orgId: string): Promise<boolean> {
  return withSystemDbAccessContext(() => db.transaction(async (sp) => {
    const [row] = (await sp.execute(
      sql`SELECT org_status, org_deleted_at, partner_status, partner_deleted_at FROM public.breeze_org_tenant_status(${orgId}::uuid)`,
    )) as unknown as TenantStatusRow[];
    return isTenantStateActive(row ? agentTenantStateFromRow({
      orgStatus: row.org_status,
      orgDeletedAt: row.org_deleted_at,
      partnerStatus: row.partner_status,
      partnerDeletedAt: row.partner_deleted_at,
    }) : null);
  }));
}
