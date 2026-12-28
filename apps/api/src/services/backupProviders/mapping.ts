import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction } from '../../db';
import {
  backupProviderCustomers,
  backupProviderDeviceHistory,
  backupProviderDevices,
  organizations,
} from '../../db/schema';
import { enqueueBackupProviderSync } from '../../jobs/backupProviderSync';
import { captureException } from '../sentry';
import { resolveProviderAlertsForCustomer } from './alertsResolve';
import type { ProviderSyncTx } from './persist';

import {
  confirmedSuggestion,
  resolveAutoMapNameSuggestions,
  resolveAutoMappings,
  type OrgMatchTier,
} from '../externalTenantMapping';
import { isUnassignedPoolOrgType } from '../unassignedPool/orgType';
import { managedOrgRefusalForType } from '../unassignedPool/protectedOrg';
import { loadMappableOrgs } from '../mappableOrgs';
import { buildBackupCustomerSuggestions } from './customerSuggestions';
export interface RemapCustomerActor {
  userId: string | null;
  partnerId: string;
}

export interface RemapCustomerResult {
  customerId: string;
  connectionId: string;
  orgId: string | null;
  mappingSource: 'manual' | 'manual_unmapped';
  deletedDevices: number;
  deletedHistory: number;
  resolvedAlerts: number;
  /** Null when the post-commit enqueue failed; the next scheduled sync still picks it up. */
  syncJobId: string | null;
}

export type RemapCustomerErrorCode = 'NOT_FOUND' | 'ORG_NOT_IN_PARTNER';

export class RemapCustomerError extends Error {
  readonly code: RemapCustomerErrorCode;
  constructor(code: RemapCustomerErrorCode, message: string) {
    super(message);
    this.name = 'RemapCustomerError';
    this.code = code;
  }
}

/**
 * Map, re-map or un-map one vendor customer — atomically, so nothing about the
 * OLD organization outlives the change.
 *
 * Order, and why:
 *   1. Resolve the customer's open provider alerts. OUTSIDE the transaction on
 *      purpose: `resolveAlert` publishes `alert.resolved` on the event bus, and
 *      announcing a resolution from inside a transaction that can still roll
 *      back would have webhooks and automations act on something that did not
 *      happen. If the transaction does roll back, W02's two-poll hysteresis
 *      re-raises the condition on the next sync.
 *   2. ONE transaction: delete the ledger rows, then the device rows, then
 *      update `org_id` / `mapping_source`. This is the guarantee that matters —
 *      nothing stays visible to the old org for even a moment.
 *   3. Enqueue a sync AFTER the commit and OUTSIDE any DB context, so the rows
 *      reappear under the new org within seconds. The queue is instrumented
 *      with `assertOutsideHeldDbContext`, which throws in CI if this runs
 *      inside a held transaction.
 *
 * `manual` and `manual_unmapped` are both terminal for auto-mapping: W02's
 * `autoMapCustomers` only ever touches rows whose `mapping_source IS NULL`, so
 * an operator's decision to leave a customer unmapped is never silently undone.
 */
