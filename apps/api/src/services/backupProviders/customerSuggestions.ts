/**
 * PURE backup-provider customer -> org name suggestions (#12933). Nothing here
 * reads or writes the database: the caller loads the connection's customers and
 * the partner's mappable orgs, and a person confirms each suggestion through
 * `acceptCustomerSuggestions` (mapping.ts), which recomputes it server-side.
 *
 * Sync never applies a suggestion. Auto-mapping stays external-code only
 * (`resolveCustomerAutoMappings`), because renaming an org to match an unmapped
 * vendor customer must not capture that customer's backup inventory.
 */
import type { BackupProviderCustomerMappingSource } from '../../db/schema/backupProviders';
import {
  buildOrgSuggestions,
  resolveAutoMappings,
  type AutoMapOrgRow,
  type OrgSuggestion,
} from '../externalTenantMapping';

export interface BackupCustomerRowForMatch {
  id: string;
  vendorCustomerName: string;
  vendorExternalCode: string | null;
  orgId: string | null;
  mappingSource: BackupProviderCustomerMappingSource | null;
}

export type BackupCustomerSuggestion = OrgSuggestion<{ customerId: string; vendorCustomerName: string }>;

/**
 * Only a customer nobody has decided yet gets a suggestion. `manual_unmapped`
 * is a person's decision to leave it unmapped, the backup equivalent of an
 * ignored Pax8 company.
 */
export function isSuggestibleCustomer(row: BackupCustomerRowForMatch): boolean {
  return row.orgId === null && row.mappingSource !== 'manual_unmapped';
}

/**
 * Suggestions for every customer of ONE connection. `rows` must be all of that
 * connection's customers (mapped ones too), so an org already held by a mapped
 * customer is never suggested to another. `orgs` is the connection partner's
 * `loadMappableOrgs` result.
 *
 * An org that an undecided customer's external code will claim on the next
 * sync (`resolveAutoMappings`, the same rule `autoMapCustomers` applies) is
 * claimed too, the way EDR's `listNameSuggestions` does it, so accepting a
 * name match can never set up two customers on one org.
 */
export function buildBackupCustomerSuggestions(
  rows: readonly BackupCustomerRowForMatch[],
  orgs: readonly AutoMapOrgRow[],
): Map<string, BackupCustomerSuggestion> {
  const nameById = new Map(rows.map((r) => [r.id, r.vendorCustomerName]));
  const claimedOrgIds = new Set(rows.flatMap((r) => (r.orgId ? [r.orgId] : [])));
  const pendingCodeClaims = resolveAutoMappings(
    rows
      .filter((r) => r.orgId === null && r.mappingSource === null)
      .map((r) => ({ id: r.id, vendorName: r.vendorCustomerName, vendorExternalCode: r.vendorExternalCode })),
    orgs.filter((o) => !claimedOrgIds.has(o.id)),
  );
  for (const claim of pendingCodeClaims) claimedOrgIds.add(claim.orgId);

  return buildOrgSuggestions({
    records: rows.filter(isSuggestibleCustomer).map((r) => ({ id: r.id, name: r.vendorCustomerName })),
    claimedOrgIds,
    orgs,
    describeRecord: (customerId) => ({ customerId, vendorCustomerName: nameById.get(customerId) ?? '' }),
  });
}

/**
 * Drop every suggestion that names an org `canAccessOrg` refuses. An ambiguous
 * suggestion goes entirely if any candidate is refused: listing only some of
 * the candidates would make the rest look like a unique match.
 */
export function restrictSuggestionsToOrgs<TPeer>(
  suggestions: ReadonlyMap<string, OrgSuggestion<TPeer>>,
  canAccessOrg: (orgId: string) => boolean,
): Map<string, OrgSuggestion<TPeer>> {
  const out = new Map<string, OrgSuggestion<TPeer>>();
  for (const [id, s] of suggestions) {
    const orgIds = s.status === 'ambiguous' ? s.candidates.map((c) => c.orgId) : [s.orgId];
    if (orgIds.every(canAccessOrg)) out.set(id, s);
  }
  return out;
}
