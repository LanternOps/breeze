import { and, eq, isNull, sql } from 'drizzle-orm';
import { edrActions, edrConnections, edrDetections, edrEndpoints, edrTenants, organizations } from '../../db/schema';
import {
  resolveAutoMapNameSuggestions,
  resolveAutoMappings,
  type AutoMapNameSuggestion,
} from '../externalTenantMapping';
import { isUnassignedPoolOrgType } from '../unassignedPool/orgType';
import { managedOrgRefusalForType } from '../unassignedPool/protectedOrg';
import { loadMappableOrgs } from '../mappableOrgs';
import { EdrTenantClaimedError, lockAndFindOtherMapping, vendorTenantsMappedElsewhere } from './mappingGuard';
import type { EdrSyncTx, PersistConnection } from './persist';

export type { AutoMapNameSuggestion };

/*
 * Vendor tenant -> Breeze org mapping for the EDR framework. Mirrors
 * backupProviders/mapping.ts, except that history is TOMBSTONED, not deleted,
 * on a remap (spec D13 option C, plan index correction 1): detections and
 * actions keep their rows under the OLD org with `detached_at` set and
 * `tenant_id` NULL; the partial live-identity index then lets the next sync
 * create a fresh row under the NEW org. Endpoints are inventory, not history,
 * so they are deleted and re-created by the next inventory pass.
 *
 * Callers: `remapEdrTenant` is reached only from PUT /edr/tenants/:id/mapping
 * (behind requireEdrPartnerAdmin); `autoMapEdrTenants` only from the sync worker.
 */

async function loadUnmappedTenants(tx: EdrSyncTx, connectionId: string) {
  return tx
    .select({
      id: edrTenants.id,
      vendorTenantId: edrTenants.vendorTenantId,
      vendorName: edrTenants.vendorTenantName,
      vendorExternalCode: edrTenants.vendorExternalCode,
    })
    .from(edrTenants)
    .where(and(eq(edrTenants.connectionId, connectionId), isNull(edrTenants.mappingSource)));
}

/**
 * Map every still-unmapped tenant (`mapping_source IS NULL`) whose external code
 * is the id of one of the partner's orgs. `manual` / `manual_unmapped` are a
 * technician's decision and are never touched. Name matches are RETURNED as
 * suggestions, never written. A vendor tenant that another connection already
 * maps is left undecided and counted in `skippedClaimed` (mappingGuard.ts), so a
 * later run maps it once the other connection lets go.
 */