export async function remapCustomer(
  customerId: string,
  orgId: string | null,
  actor: RemapCustomerActor,
): Promise<RemapCustomerResult> {
  // Validate the target org BEFORE anything is written or resolved. The
  // composite FK (org_id, partner_id) -> organizations(id, partner_id) would
  // also refuse a foreign org, but as a 23503 inside the request transaction —
  // which poisons it, so the friendly 422 would become a 500 at COMMIT.
  if (orgId !== null) {
    const [org] = await db
      .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (!org || org.partnerId !== actor.partnerId) {
      throw new RemapCustomerError(
        'ORG_NOT_IN_PARTNER',
        'The target organization does not belong to this partner',
      );
    }
    if (managedOrgRefusalForType(org.type)) {
      throw new RemapCustomerError(
        'ORG_NOT_IN_PARTNER',
        isUnassignedPoolOrgType(org.type)
          ? 'The unassigned-device holding area cannot be a mapping target'
          : 'The Quick Support organization cannot be a mapping target',
      );
    }
  }

  const resolvedAlerts = await resolveProviderAlertsForCustomer(
    customerId,
    'Resolved by a backup provider customer remap',
  );

  const mappingSource: 'manual' | 'manual_unmapped' = orgId === null ? 'manual_unmapped' : 'manual';

  const outcome = await db.transaction(async (tx) => {
    const [customer] = await tx
      .select({
        id: backupProviderCustomers.id,
        connectionId: backupProviderCustomers.connectionId,
        partnerId: backupProviderCustomers.partnerId,
      })
      .from(backupProviderCustomers)
      .where(eq(backupProviderCustomers.id, customerId))
      .for('update')
      .limit(1);

    // RLS already hides another partner's row, so this is normally
    // belt-and-braces — but a system-context caller (a future admin tool) sees
    // every row, and this check is what stops one partner's mapping being
    // rewritten through such a path.
    if (!customer || customer.partnerId !== actor.partnerId) {
      throw new RemapCustomerError('NOT_FOUND', 'Backup provider customer not found');
    }

    const deviceRows = await tx
      .select({ id: backupProviderDevices.id })
      .from(backupProviderDevices)
      .where(eq(backupProviderDevices.customerId, customerId));
    const deviceIds = deviceRows.map((row) => row.id);

    // Ledger before devices. The FK is ON DELETE CASCADE, so Postgres would do
    // it either way — but doing it explicitly keeps the deleted-row counts
    // honest for the audit entry, and keeps the statement order legible when
    // the cascade contract is next reviewed.
    let deletedHistory = 0;
    if (deviceIds.length > 0) {
      const historyResult = await tx
        .delete(backupProviderDeviceHistory)
        .where(inArray(backupProviderDeviceHistory.providerDeviceId, deviceIds))
        .returning({ id: backupProviderDeviceHistory.id });
      deletedHistory = historyResult.length;
    }

    const deletedDeviceRows = deviceIds.length === 0 ? [] : await tx
      .delete(backupProviderDevices)
      .where(eq(backupProviderDevices.customerId, customerId))
      .returning({ id: backupProviderDevices.id });

    const [updated] = await tx
      .update(backupProviderCustomers)
      .set({ orgId, mappingSource, deviceCount: 0, updatedAt: new Date() })
      .where(eq(backupProviderCustomers.id, customerId))
      .returning({
        id: backupProviderCustomers.id,
        orgId: backupProviderCustomers.orgId,
      });
    if (!updated) {
      throw new RemapCustomerError('NOT_FOUND', 'Backup provider customer not found');
    }

    return {
      connectionId: customer.connectionId,
      deletedDevices: deletedDeviceRows.length,
      deletedHistory,
    };
  });

  // After COMMIT, outside every DB context (#1105 / the instrumented queue's
  // tripwire). A failure here is NOT a failure of the remap: the mapping has
  // changed and the rows are gone, and the scheduled sync will refill them.
  let syncJobId: string | null = null;
  try {
    syncJobId = await runOutsideDbContext(() => enqueueBackupProviderSync(outcome.connectionId));
  } catch (error) {
    console.error(
      `[backupProvider] remap of customer ${customerId} committed, but the follow-up sync could not be queued:`,
      error instanceof Error ? error.message : error,
    );
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      service: 'backupProviders',
      operation: 'remapCustomer.enqueueSync',
      customerId,
      connectionId: outcome.connectionId,
    });
  }

  return {
    customerId,
    connectionId: outcome.connectionId,
    orgId,
    mappingSource,
    deletedDevices: outcome.deletedDevices,
    deletedHistory: outcome.deletedHistory,
    resolvedAlerts,
    syncJobId,
  };
}

const ACCEPT_ERROR_STATUS = {
  NOT_FOUND: 404,
  ALREADY_MAPPED: 409,
  NOT_SUGGESTED: 409,
  DUPLICATE_CUSTOMER: 400,
} as const;

export type AcceptSuggestionErrorCode = keyof typeof ACCEPT_ERROR_STATUS;

/** Refusal of a whole accept batch. Nothing was written when one is thrown. */
export class AcceptSuggestionError extends Error {
  readonly status: (typeof ACCEPT_ERROR_STATUS)[AcceptSuggestionErrorCode];

