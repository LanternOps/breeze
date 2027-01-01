/**
 * The CIPP checker (CIPP integration, 2026-12-30): proves a domain through the
 * CIPP backend instead of Microsoft Graph. The org's CIPP tenant mapping is the
 * proof of tenant (the same role the Entra tenant proof plays for `entra_tenant`);
 * the domain must be among the tenant's domains in CIPP.
 *
 * Never throws by contract: transport errors map to `unavailable`
 * (`cipp_unavailable`), a missing mapping to `tenant_not_proven` (structural),
 * and a domain CIPP does not list for the tenant to `not_in_directory`.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../../db';
import { cippIntegrations, cippTenantMappings } from '../../../db/schema';
import { fetchCippList, getCippToken } from '../../cippClient';
import type { DomainCheckResult, DomainCheckTarget, DomainVerificationChecker } from '../types';

type CippTenantRow = Record<string, unknown>;

function tenantIdOf(t: CippTenantRow): string {
  return String(t.tenantId ?? t.customerId ?? t.RowKey ?? '');
}

function domainsOf(t: CippTenantRow): string[] {
  const raw = t.domains;
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is string => typeof d === 'string').map((d) => d.trim().toLowerCase());
}

async function resolveCippBinding(orgId: string): Promise<{ integrationId: string; tenantId: string } | null> {
  const [row] = await db
    .select({ integrationId: cippTenantMappings.integrationId, cippTenantId: cippTenantMappings.cippTenantId })
    .from(cippTenantMappings)
    .innerJoin(cippIntegrations, eq(cippTenantMappings.integrationId, cippIntegrations.id))
    .where(and(
      eq(cippTenantMappings.orgId, orgId),
      isNull(cippTenantMappings.ignored),
      eq(cippIntegrations.isActive, true),
    ))
    .limit(1);
  if (!row?.cippTenantId) return null;
  return { integrationId: row.integrationId, tenantId: row.cippTenantId };
}

export const cippTenantChecker: DomainVerificationChecker = {
  method: 'cipp',
  async check(target: DomainCheckTarget): Promise<DomainCheckResult> {
    const binding = await resolveCippBinding(target.orgId);
    if (!binding) return { status: 'fail', reason: 'tenant_not_proven' };

    const [integration] = await db
      .select({
        baseUrl: cippIntegrations.baseUrl,
        clientId: cippIntegrations.clientId,
        clientSecretEncrypted: cippIntegrations.clientSecretEncrypted,
        tenantId: cippIntegrations.tenantId,
        apiScope: cippIntegrations.apiScope,
      })
      .from(cippIntegrations)
      .where(eq(cippIntegrations.id, binding.integrationId))
      .limit(1);
    if (!integration?.baseUrl || !integration.clientId || !integration.clientSecretEncrypted) {
      return { status: 'unavailable', reason: 'cipp_unavailable' };
    }

    try {
      const token = await getCippToken({
        base_url: integration.baseUrl,
        client_id: integration.clientId,
        client_secret_encrypted: integration.clientSecretEncrypted,
        tenant_id: integration.tenantId,
        api_scope: integration.apiScope,
        import_filter: null,
      });
      const tenants = await fetchCippList(
        { base_url: integration.baseUrl },
        `/api/ListTenants?${new URLSearchParams({ tenantFilter: binding.tenantId })}`,
        token,
      );
      const tenant = tenants.find((t) => tenantIdOf(t) === binding.tenantId);
      if (!tenant) return { status: 'fail', reason: 'tenant_not_proven' };
      if (!domainsOf(tenant).includes(target.domain)) return { status: 'fail', reason: 'not_in_directory' };
      return {
        status: 'pass',
        evidence: { via: 'cipp', tenantId: binding.tenantId, integrationId: binding.integrationId },
      };
    } catch {
      return { status: 'unavailable', reason: 'cipp_unavailable' };
    }
  },
};