export async function autoMapEdrTenants(
  tx: EdrSyncTx,
  conn: PersistConnection,
): Promise<{ mapped: number; suggestions: AutoMapNameSuggestion[]; skippedClaimed: number }> {
  const tenants = await loadUnmappedTenants(tx, conn.id);
  if (tenants.length === 0) return { mapped: 0, suggestions: [], skippedClaimed: 0 };

  const orgs = await loadMappableOrgs(tx, conn.partnerId);
  let decisions = resolveAutoMappings(tenants, orgs);
  let skippedClaimed = 0;
  if (decisions.length > 0) {
    // An org goes to at most one tenant per pass, so a tenant another connection
    // already maps is set aside first: left in, it could win its org every run,
    // be dropped every run, and keep this connection's other tenant from it.
    const elsewhere = await vendorTenantsMappedElsewhere(tx, conn);
    if (elsewhere.size > 0) {
      decisions = resolveAutoMappings(tenants.filter((t) => !elsewhere.has(t.vendorTenantId)), orgs);
      skippedClaimed = resolveAutoMappings(tenants.filter((t) => elsewhere.has(t.vendorTenantId)), orgs).length;
    }
  }
  const suggestions = resolveAutoMapNameSuggestions(
    tenants,
    orgs,
    new Set(decisions.map((d) => d.orgId)),
  );

  // Locks are taken in one fixed order (code units of the vendor tenant id; partner
  // and vendor are the same for the whole run), so two connections auto-mapping the
  // same vendor tenants can never wait on each other.
  const vendorTenantIdOf = new Map(tenants.map((t) => [t.id, t.vendorTenantId]));
  const ordered = decisions
    .map((decision) => ({ decision, vendorTenantId: vendorTenantIdOf.get(decision.tenantId)! }))
    .sort((a, b) => (a.vendorTenantId < b.vendorTenantId ? -1 : a.vendorTenantId > b.vendorTenantId ? 1 : 0));
  const free: typeof decisions = [];
  for (const { decision, vendorTenantId } of ordered) {
    const other = await lockAndFindOtherMapping(tx, {
      partnerId: conn.partnerId,
      provider: conn.provider,
      vendorTenantId,
      exceptTenantId: decision.tenantId,
    });
    // Mapped by another connection since the read above.
    if (other) skippedClaimed += 1;
    else free.push(decision);
  }

  let mapped = 0;
  if (free.length > 0) {
    // `mapping_source IS NULL` is repeated here on purpose: it is the concurrency
    // control, so a manual remap that landed after the SELECT wins.
    const values = sql.join(
      free.map((d) => sql`(${d.tenantId}::uuid, ${d.orgId}::uuid, ${d.mappingSource})`),
      sql`, `,
    );
    const updated = await tx.execute(sql`
      UPDATE edr_tenants AS t
      SET org_id = v.org_id, mapping_source = v.mapping_source, updated_at = now()
      FROM (VALUES ${values}) AS v(tenant_id, org_id, mapping_source)
      WHERE t.id = v.tenant_id
        AND t.connection_id = ${conn.id}::uuid
        AND t.mapping_source IS NULL
      RETURNING t.id
    `);
    mapped = (updated as unknown as unknown[]).length;
  }
  return { mapped, suggestions, skippedClaimed };
}

/**
 * Name-based suggestions for the operator UI (never persisted). A tenant that
 * another connection maps gets none: accepting it would only be refused.
 */
export async function listNameSuggestions(
  tx: EdrSyncTx,
  connectionId: string,
): Promise<AutoMapNameSuggestion[]> {
  const [conn] = await tx
    .select({ id: edrConnections.id, partnerId: edrConnections.partnerId, provider: edrConnections.provider })
    .from(edrConnections)
    .where(eq(edrConnections.id, connectionId))
    .limit(1);
  if (!conn) return [];

  const unmapped = await loadUnmappedTenants(tx, conn.id);
  if (unmapped.length === 0) return [];
  const orgs = await loadMappableOrgs(tx, conn.partnerId);
  const elsewhere = await vendorTenantsMappedElsewhere(tx, conn);
  const tenants = unmapped.filter((t) => !elsewhere.has(t.vendorTenantId));
  const claimed = new Set(resolveAutoMappings(tenants, orgs).map((d) => d.orgId));
  return resolveAutoMapNameSuggestions(tenants, orgs, claimed);
}

export type RemapEdrTenantErrorCode = 'NOT_FOUND' | 'ORG_NOT_IN_PARTNER' | 'HOLDING_ORG';

export class RemapEdrTenantError extends Error {
  readonly code: RemapEdrTenantErrorCode;
  constructor(code: RemapEdrTenantErrorCode, message: string) {
    super(message);
    this.name = 'RemapEdrTenantError';
    this.code = code;
  }
}

export interface RemapEdrTenantResult {
  tenantId: string;
  previousOrgId: string | null;
  orgId: string | null;
  endpointsDeleted: number;
  detectionsDetached: number;
  actionsDetached: number;
}

/**
 * Map, re-map or un-map one vendor tenant inside the caller's transaction. The
 * caller holds `pg_advisory_xact_lock(hashtext('edr-provider-sync'),
 * hashtext(connectionId))` so this serializes with sync Phase 3.
 *
 * ORDER MATTERS: children are detached BEFORE the tenant's `org_id` changes.
 * `edr_detections` / `edr_actions` carry a composite `(tenant_id, org_id) ->
 * edr_tenants(id, org_id)` FK; Postgres has no column-list form for ON UPDATE,
 * so a live child still pointing at `(tenant, old_org)` makes the tenant UPDATE
 * fail with 23503.
 *
 * Throws `EdrTenantClaimedError` when another connection already maps this vendor
 * tenant, whatever org either side targets. Un-mapping is never refused.
 */