  constructor(
    readonly code: AcceptSuggestionErrorCode,
    message: string,
    /** The items that caused the refusal. */
    readonly customerIds: string[],
  ) {
    super(message);
    this.name = 'AcceptSuggestionError';
    this.status = ACCEPT_ERROR_STATUS[code];
  }
}

export interface AcceptSuggestionItem {
  customerId: string;
  orgId: string;
}

export interface AcceptedSuggestion {
  customerId: string;
  orgId: string;
  matchTier: OrgMatchTier;
  matchKey: string;
}

/**
 * Map a batch of customers onto the orgs Breeze suggested for them, in one
 * transaction, or nothing (#12933). Used for both accept-one and accept-all.
 *
 * The client's org ids are never trusted: under a row lock, the suggestions are
 * recomputed from the connection's current customers and the partner's current
 * mappable orgs (`loadMappableOrgs`, so another partner's org, the holding org
 * and archived orgs can never qualify), and every item must still be a plain
 * one-to-one `match` on exactly that org. Ambiguous and contested rows, and a
 * customer someone chose to keep unmapped, never are.
 *
 * - A customer that is already mapped refuses the batch with ALREADY_MAPPED,
 *   so accepting can never move a mapped customer (that is `remapCustomer`'s
 *   job, with its device and alert cleanup). Replaying a batch that already
 *   succeeded is refused the same way, never applied twice.
 * - Unmapped customers have no stored devices or ledger rows (persist.ts only
 *   writes devices for mapped customers), so there is nothing to delete here.
 * - The mapping is written as `manual`: a person confirmed it, so auto-mapping
 *   never revisits it. The route records the match tier and key in the audit.
 *
 * The caller authorizes each target org (`canAccessOrg`) and catches
 * `AcceptSuggestionError` outside this call.
 */
