import { inArray, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { cippTenantMappings, organizations } from '../db/schema';
import { listCippTenantMappings } from './cippSyncService';

export type CippTenantSuggestion = {
  cippTenantId: string;
  cippTenantDomain: string | null;
  cippTenantName: string | null;
  orgId: string;
  orgName: string;
  score: number;
  reason: string;
};

export interface CippTenantMappingForMatch {
  cippTenantId: string;
  cippTenantDomain: string | null;
  cippTenantName: string | null;
  orgId: string | null;
  ignored: boolean;
}

export interface CippMappableOrg {
  id: string;
  name: string;
  slug: string;
}

/**
 * The label a tenant domain is matched by. `acme.onmicrosoft.com` is the
 * tenant *acme* (the first label); `mail.acme.com` is `acme` too, and
 * `acme.co.uk` is `acme` — the label before the registrable suffix, not
 * the second-level suffix itself (`co`). The old code returned
 * `parts[parts.length - 2]`, i.e. `onmicrosoft` for every M365 tenant and
 * `co` for `.co.uk` domains, so no real tenant ever scored a domain hit.
 */
export function domainRoot(domain: string | null): string {
  if (!domain) return '';
  const d = domain.toLowerCase().trim().replace(/^\*\./, '');
  if (!d) return '';
  const parts = d.split('.').filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0]!;
  if (parts[parts.length - 2] === 'onmicrosoft') return parts[0]!;
  // Two-part suffixes (co.uk, com.au, ...) put the root label one earlier.
  const suffix = parts.slice(-2).join('.');
  if (['co.uk', 'com.au', 'co.nz', 'org.uk', 'com.br', 'co.in', 'com.mx'].includes(suffix)) {
    return parts.length >= 3 ? parts[parts.length - 3]! : parts[0]!;
  }
  return parts[parts.length - 2]!;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Pure suggestion builder (no DB): score every unmapped, un-ignored tenant
 * against every mappable org. An org already claimed by another tenant is
 * never suggested again — one org maps to one CIPP tenant.
 */
export function buildCippTenantSuggestionsFromData(
  mappings: readonly CippTenantMappingForMatch[],
  orgs: readonly CippMappableOrg[],
): CippTenantSuggestion[] {
  const claimedOrgIds = new Set<string>();
  for (const mapping of mappings) {
    if (!mapping.ignored && mapping.orgId) claimedOrgIds.add(mapping.orgId);
  }
  const suggestions: CippTenantSuggestion[] = [];
  for (const mapping of mappings) {
    if (mapping.orgId || mapping.ignored) continue;
    const domain = mapping.cippTenantDomain ?? null;
    const name = mapping.cippTenantName ?? null;
    const root = domainRoot(domain);
    for (const org of orgs) {
      if (claimedOrgIds.has(org.id)) continue;
      let score = 0;
      let reason = '';
      const orgName = normalize(org.name);
      const slug = normalize(org.slug);
      if (domain && root && (orgName.includes(root) || slug.includes(root))) {
        score += 3;
        reason = `domain root "${root}" matches org name/slug`;
      }
      if (name && orgName && (orgName === normalize(name) || normalize(name).includes(orgName) || orgName.includes(normalize(name)))) {
        score += 2;
        reason = reason ? `${reason}; name match` : 'tenant name matches org name';
      }
      if (score > 0) {
        suggestions.push({
          cippTenantId: mapping.cippTenantId,
          cippTenantDomain: domain,
          cippTenantName: name,
          orgId: org.id,
          orgName: org.name,
          score,
          reason,
        });
      }
    }
  }
  suggestions.sort((a, b) => b.score - a.score);
  return suggestions;
}

export async function loadMappableOrgs(partnerId: string) {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.execute(sql`SELECT id, name, slug FROM organizations
        WHERE partner_id = ${partnerId} AND type = 'customer' AND status = 'active' AND deleted_at IS NULL`),
    ),
  );
  return rows as unknown as Array<{ id: string; name: string; slug: string }>;
}

export async function buildCippTenantSuggestions(
  integrationId: string,
  partnerId: string,
): Promise<{ suggestions: CippTenantSuggestion[]; tenants: Array<Record<string, unknown>>; orgs: Array<{ id: string; name: string; slug: string }> }> {
  const mappings = await listCippTenantMappings(integrationId, partnerId);
  const orgs = await loadMappableOrgs(partnerId);
  const suggestions = buildCippTenantSuggestionsFromData(
    mappings as unknown as CippTenantMappingForMatch[],
    orgs,
  );
  return { suggestions, tenants: mappings as unknown as Array<Record<string, unknown>>, orgs };
}