export async function remapEdrTenant(
  tx: EdrSyncTx,
  actor: { partnerId: string; userId: string | null },
  tenantId: string,
  orgId: string | null,
): Promise<RemapEdrTenantResult> {
  const [tenant] = await tx
    .select({
      id: edrTenants.id,
      partnerId: edrTenants.partnerId,
      orgId: edrTenants.orgId,
      vendorTenantId: edrTenants.vendorTenantId,
      provider: edrConnections.provider,
    })
    .from(edrTenants)
    .innerJoin(edrConnections, eq(edrConnections.id, edrTenants.connectionId))
    .where(eq(edrTenants.id, tenantId))
    .for('update', { of: edrTenants })
    .limit(1);

  // RLS already hides another partner's row; this stays as belt-and-braces for a
  // system-context caller.
  if (!tenant || tenant.partnerId !== actor.partnerId) {
    throw new RemapEdrTenantError('NOT_FOUND', 'EDR tenant not found');
  }

  if (orgId !== null) {
    // Validated before anything is written: the composite (org_id, partner_id)
    // FK would also refuse a foreign org, but as a 23503 that poisons the
    // request transaction.
    const [org] = await tx
      .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (!org || org.partnerId !== actor.partnerId) {
      throw new RemapEdrTenantError('ORG_NOT_IN_PARTNER', 'The target organization does not belong to this partner');
    }
    // HOLDING_ORG covers both Breeze-managed org types (the route answers 409).
    if (managedOrgRefusalForType(org.type)) {
      throw new RemapEdrTenantError(
        'HOLDING_ORG',
        isUnassignedPoolOrgType(org.type)
          ? 'The unassigned-device holding area cannot be a mapping target'
          : 'The Quick Support organization cannot be a mapping target',
      );
    }

    const other = await lockAndFindOtherMapping(tx, {
      partnerId: tenant.partnerId,
      provider: tenant.provider,
      vendorTenantId: tenant.vendorTenantId,
      exceptTenantId: tenant.id,
    });
    if (other) throw new EdrTenantClaimedError(other);
  }

  const previousOrgId = tenant.orgId;
  const mappingSource = orgId === null ? 'manual_unmapped' : 'manual';
  const now = new Date();

  if (previousOrgId === orgId) {
    // Same org: only confirm the decision (a suggestion becomes `manual`).
    await tx
      .update(edrTenants)
      .set({ mappingSource, updatedAt: now })
      .where(eq(edrTenants.id, tenantId));
    return { tenantId, previousOrgId, orgId, endpointsDeleted: 0, detectionsDetached: 0, actionsDetached: 0 };
  }

  // D13 option C: tombstone history under the OLD org (never moved, never deleted).
  const detached = await tx
    .update(edrDetections)
    .set({ detachedAt: now, tenantId: null, endpointId: null, updatedAt: now })
    .where(and(eq(edrDetections.tenantId, tenantId), isNull(edrDetections.detachedAt)))
    .returning({ id: edrDetections.id });

  const detachedActions = await tx
    .update(edrActions)
    .set({ detachedAt: now, tenantId: null, endpointId: null, updatedAt: now })
    .where(and(eq(edrActions.tenantId, tenantId), isNull(edrActions.detachedAt)))
    .returning({ id: edrActions.id });

  // Inventory is not history: the next inventory pass re-creates it under the new org.
  const deletedEndpoints = await tx
    .delete(edrEndpoints)
    .where(eq(edrEndpoints.tenantId, tenantId))
    .returning({ id: edrEndpoints.id });

  await tx
    .update(edrTenants)
    .set({
      orgId,
      mappingSource,
      detectionCursor: null,
      openDetectionCount: 0,
      endpointCount: 0,
      updatedAt: now,
    })
    .where(eq(edrTenants.id, tenantId));

  return {
    tenantId,
    previousOrgId,
    orgId,
    endpointsDeleted: deletedEndpoints.length,
    detectionsDetached: detached.length,
    actionsDetached: detachedActions.length,
  };
}