export async function acceptCustomerSuggestions(input: {
  connectionId: string;
  partnerId: string;
  items: AcceptSuggestionItem[];
}): Promise<{ accepted: AcceptedSuggestion[]; syncJobId: string | null }> {
  const { connectionId, partnerId, items } = input;
  const customerIds = items.map((item) => item.customerId);
  const duplicates = [...new Set(customerIds.filter((id, i) => customerIds.indexOf(id) !== i))];
  if (duplicates.length > 0) {
    throw new AcceptSuggestionError('DUPLICATE_CUSTOMER', 'A customer appears more than once in this batch', duplicates);
  }

  const accepted = await withDbTransaction(async () => {
    // Locked in id order, so a concurrent remap or a second submit of the same
    // batch waits, then sees the new state.
    const locked = await db
      .select({ id: backupProviderCustomers.id, orgId: backupProviderCustomers.orgId })
      .from(backupProviderCustomers)
      .where(and(
        eq(backupProviderCustomers.connectionId, connectionId),
        eq(backupProviderCustomers.partnerId, partnerId),
        inArray(backupProviderCustomers.id, customerIds),
      ))
      .orderBy(backupProviderCustomers.id)
      .for('update');
    const lockedById = new Map(locked.map((row) => [row.id, row]));

    const missing = customerIds.filter((id) => !lockedById.has(id));
    if (missing.length > 0) {
      throw new AcceptSuggestionError('NOT_FOUND', 'Backup provider customer not found', missing);
    }

    const mapped = customerIds.filter((id) => lockedById.get(id)!.orgId !== null);
    if (mapped.length > 0) {
      throw new AcceptSuggestionError('ALREADY_MAPPED', 'Some customers are already mapped to an organization', mapped);
    }

    const rows = await db
      .select({
        id: backupProviderCustomers.id,
        vendorCustomerName: backupProviderCustomers.vendorCustomerName,
        vendorExternalCode: backupProviderCustomers.vendorExternalCode,
        orgId: backupProviderCustomers.orgId,
        mappingSource: backupProviderCustomers.mappingSource,
      })
      .from(backupProviderCustomers)
      .where(and(
        eq(backupProviderCustomers.connectionId, connectionId),
        eq(backupProviderCustomers.partnerId, partnerId),
      ));
    const suggestions = buildBackupCustomerSuggestions(rows, await loadMappableOrgs(db, partnerId));

    const results: AcceptedSuggestion[] = [];
    const notSuggested: string[] = [];
    for (const item of items) {
      const match = confirmedSuggestion(suggestions, item.customerId, item.orgId);
      if (!match) notSuggested.push(item.customerId);
      else results.push({ customerId: item.customerId, orgId: item.orgId, matchTier: match.tier, matchKey: match.matchKey });
    }
    if (notSuggested.length > 0) {
      throw new AcceptSuggestionError(
        'NOT_SUGGESTED',
        'Some suggestions changed since this list was loaded',
        notSuggested,
      );
    }

    // `org_id IS NULL` repeats the lock-time check, so the write can never
    // overwrite a mapping even if the lock above were ever removed.
    const values = sql.join(
      results.map((r) => sql`(${r.customerId}::uuid, ${r.orgId}::uuid)`),
      sql`, `,
    );
    const updated = await db.execute(sql`
      UPDATE backup_provider_customers AS c
      SET org_id = v.org_id, mapping_source = 'manual', updated_at = now()
      FROM (VALUES ${values}) AS v(customer_id, org_id)
      WHERE c.id = v.customer_id
        AND c.connection_id = ${connectionId}::uuid
        AND c.partner_id = ${partnerId}::uuid
        AND c.org_id IS NULL
      RETURNING c.id
    `);
    const updatedCount = (updated as unknown as unknown[]).length;
    if (updatedCount !== results.length) {
      // Unreachable while the rows are locked; throwing rolls back the batch.
      throw new Error(`acceptCustomerSuggestions: wrote ${updatedCount} of ${results.length} mappings`);
    }
    return results;
  });

  // Outside every DB context, as in `remapCustomer`. When called from a route
  // this runs after the savepoint but BEFORE the request transaction commits,
  // so a fast worker may still see the customers unmapped and store nothing;
  // the scheduled sync then fills the devices. A failed enqueue is likewise
  // not a failed accept.
  let syncJobId: string | null = null;
  try {
    syncJobId = await runOutsideDbContext(() => enqueueBackupProviderSync(connectionId));
  } catch (error) {
    console.error(
      `[backupProvider] accepted ${accepted.length} suggestion(s) on connection ${connectionId}, but the follow-up sync could not be queued:`,
      error instanceof Error ? error.message : error,
    );
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      service: 'backupProviders',
      operation: 'acceptCustomerSuggestions.enqueueSync',
      connectionId,
    });
  }

  return { accepted, syncJobId };
}

export interface AutoMapCustomerRow {
  id: string;
  vendorCustomerName: string;
  vendorExternalCode: string | null;
}

export interface AutoMapOrgRow {
  id: string;
  name: string;
}

export type AutoMapDecision = {
  customerId: string;
  orgId: string;
  mappingSource: 'auto_external_code' | 'auto_name';
};

export type AutoMapNameSuggestion = {
  customerId: string;
  orgId: string;
};

/**
 * PURE auto-mapping rules (spec, `backup_provider_customers` section).
 *
 * Both inputs are already scoped to ONE connection and ONE partner by the
 * caller; this function never widens that.
 *
 * Only an external code commits automatically -- it is an identifier the MSP
 * typed on purpose. A normalized-name match is NEVER written here: renaming
 * an org to match an unmapped vendor customer's name used to silently
 * capture that customer's backup inventory
 * on the next sync, with no confirmation step distinct from an ordinary org
 * rename. See `resolveCustomerAutoMapNameSuggestions` -- a name match is
 * surfaced there as a suggestion a human with full partner access must
 * confirm through the existing manual remap path.
 *
 * An org is claimed by at most one customer per pass — two vendor customers
 * pointing at one Breeze org is a data problem a human must settle, and
 * silently mapping both would double-count that org's coverage.
 */
