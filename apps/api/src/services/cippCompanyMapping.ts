import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { cippTenantMappings } from '../db/schema';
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

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function domainRoot(domain: string | null): string {
  if (!domain) return '';
  const d = domain.toLowerCase().trim();
  const parts = d.split('.');
  return parts.length > 1 ? (parts[parts.length - 2] ?? d) : d;
}

export async function loadMappableOrgs(partnerId: string) {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.execute(sql`SELECT id, name, slug FROM organizations
        WHERE partner_id = ${partnerId}
          AND deleted_at IS NULL AND archived_at IS NULL
          AND status NOT IN ('archived', 'purging', 'merging')
          AND type NOT IN ('quick_support', 'unassigned_pool')
        ORDER BY LOWER(name)`),
    ),
  );
  return rows as unknown as Array<{ id: string; name: string; slug: string }>;
}

export async function buildCippTenantSuggestions(
  integrationId: string,
  partnerId: string,
): Promise<{ suggestions: CippTenantSuggestion[]; tenants: Array<Record<string, unknown>>; orgs: Array<{ id: string; name: string; slug: string }> }> {
  const mappings = await listCippTenantMappings(integrationId, partnerId);
  const mappedOrgIds = new Set(mappings.filter((m) => m.orgId).map((m) => m.orgId as string));
  const orgs = await loadMappableOrgs(partnerId);
  const suggestions: CippTenantSuggestion[] = [];
  for (const mapping of mappings) {
    if (mapping.orgId || mapping.ignored) continue;
    const domain = mapping.cippTenantDomain ?? null;
    const name = mapping.cippTenantName ?? null;
    const root = domainRoot(domain);
    for (const org of orgs) {
      if (mappedOrgIds.has(org.id)) continue;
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
  return { suggestions, tenants: mappings as unknown as Array<Record<string, unknown>>, orgs };
}

export async function mapCippTenant(
  integrationId: string,
  partnerId: string,
  cippTenantId: string,
  orgId: string | null,
  ignored = false,
): Promise<void> {
  await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .update(cippTenantMappings)
        .set({ orgId, ignored, source: 'manual', updatedAt: new Date() })
        .where(sql`${cippTenantMappings.integrationId} = ${integrationId} AND ${cippTenantMappings.partnerId} = ${partnerId} AND ${cippTenantMappings.cippTenantId} = ${cippTenantId}`),
    ),
  );
}