/**
 * A mapping request the caller should hear back as a 400, not a 500:
 * unknown tenant row, foreign org, or an org already claimed by another
 * tenant. Everything else (DB failure) is unexpected.
 */
export class CippMapRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CippMapRefusedError';
  }
}

export async function mapCippTenant(
  integrationId: string,
  partnerId: string,
  cippTenantId: string,
  orgId: string | null,
  ignored = false,
): Promise<{ cippTenantId: string; orgId: string | null; ignored: boolean }> {
  if (orgId) {
    const [org] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
          .from(organizations)
          .where(sql`${organizations.id} = ${orgId}`)
          .limit(1),
      ),
    );
    if (!org || org.partnerId !== partnerId) {
      throw new CippMapRefusedError('Target organization does not belong to this partner');
    }
    if (org.type !== 'customer') {
      throw new CippMapRefusedError('Only customer organizations can be mapped to a CIPP tenant');
    }
    // One org, one CIPP tenant: a second tenant claiming this org is a
    // conflict to settle by hand, not a silent second mapping.
    const claimed = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ cippTenantId: cippTenantMappings.cippTenantId })
          .from(cippTenantMappings)
          .where(sql`${cippTenantMappings.integrationId} = ${integrationId} AND ${cippTenantMappings.partnerId} = ${partnerId} AND ${cippTenantMappings.orgId} = ${orgId} AND ${cippTenantMappings.ignored} = false AND ${cippTenantMappings.cippTenantId} <> ${cippTenantId}`),
      ),
    );
    if (claimed.length > 0) {
      throw new CippMapRefusedError('This organization is already mapped to a different CIPP tenant');
    }
  }

  const [updated] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .update(cippTenantMappings)
        .set({ orgId, ignored, source: 'manual', updatedAt: new Date() })
        .where(sql`${cippTenantMappings.integrationId} = ${integrationId} AND ${cippTenantMappings.partnerId} = ${partnerId} AND ${cippTenantMappings.cippTenantId} = ${cippTenantId}`)
        .returning({
          cippTenantId: cippTenantMappings.cippTenantId,
          orgId: cippTenantMappings.orgId,
          ignored: cippTenantMappings.ignored,
        }),
    ),
  );
  if (!updated) {
    throw new CippMapRefusedError('CIPP tenant mapping not found. Run sync first to discover tenants.');
  }
  return updated;
}

export interface CippBulkMapItem {
  cippTenantId: string;
  orgId: string;
}

export type CippBulkMapResult = {
  cippTenantId: string;
  orgId: string;
  ignored: false;
};

/**
 * Map a reviewed batch of CIPP tenants to orgs. Every item is validated
 * before the first write (duplicate tenants, duplicate orgs, and foreign
 * orgs refuse the whole batch), then each item goes through
 * `mapCippTenant`, whose one-org-one-tenant check still refuses if a
 * state changed after the pre-check. A refusal partway through leaves
 * earlier items written; the pre-checks make that unreachable for the
 * ordinary stale-review case.
 */
export async function mapCippTenantsBulk(input: {
  integrationId: string;
  partnerId: string;
  items: CippBulkMapItem[];
}): Promise<CippBulkMapResult[]> {
  const { integrationId, partnerId, items } = input;
  const tenantIds = items.map((item) => item.cippTenantId);
  const duplicateTenants = [...new Set(tenantIds.filter((id, i) => tenantIds.indexOf(id) !== i))];
  if (duplicateTenants.length > 0) {
    throw new CippMapRefusedError('A CIPP tenant appears more than once in this batch');
  }
  const orgIds = items.map((item) => item.orgId);
  const duplicateOrgs = [...new Set(orgIds.filter((id, i) => orgIds.indexOf(id) !== i))];
  if (duplicateOrgs.length > 0) {
    throw new CippMapRefusedError('An organization appears more than once in this batch');
  }
  const targets = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
        .from(organizations)
        .where(inArray(organizations.id, orgIds)),
    ),
  );
  const targetById = new Map(targets.map((org) => [org.id, org]));
  for (const item of items) {
    const org = targetById.get(item.orgId);
    if (!org || org.partnerId !== partnerId || org.type !== 'customer') {
      throw new CippMapRefusedError('A target organization does not belong to this partner, or is not a customer');
    }
  }
  const results: CippBulkMapResult[] = [];
  for (const item of items) {
    const mapped = await mapCippTenant(input.integrationId, input.partnerId, item.cippTenantId, item.orgId, false);
    results.push({ cippTenantId: mapped.cippTenantId, orgId: mapped.orgId!, ignored: false });
  }
  return results;
}