export function resolveCustomerAutoMappings(
  customers: AutoMapCustomerRow[],
  orgs: AutoMapOrgRow[],
): AutoMapDecision[] {
  return resolveAutoMappings(
    customers.map((c) => ({ id: c.id, vendorName: c.vendorCustomerName, vendorExternalCode: c.vendorExternalCode })),
    orgs,
  ).map((d) => ({ customerId: d.tenantId, orgId: d.orgId, mappingSource: d.mappingSource }));
}

/**
 * Name-based candidates — SUGGESTIONS ONLY. Never written by
 * `autoMapCustomers`; a human with full
 * partner access confirms one through the existing manual remap path
 * (`remapCustomer`), which already carries that access check.
 *
 * `alreadyClaimedOrgIds` lets a caller exclude orgs a same-pass
 * external-code commit already took, so a suggestion is never surfaced for
 * an org that just got mapped for a different reason.
 */
export function resolveCustomerAutoMapNameSuggestions(
  customers: AutoMapCustomerRow[],
  orgs: AutoMapOrgRow[],
  alreadyClaimedOrgIds: ReadonlySet<string> = new Set(),
): AutoMapNameSuggestion[] {
  return resolveAutoMapNameSuggestions(
    customers.map((c) => ({ id: c.id, vendorName: c.vendorCustomerName, vendorExternalCode: c.vendorExternalCode })),
    orgs,
    alreadyClaimedOrgIds,
  ).map((s) => ({ customerId: s.tenantId, orgId: s.orgId }));
}

/**
 * Map every still-unmapped customer of this connection, in ONE statement.
 *
 * `mapping_source IS NULL` is the whole eligibility rule: `manual` and
 * `manual_unmapped` are a technician's decision that auto-mapping never
 * overrides, and an existing `auto_*` row is left alone so a rename on the
 * vendor side cannot silently re-home devices mid-sync (the remap route is the
 * only path that moves rows between orgs, and it does so atomically).
 *
 * @returns the number of customers newly mapped.
 */
export async function autoMapCustomers(
  tx: ProviderSyncTx,
  connectionId: string,
  partnerId: string,
): Promise<number> {
  const customers = await tx
    .select({
      id: backupProviderCustomers.id,
      vendorCustomerName: backupProviderCustomers.vendorCustomerName,
      vendorExternalCode: backupProviderCustomers.vendorExternalCode,
    })
    .from(backupProviderCustomers)
    .where(and(
      eq(backupProviderCustomers.connectionId, connectionId),
      isNull(backupProviderCustomers.mappingSource),
    ));

  if (customers.length === 0) return 0;

  const orgs = await loadMappableOrgs(tx, partnerId);

  const decisions = resolveCustomerAutoMappings(customers, orgs);

  // Visibility only: a name match is
  // never auto-written, but an operator watching sync logs should still see
  // that one is waiting on a manual remap. Nothing here is persisted.
  const claimedOrgIds = new Set(decisions.map((d) => d.orgId));
  const nameSuggestions = resolveCustomerAutoMapNameSuggestions(customers, orgs, claimedOrgIds);
  if (nameSuggestions.length > 0) {
    console.log(
      `[BackupProviders] connection ${connectionId}: ${nameSuggestions.length} customer(s) matched an org by ` +
      'name only -- left unmapped pending manual confirmation',
    );
  }

  if (decisions.length === 0) return 0;

  // One UPDATE ... FROM (VALUES ...) rather than N statements. The
  // `mapping_source IS NULL` predicate is repeated here on purpose: it is the
  // concurrency control, so a manual remap that landed between the SELECT and
  // this write wins instead of being clobbered.
  const values = sql.join(
    decisions.map((d) => sql`(${d.customerId}::uuid, ${d.orgId}::uuid, ${d.mappingSource})`),
    sql`, `,
  );
  const updated = await tx.execute(sql`
    UPDATE backup_provider_customers AS c
    SET org_id = v.org_id, mapping_source = v.mapping_source, updated_at = ${new Date().toISOString()}::timestamptz
    FROM (VALUES ${values}) AS v(customer_id, org_id, mapping_source)
    WHERE c.id = v.customer_id
      AND c.connection_id = ${connectionId}::uuid
      AND c.mapping_source IS NULL
    RETURNING c.id
  `);
  return (updated as unknown as unknown[]).length;
}
