/** Report definitions that a technician may read but not change or generate. */
import { eq } from 'drizzle-orm';
import type { db } from '../db';
import { portalBranding } from '../db/schema';
import { isManagedEvidenceType } from './managedEvidenceRegistry';

/**
 * #4562 W10 — a 409, not a 403, for the same reason as `system_managed_report`:
 * the caller's permissions are fine, it is the definition's OWNERSHIP that
 * makes the mutation impossible while the customer portal exposes it.
 */
export const PORTAL_SELF_SERVICE_REPORT = {
  error: 'portal_self_service_report',
} as const;

/**
 * #4562 W10 — is this definition the org's canonical customer-portal report
 * (`portal_self_service`) while that org currently exposes portal reports?
 *
 * While `portal_branding.enable_reports` is on, the portal lists EVERY
 * completed run of the definition and downloads it as the customer's own
 * report (`portalRunListPredicate` keys on org + marker + status, minus
 * msp_staff-audience types and undelivered evidence — #6941, #5784), so
 * the MSP must not rewrite its customer-safe config (PUT), generate a run
 * under a tech's — possibly site-restricted — authority (POST /:id/generate),
 * or delete it (DELETE). Once the flag is off the definition is an ordinary
 * MSP-owned report again and every mutation is allowed. Spec §8.2 / R10-3.
 *
 * Takes the transaction (or `db`) so the write routes evaluate it on the
 * same connection that holds the `FOR UPDATE` lock.
 */
export async function isPortalSelfServiceLocked(
  tx: Pick<typeof db, 'select'>,
  definition: { portalSelfService: boolean; orgId: string | null },
): Promise<boolean> {
  // A partner-owned row (#3198 W01) has no org and is never the portal's
  // definition (portal_self_service is false by construction).
  if (!definition.portalSelfService || !definition.orgId) return false;
  const [branding] = await tx
    .select({ enableReports: portalBranding.enableReports })
    .from(portalBranding)
    .where(eq(portalBranding.orgId, definition.orgId))
    .limit(1);
  return branding?.enableReports === true;
}

/**
 * P2-3 (#4190) — is this definition owned by the platform rather than by a
 * human?
 *
 * TWO independent signals, deliberately OR-ed. `execution_scope_principal_kind
 * = 'system'` is the provenance the scheduled-report worker also keys on;
 * `type = 'ai_org_narrative'` (or, since Fleet Designer W01 #5651,
 * `'ai_fleet_design'`) is the report's identity. Either alone would leave a
 * gap: a row whose principal was somehow rewritten to 'user' is still a
 * narrative/design nobody can regenerate, and a future system-managed report
 * of an ordinary type would still have no acting user to mutate on behalf of.
 *
 * Reads and downloads never consult this — a system-managed report exists to be
 * read. Only the four mutation routes do.
 */
export function isSystemManagedReportDefinition(
  row: { type: string | null; executionScopePrincipalKind: string | null; portalSelfService?: boolean | null },
): boolean {
  return row.executionScopePrincipalKind === 'system'
    || row.type === 'ai_org_narrative'
    || row.type === 'ai_fleet_design'
    // #5784 W01: the org's ONE managed evidence definition — DEFINITION-based,
    // not type-based, because a managed evidence type also has ordinary
    // user-authored definitions a technician must keep full control of.
    || (row.type !== null && isManagedEvidenceType(row.type) && row.portalSelfService === true);
}
