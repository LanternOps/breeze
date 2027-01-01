// Owns ticketing configuration: custom statuses, priority SLA settings, and org-level overrides — per 2026-06-12 spec.

import { eq, and, asc, desc, inArray, count, ne, sql } from 'drizzle-orm';
import { ticketStatuses, ticketPrioritySettings, orgTicketSettings, partners, ticketEmailInbound, organizations, customerEmailDomains } from '../db/schema';
import { ticketStatusEnum } from '../db/schema/portal';
import { getConfig } from '../config/validate';
import { isHosted } from '../config/env';
import { db, runOutsideDbContext, withDbTransactionIfHeld, withSystemDbAccessContext } from '../db';
import { createTicket, type TicketActor } from './ticketService';
import { isPgUniqueViolation } from '../utils/pgErrors';
import { managedOrgRefusalForType } from './unassignedPool/protectedOrg';
import {
  buildCustomerDomainViews,
  customerDomainRowColumns,
  type CustomerDomainRow,
  type CustomerDomainView,
} from './portalDomainVerification';
import { readOrgStampingDefaults, OrgCurrencyServiceError, type DbExecutor as OrgLockExecutor } from './orgCurrencyCore';

/**
 * Boundary mapping for the org SHARE barrier (#3778, review finding 1).
 * `orgCurrencyCore` is domain-neutral by design and throws its own
 * `OrgCurrencyServiceError`; this service's route boundary rethrows anything it
 * does not recognise, so an unmapped ORG_NOT_FOUND would surface as a 500
 * instead of the 404 this path returned before the barrier existed. Only
 * ORG_NOT_FOUND is translated — a serialization failure, a deadlock or a
 * genuine helper bug must keep its own identity.
 */
async function lockOrgStampingDefaults(tx: OrgLockExecutor, orgId: string): Promise<{ currencyCode: string }> {
  try {
    return await readOrgStampingDefaults(tx, orgId);
  } catch (err) {
    if (err instanceof OrgCurrencyServiceError && err.code === 'ORG_NOT_FOUND') {
      throw new TicketConfigServiceError('Organization not found', 404, 'ORG_NOT_FOUND');
    }
    throw err;
  }
}

import { countConnectedMailboxes } from './ticketMailbox/connectionService';
import type {
  CreateTicketStatusInput, UpdateTicketStatusInput, PrioritySettingsInput,
  OrgTicketSettingsInput, TicketPriorityValue,
  CreateCustomerEmailDomainInput, UpdateCustomerEmailDomainInput
} from '@breeze/shared';
import type { TicketSlaPriority } from './ticketSla';
import { readAiReplyDisclosureSettings, readTicketingInboundSettings } from '@breeze/shared';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CoreTicketStatus = (typeof ticketStatusEnum.enumValues)[number];

export const DEFAULT_STATUSES: Array<{
  coreStatus: CoreTicketStatus;
  name: string;
  sortOrder: number;
}> = [
  { coreStatus: 'new', name: 'New', sortOrder: 0 },
  { coreStatus: 'open', name: 'Open', sortOrder: 1 },
  { coreStatus: 'pending', name: 'Pending', sortOrder: 2 },
  { coreStatus: 'on_hold', name: 'On hold', sortOrder: 3 },
  { coreStatus: 'resolved', name: 'Resolved', sortOrder: 4 },
  { coreStatus: 'closed', name: 'Closed', sortOrder: 5 },
];

/**
 * Insert the six system ticket statuses for a newly created partner.
 * Called inside `createPartner`'s transaction — `tx` is the Drizzle
 * transaction object.
 */
export async function seedSystemTicketStatuses(
  tx: Tx,
  partnerId: string,
): Promise<void> {
  await tx
    .insert(ticketStatuses)
    .values(
      DEFAULT_STATUSES.map((s) => ({
        partnerId,
        name: s.name,
        coreStatus: s.coreStatus,
        sortOrder: s.sortOrder,
        isSystem: true,
      })),
    );
}

/**
 * Parse a single SLA minutes value defensively. Returns null for anything that
 * isn't a finite integer (rejects floats, strings, nulls, missing keys).
 */
function parseSlaMinutes(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number') return null;
  if (!Number.isFinite(v)) return null;
  if (!Number.isInteger(v)) return null;
  // Negative values are invalid; upper-bound enforcement lives in the shared write validator (Task 6).
  if (v < 0) return null;
  return v;
}

/**
 * Per-priority SLA minutes from org_ticket_settings.sla_overrides, or nulls.
 * System-context read — never throws on malformed config.
 */
export async function getOrgSlaOverride(
  orgId: string,
  priority: TicketSlaPriority,
): Promise<{ responseMinutes: number | null; resolutionMinutes: number | null }> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ slaOverrides: orgTicketSettings.slaOverrides })
        .from(orgTicketSettings)
        .where(eq(orgTicketSettings.orgId, orgId))
        .limit(1)
    )
  );
  const row = rows[0];
  if (!row) return { responseMinutes: null, resolutionMinutes: null };

  const overrides = row.slaOverrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return { responseMinutes: null, resolutionMinutes: null };
  }
  const tier = (overrides as Record<string, unknown>)[priority];
  if (!tier || typeof tier !== 'object' || Array.isArray(tier)) {
    return { responseMinutes: null, resolutionMinutes: null };
  }
  const t = tier as Record<string, unknown>;
  return {
    responseMinutes: parseSlaMinutes(t['responseMinutes']),
    resolutionMinutes: parseSlaMinutes(t['resolutionMinutes']),
  };
}

/**
 * Per-priority SLA minutes from ticket_priority_settings, or nulls.
 * System-context read — missing row returns nulls, never throws.
 */
export async function getPartnerPrioritySla(
  partnerId: string,
  priority: TicketSlaPriority,
): Promise<{ responseMinutes: number | null; resolutionMinutes: number | null }> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          responseSlaMinutes: ticketPrioritySettings.responseSlaMinutes,
          resolutionSlaMinutes: ticketPrioritySettings.resolutionSlaMinutes,
        })
        .from(ticketPrioritySettings)
        .where(
          and(
            eq(ticketPrioritySettings.partnerId, partnerId),
            eq(ticketPrioritySettings.priority, priority as 'low' | 'normal' | 'high' | 'urgent'),
          )
        )
        .limit(1)
    )
  );
  const row = rows[0];
  if (!row) return { responseMinutes: null, resolutionMinutes: null };
  return {
    responseMinutes: parseSlaMinutes(row.responseSlaMinutes),
    resolutionMinutes: parseSlaMinutes(row.resolutionSlaMinutes),
  };
}

/**
 * Resolve the system ticket_statuses row id for a given partner + core status.
 * System-context read — returns null when no row exists; never throws.
 */
export async function getSystemStatusId(
  partnerId: string,
  coreStatus: CoreTicketStatus,
): Promise<string | null> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: ticketStatuses.id })
        .from(ticketStatuses)
        .where(
          and(
            eq(ticketStatuses.partnerId, partnerId),
            eq(ticketStatuses.coreStatus, coreStatus),
            eq(ticketStatuses.isSystem, true),
          )
        )
        .limit(1)
    )
  );
  return rows[0]?.id ?? null;
}

/**
 * Look up a ticket_statuses row by id.
 * System-context read — returns null when no row exists; never throws.
 */
export async function getTicketStatusById(id: string): Promise<{
  id: string; partnerId: string; coreStatus: CoreTicketStatus; name: string;
  isActive: boolean; isSystem: boolean;
} | null> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: ticketStatuses.id,
          partnerId: ticketStatuses.partnerId,
          coreStatus: ticketStatuses.coreStatus,
          name: ticketStatuses.name,
          isActive: ticketStatuses.isActive,
          isSystem: ticketStatuses.isSystem,
        })
        .from(ticketStatuses)
        .where(eq(ticketStatuses.id, id))
        .limit(1)
    )
  );
  return rows[0] ?? null;
}

/**
 * Find an active ticket_statuses row by name for the given partner (case-insensitive).
 * System-context read — returns null when no matching active row exists; never throws.
 */
export async function findStatusByName(
  partnerId: string,
  name: string,
): Promise<{ id: string; partnerId: string; coreStatus: CoreTicketStatus; name: string; isActive: boolean; isSystem: boolean } | null> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: ticketStatuses.id,
          partnerId: ticketStatuses.partnerId,
          coreStatus: ticketStatuses.coreStatus,
          name: ticketStatuses.name,
          isActive: ticketStatuses.isActive,
          isSystem: ticketStatuses.isSystem,
        })
        .from(ticketStatuses)
        .where(
          and(
            eq(ticketStatuses.partnerId, partnerId),
            eq(ticketStatuses.isActive, true),
          )
        )
    )
  );
  // Case-insensitive match in application code (normalise both sides to lower)
  const lowerName = name.toLowerCase();
  return rows.find((r) => r.name.toLowerCase() === lowerName) ?? null;
}

/**
 * List the display names of all active ticket_statuses rows for the given partner.
 * System-context read — used to build error messages for the AI tool.
 */
export async function listActiveStatusNames(partnerId: string): Promise<string[]> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ name: ticketStatuses.name })
        .from(ticketStatuses)
        .where(
          and(
            eq(ticketStatuses.partnerId, partnerId),
            eq(ticketStatuses.isActive, true),
          )
        )
    )
  );
  return rows.map((r) => r.name);
}

// ============================================================================
// CRUD layer (Task 6). All writes run in the REQUEST DB context (plain `db`):
// the caller's partner context is set and the partner-axis RLS policy is the
// real backstop. The system-context config reads above are unchanged.
// ============================================================================

export type TicketConfigServiceErrorCode =
  | 'STATUS_NAME_TAKEN'
  | 'STATUS_NOT_FOUND'
  | 'SYSTEM_STATUS_IMMUTABLE'
  | 'SYSTEM_STATUS_REQUIRED'
  | 'INBOUND_ROW_NOT_FOUND'
  | 'INBOUND_ROW_ALREADY_RESOLVED'
  | 'INBOUND_ROW_NO_SENDER'
  | 'ORG_NOT_ACCESSIBLE'
  // #3778 (finding 1): the organization is gone at the org SHARE barrier that
  // opens upsertOrgTicketSettings' transaction.
  | 'ORG_NOT_FOUND'
  | 'DOMAIN_ALREADY_MAPPED'
  | 'DOMAIN_MAPPING_NOT_FOUND'
  // A customer domain may not belong to an org Breeze manages.
  | 'ORG_PROTECTED'
  // Wave-6 release gate (W6-G4-1): a default hourly rate that cannot be expressed
  // in the org currency it is stamped under (¥100.50). Refused, never rounded.
  | 'RATE_NOT_REPRESENTABLE';

export class TicketConfigServiceError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 = 400, public code?: TicketConfigServiceErrorCode) {
    super(message);
    this.name = 'TicketConfigServiceError';
  }
}

const PRIORITIES: TicketPriorityValue[] = ['low', 'normal', 'high', 'urgent'];

function isUniqueNameViolation(err: unknown): boolean {
  // Only the name-uniqueness index counts as a name collision; other 23505s
  // (e.g. ticket_statuses_partner_core_status_system_uq) must propagate as-is.
  // isPgUniqueViolation unwraps the DrizzleQueryError `.cause` — a bare
  // `err.code` check missed every wrapped insert and leaked a 500 (BUG: dup
  // status name returned 500 instead of STATUS_NAME_TAKEN).
  return isPgUniqueViolation(err, 'ticket_statuses_partner_name_uq');
}

type PriorityConfig = {
  label: string | null;
  responseSlaMinutes: number | null;
  resolutionSlaMinutes: number | null;
};

async function readPriorities(partnerId: string): Promise<Record<TicketPriorityValue, PriorityConfig>> {
  const rows = await db
    .select({
      priority: ticketPrioritySettings.priority,
      label: ticketPrioritySettings.label,
      responseSlaMinutes: ticketPrioritySettings.responseSlaMinutes,
      resolutionSlaMinutes: ticketPrioritySettings.resolutionSlaMinutes,
    })
    .from(ticketPrioritySettings)
    .where(eq(ticketPrioritySettings.partnerId, partnerId));

  const byPriority = new Map(rows.map((r) => [r.priority as TicketPriorityValue, r]));
  const out = {} as Record<TicketPriorityValue, PriorityConfig>;
  for (const p of PRIORITIES) {
    const row = byPriority.get(p);
    out[p] = {
      label: row?.label ?? null,
      responseSlaMinutes: row?.responseSlaMinutes ?? null,
      resolutionSlaMinutes: row?.resolutionSlaMinutes ?? null,
    };
  }
  return out;
}

/**
 * Full partner ticketing configuration: every custom + system status (ordered),
 * the merged per-priority SLA settings (nulls where unset), and the inbound-email
 * block (resolved address + override, enabled/autoresponder flags, defaultTriageOrgId,
 * slug, whether TICKETS_INBOUND_DOMAIN is configured, and how many M365
 * mailboxes are connected — the second, domain-free inbound path).
 */
export async function getTicketConfig(partnerId: string) {
  const statuses = await db
    .select({
      id: ticketStatuses.id,
      name: ticketStatuses.name,
      coreStatus: ticketStatuses.coreStatus,
      color: ticketStatuses.color,
      sortOrder: ticketStatuses.sortOrder,
      isSystem: ticketStatuses.isSystem,
      isActive: ticketStatuses.isActive,
    })
    .from(ticketStatuses)
    .where(eq(ticketStatuses.partnerId, partnerId))
    .orderBy(asc(ticketStatuses.sortOrder), asc(ticketStatuses.name));

  const priorities = await readPriorities(partnerId);

  const [partner] = await db
    .select({ slug: partners.slug, inboundLocalPart: partners.inboundLocalPart, settings: partners.settings })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);

  const slug = partner?.slug ?? '';
  const inboundLocalPart = partner?.inboundLocalPart ?? null;
  const settings = (partner?.settings as Record<string, unknown> | null) ?? {};
  // Tolerant read against the shared contract (W02-API / M14): validated data
  // on the happy path, the raw sub-object plus a warning when a stored row
  // doesn't match — never a throw (one bad historical jsonb row must not 500
  // every request that touches this partner's settings), and never a
  // whole-object drop that would discard the fields that ARE valid.
  const { settings: inboundCfg, valid: inboundValid } = readTicketingInboundSettings(settings);
  if (!inboundValid) {
    console.warn(`[ticketConfigService] stored ticketing.inbound failed validation for partner ${partnerId}; reading it unvalidated`);
  }
  const domain = getConfig().TICKETS_INBOUND_DOMAIN ?? '';
  const domainConfigured = domain.length > 0;
  const effectiveLocalPart = inboundLocalPart ?? slug;
  const derived = domainConfigured && effectiveLocalPart ? `${effectiveLocalPart}@${domain}` : '';
  const addressOverride = (inboundCfg.address && inboundCfg.address.length > 0) ? inboundCfg.address : null;

  // The M365 shared-mailbox path needs no inbound domain, no MX records and no
  // Mailgun account, so `domainConfigured` alone can't answer "can this partner
  // receive email as tickets at all?" — a partner running only M365 was being
  // told their setup was broken (issue #3598). Count the mailboxes that are
  // actually polling so the card can distinguish "no native address" from
  // "no inbound path at all".
  const connectedMailboxCount = await countConnectedMailboxes(partnerId);

  // Resolve the 3-way unknown-sender mode with the same back-compat rule as
  // loadPartnerInboundPolicy: explicit mode wins, else the legacy boolean maps
  // true→'triage', else 'quarantine'. `triageUnknownSenders` is still emitted
  // (derived) so any older client keeps working.
  const unknownSenderMode: 'quarantine' | 'triage' | 'drop' =
    inboundCfg.unknownSenderMode === 'triage' || inboundCfg.unknownSenderMode === 'drop' || inboundCfg.unknownSenderMode === 'quarantine'
      ? inboundCfg.unknownSenderMode
      : inboundCfg.triageUnknownSenders === true
        ? 'triage'
        : 'quarantine';

  const inbound = {
    // Must use the SAME default as loadPartnerInboundPolicy (absent → true), or the
    // card renders an "off" toggle for a partner whose mail is still being ingested —
    // which is precisely the display-only bug #3597 fixed. Absent means "never
    // configured", and ingestion has been on for those partners since day one.
    enabled: inboundCfg.enabled !== false,
    address: addressOverride ?? derived,
    addressOverride,
    defaultTriageOrgId: inboundCfg.defaultTriageOrgId ?? null,
    autoresponderEnabled: inboundCfg.autoresponderEnabled ?? true,
    unknownSenderMode,
    triageUnknownSenders: unknownSenderMode === 'triage',
    dropUnverifiedSenders: inboundCfg.dropUnverifiedSenders ?? false,
    staffForwardRouting: inboundCfg.staffForwardRouting ?? false,
    // Emitted so the card can show and PRESERVE it (the inbound sub-object is
    // replaced wholesale on save).
    defaultAssigneeUserId: inboundCfg.defaultAssigneeUserId ?? null,
    autoresponseSubject: inboundCfg.autoresponseSubject ?? null,
    autoresponseBody: inboundCfg.autoresponseBody ?? null,
    // Reply-content mode. Emitted (default false) so the card can read it back and
    // PRESERVE it on save — the PATCH route replaces the inbound sub-object
    // wholesale, so a field the card omits is destroyed.
    fullMessageReply: inboundCfg.fullMessageReply ?? false,
    slug,
    inboundLocalPart,
    domainConfigured,
    connectedMailboxCount,
    // Lets the Inbound email card branch its "no domain configured" copy: on
    // hosted the reader can only escalate to us, but on self-host the reader IS
    // the operator and needs the variable name (issue #3599). Read at call time
    // so a per-test IS_HOSTED flip is picked up. `IS_HOSTED` unset parses as
    // false → self-hosted → the actionable message, which is the safe default:
    // naming the variable to a hosted partner is noise, but withholding it from
    // a self-hoster is the dead end this flag exists to remove.
    isHosted: isHosted(),
  };

  // W07 (#4176): the partner's AI reply disclosure wording for the
  // AiReplyDisclosureCard. `null` = the default wording. The revision is
  // server-owned and not exposed.
  const aiReplies = { line: readAiReplyDisclosureSettings(settings).line };

  return { statuses, priorities, inbound, aiReplies };
}

export async function createTicketStatus(partnerId: string, input: CreateTicketStatusInput) {
  // ON CONFLICT DO NOTHING instead of catch-and-map: see createCatalogItem in
  // catalogService.ts — postgres.js re-throws a raised unique violation at
  // transaction-commit time even after it's caught here, clobbering the mapped
  // 409 into a raw 500. A bare .onConflictDoNothing() is fine: this insert
  // always sets isSystem: false, so ticket_statuses_partner_core_status_system_uq
  // (partial, isSystem-only) can never be the conflicting index, and the id PK
  // is a generated uuid — the only realistic conflict is the name index.
  const rows = await db
    .insert(ticketStatuses)
    .values({
      partnerId,
      name: input.name,
      coreStatus: input.coreStatus,
      color: input.color ?? null,
      sortOrder: input.sortOrder ?? 0,
      isSystem: false,
      isActive: true,
    })
    .onConflictDoNothing()
    .returning();
  const row = rows[0];
  if (!row) {
    throw new TicketConfigServiceError('A status with this name already exists', 409, 'STATUS_NAME_TAKEN');
  }
  return row;
}

export async function updateTicketStatus(partnerId: string, id: string, input: UpdateTicketStatusInput) {
  const existing = await db
    .select({
      id: ticketStatuses.id,
      coreStatus: ticketStatuses.coreStatus,
      isSystem: ticketStatuses.isSystem,
    })
    .from(ticketStatuses)
    .where(and(eq(ticketStatuses.id, id), eq(ticketStatuses.partnerId, partnerId)))
    .limit(1);

  const row = existing[0];
  if (!row) {
    throw new TicketConfigServiceError('Status not found', 404, 'STATUS_NOT_FOUND');
  }

  if (row.isSystem) {
    if (input.coreStatus !== undefined && input.coreStatus !== row.coreStatus) {
      throw new TicketConfigServiceError('System statuses cannot be remapped to a different core state', 400, 'SYSTEM_STATUS_IMMUTABLE');
    }
    if (input.isActive === false) {
      throw new TicketConfigServiceError('System statuses cannot be deactivated', 400, 'SYSTEM_STATUS_REQUIRED');
    }
  }

  // Pre-check a name change, so the ordinary case never raises. Match
  // ticket_statuses_partner_name_uq's case-insensitivity (it's a lower(name)
  // functional index) via sql`lower(...)`. The isUniqueNameViolation catch
  // below is the concurrent-writer backstop, on a savepoint.
  if (input.name !== undefined) {
    const dup = await db
      .select({ one: ticketStatuses.id })
      .from(ticketStatuses)
      .where(
        and(
          eq(ticketStatuses.partnerId, partnerId),
          sql`lower(${ticketStatuses.name}) = lower(${input.name})`,
          ne(ticketStatuses.id, id),
        ),
      )
      .limit(1);
    if (dup.length > 0) {
      throw new TicketConfigServiceError('A status with this name already exists', 409, 'STATUS_NAME_TAKEN');
    }
  }

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name;
  if (input.coreStatus !== undefined) patch.coreStatus = input.coreStatus;
  if (input.color !== undefined) patch.color = input.color;
  if (input.sortOrder !== undefined) patch.sortOrder = input.sortOrder;
  if (input.isActive !== undefined) patch.isActive = input.isActive;

  try {
    const [updated] = await withDbTransactionIfHeld(() => db
      .update(ticketStatuses)
      .set(patch)
      .where(and(eq(ticketStatuses.id, id), eq(ticketStatuses.partnerId, partnerId)))
      .returning());
    if (!updated) throw new TicketConfigServiceError('Status not found', 404, 'STATUS_NOT_FOUND');
    return updated;
  } catch (err) {
    if (err instanceof TicketConfigServiceError) throw err;
    if (isUniqueNameViolation(err)) {
      throw new TicketConfigServiceError('A status with this name already exists', 409, 'STATUS_NAME_TAKEN');
    }
    throw err;
  }
}

/**
 * Assign sortOrder by array position. Ids that don't belong to the partner are
 * skipped silently; the WHERE clause keys on (id, partnerId). withDbAccessContext
 * wraps the request in a transaction, so the sequential updates commit atomically.
 */
export async function reorderTicketStatuses(partnerId: string, ids: string[]): Promise<{ updated: number }> {
  const owned = await db
    .select({ id: ticketStatuses.id })
    .from(ticketStatuses)
    .where(and(inArray(ticketStatuses.id, ids), eq(ticketStatuses.partnerId, partnerId)));
  const ownedIds = new Set(owned.map((r) => r.id));

  let updated = 0;
  for (const [index, id] of ids.entries()) {
    if (!ownedIds.has(id)) continue;
    await db
      .update(ticketStatuses)
      .set({ sortOrder: index, updatedAt: new Date() })
      .where(and(eq(ticketStatuses.id, id), eq(ticketStatuses.partnerId, partnerId)));
    updated += 1;
  }
  return { updated };
}

/**
 * Upsert per-priority SLA settings. Each provided priority is upserted on the
 * (partner_id, priority) unique index; only fields present in the payload are
 * written on conflict. Returns the merged priorities map.
 */
export async function upsertPrioritySettings(partnerId: string, input: PrioritySettingsInput) {
  for (const [priority, settings] of Object.entries(input.priorities)) {
    if (!settings) continue;
    const setPatch: Record<string, unknown> = { updatedAt: new Date() };
    if (settings.label !== undefined) setPatch.label = settings.label ?? null;
    if (settings.responseSlaMinutes !== undefined) setPatch.responseSlaMinutes = settings.responseSlaMinutes ?? null;
    if (settings.resolutionSlaMinutes !== undefined) setPatch.resolutionSlaMinutes = settings.resolutionSlaMinutes ?? null;

    await db
      .insert(ticketPrioritySettings)
      .values({
        partnerId,
        priority: priority as TicketPriorityValue,
        label: settings.label ?? null,
        responseSlaMinutes: settings.responseSlaMinutes ?? null,
        resolutionSlaMinutes: settings.resolutionSlaMinutes ?? null,
      })
      .onConflictDoUpdate({
        target: [ticketPrioritySettings.partnerId, ticketPrioritySettings.priority],
        set: setPatch,
      });
  }
  return readPriorities(partnerId);
}

function toOrgTicketSettingsResponse(orgId: string, row?: {
  slaOverrides?: unknown;
}) {
  return {
    orgId,
    slaOverrides: (row?.slaOverrides ?? {}) as Record<string, unknown>,
  };
}

export async function getOrgTicketSettings(orgId: string) {
  // Settings + org currency are read under the caller's RLS context. The
  // owning partner's currency is read in a system context on purpose:
  // organization-scoped tokens carry an EMPTY accessible-partner list
  // (`computeAccessiblePartnerIds`), so a join on `partners` would yield zero
  // rows for them and silently blank the whole response. A currency code is
  // not tenant-sensitive; the org row itself was already resolved under RLS.
  const rows = await db
    .select({
      partnerId: organizations.partnerId,
      orgCurrency: organizations.currencyCode,
      slaOverrides: orgTicketSettings.slaOverrides,
    })
    .from(organizations)
    .leftJoin(orgTicketSettings, eq(orgTicketSettings.orgId, organizations.id))
    .where(eq(organizations.id, orgId))
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error('Organization not found');
  const partnerRows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ currencyCode: partners.currencyCode })
        .from(partners)
        .where(eq(partners.id, row.partnerId))
        .limit(1)
    )
  );
  const partnerCurrency = partnerRows[0]?.currencyCode;
  if (!partnerCurrency) throw new Error('Partner not found');
  return {
    ...toOrgTicketSettingsResponse(orgId, row),
    orgCurrency: row.orgCurrency,
    partnerCurrency,
  };
}

/**
 * Upsert org-level ticket settings on the org_id unique index. slaOverrides is
 * REPLACED WHOLESALE when provided (not merged) — the client sends the full
 * desired override map. Labour pricing is managed through billing profiles.
 */
export async function upsertOrgTicketSettings(
  orgId: string,
  input: OrgTicketSettingsInput,
) {
  return db.transaction(async (tx) => {
    // Preserve the org existence check and SHARE barrier for concurrent deletion.
    await lockOrgStampingDefaults(tx, orgId);
    const fields: Record<string, unknown> = {};
    if (input.slaOverrides !== undefined) fields.slaOverrides = input.slaOverrides;

    const [row] = await tx
      .insert(orgTicketSettings)
      .values({ orgId, ...fields })
      .onConflictDoUpdate({
        target: orgTicketSettings.orgId,
        set: { ...fields, updatedAt: new Date() },
      })
      .returning({ slaOverrides: orgTicketSettings.slaOverrides });
    return toOrgTicketSettingsResponse(orgId, row);
  });
}

// ============================================================================
// Inbound-email review queue (Phase 4). Admin-only surface — the routes carry
// writePerm + adminMiddleware. Reads/writes run in the REQUEST DB context, so
// the partner-axis RLS policy on ticket_email_inbound is the real backstop; the
// explicit partnerId filter is defense-in-depth.
// ============================================================================

const REVIEW_STATUSES = ['quarantined', 'failed'] as const;

/**
 * Extract a display name from a raw From header (`"Jane Doe" <jane@x.com>`
 * → `Jane Doe`). Replicates the Mailgun provider's `extractName` so a converted
 * ticket carries the submitter's name. Returns '' for a bare address.
 *
 * Gives the result of `/^\s*"?([^"<]+?)"?\s*</` (captured name, trimmed) in
 * one pass, in linear time. The name runs from after the optional opening quote
 * to the first `"` or `<`, and must be followed by `<`, or by `"`, optional
 * whitespace and `<`.
 */
export function extractFromName(fromHeader: string): string {
  const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);
  let start = 0;
  while (isSpace(fromHeader[start])) start += 1;
  if (fromHeader[start] === '"') start += 1;
  let end = start;
  while (end < fromHeader.length && fromHeader[end] !== '"' && fromHeader[end] !== '<') end += 1;
  let close = end;
  if (fromHeader[close] === '"') {
    close += 1;
    while (isSpace(fromHeader[close])) close += 1;
  }
  return end > start && fromHeader[close] === '<' ? fromHeader.slice(start, end).trim() : '';
}

export interface EmailInboundQueueRow {
  id: string;
  fromAddress: string | null;
  toAddress: string | null;
  subject: string | null;
  parseStatus: string;
  error: string | null;
  ticketId: string | null;
  createdAt: Date;
}

export async function listEmailInboundQueue(
  partnerId: string,
  opts: { page: number; limit: number },
): Promise<{ data: EmailInboundQueueRow[]; pagination: { page: number; limit: number; total: number } }> {
  const page = Math.max(1, Math.floor(opts.page) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit) || 50));
  const offset = (page - 1) * limit;

  const where = and(
    eq(ticketEmailInbound.partnerId, partnerId),
    inArray(ticketEmailInbound.parseStatus, REVIEW_STATUSES as unknown as string[]),
  );

  const data = await db
    .select({
      id: ticketEmailInbound.id,
      fromAddress: ticketEmailInbound.fromAddress,
      toAddress: ticketEmailInbound.toAddress,
      subject: ticketEmailInbound.subject,
      parseStatus: ticketEmailInbound.parseStatus,
      error: ticketEmailInbound.error,
      ticketId: ticketEmailInbound.ticketId,
      createdAt: ticketEmailInbound.createdAt,
    })
    .from(ticketEmailInbound)
    .where(where)
    .orderBy(desc(ticketEmailInbound.createdAt), desc(ticketEmailInbound.id))
    .limit(limit)
    .offset(offset);

  const countRows = await db
    .select({ total: count() })
    .from(ticketEmailInbound)
    .where(where);
  const total = countRows[0]?.total ?? 0;

  return { data, pagination: { page, limit, total: Number(total) } };
}

// The columns returned by convert/dismiss — same projection as the queue list so
// the card can drop the resolved row into its local state without a refetch.
// Built lazily (function, not a module-level const) so importing this module
// never dereferences `ticketEmailInbound` at load time — a top-level reference
// crashes any test that partially-mocks `../db/schema` and transitively imports
// this service (e.g. via orgs.ts), the same module-load landmine as #1283's
// networkBaseline ASSET_TYPE_SET.
function returnQueueCols() {
  return {
    id: ticketEmailInbound.id,
    fromAddress: ticketEmailInbound.fromAddress,
    toAddress: ticketEmailInbound.toAddress,
    subject: ticketEmailInbound.subject,
    parseStatus: ticketEmailInbound.parseStatus,
    error: ticketEmailInbound.error,
    ticketId: ticketEmailInbound.ticketId,
    createdAt: ticketEmailInbound.createdAt,
  };
}

/**
 * Load a review-queue row scoped to (id, partnerId) and assert it is still in a
 * resolvable state. Shared by convert + dismiss so both share the same NOT_FOUND
 * / ALREADY_RESOLVED guards. The (id, partnerId) filter is the tenant boundary
 * (defense-in-depth atop the partner-axis RLS policy): a row belonging to
 * another partner reads as NOT_FOUND, never leaking its existence.
 */
async function readQueueRow(partnerId: string, id: string) {
  const [row] = await db
    .select({
      id: ticketEmailInbound.id,
      partnerId: ticketEmailInbound.partnerId,
      parseStatus: ticketEmailInbound.parseStatus,
      fromAddress: ticketEmailInbound.fromAddress,
      toAddress: ticketEmailInbound.toAddress,
      subject: ticketEmailInbound.subject,
      raw: ticketEmailInbound.raw,
    })
    .from(ticketEmailInbound)
    .where(and(eq(ticketEmailInbound.id, id), eq(ticketEmailInbound.partnerId, partnerId)))
    .limit(1);
  if (!row) throw new TicketConfigServiceError('Inbound email not found', 404, 'INBOUND_ROW_NOT_FOUND');
  if (!(REVIEW_STATUSES as readonly string[]).includes(row.parseStatus)) {
    // Idempotency: a second convert/dismiss on an already-handled row is a
    // no-op-error, not a silent re-create. The card refetches and the row drops.
    throw new TicketConfigServiceError('This inbound email has already been handled', 409, 'INBOUND_ROW_ALREADY_RESOLVED');
  }
  return row;
}

/**
 * Convert a quarantined/failed inbound email into a source:'email' ticket in the
 * chosen org, then link the row (ticket_id + parse_status='created'). Tenancy-
 * critical — it creates a ticket in an operator-chosen org:
 *   - the row must belong to the resolved partner (404 if not);
 *   - the row must be unresolved (409 idempotency guard);
 *   - the chosen org must belong to the resolved partner (ORG_NOT_ACCESSIBLE);
 *   - the row must carry a usable sender address (INBOUND_ROW_NO_SENDER) — a
 *     reply-less email-source ticket defeats the submitterEmail extension.
 * `actor` is the REAL authenticated admin threaded from the route, giving correct
 * audit attribution (no synthetic all-zero-UUID sentinel).
 */
export async function convertEmailInbound(partnerId: string, id: string, orgId: string, actor: TicketActor): Promise<EmailInboundQueueRow> {
  // Read first only to validate the guards (org-in-partner, usable sender) and to
  // distinguish NOT_FOUND from ALREADY_RESOLVED for the caller. The actual race-
  // safe transition is the claim UPDATE below — no ticket is created until the
  // row is atomically claimed out of the review state.
  const row = await readQueueRow(partnerId, id);

  // Guard (spec §6): the chosen org must belong to the resolved partner. Without
  // this, an admin could convert an email into a ticket in an org outside their
  // partner. RLS on organizations already scopes the request context, but the
  // explicit partner_id equality is the security boundary, not the read.
  const [orgOk] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), eq(organizations.partnerId, partnerId)))
    .limit(1);
  if (!orgOk) throw new TicketConfigServiceError('That organization is not in your partner', 400, 'ORG_NOT_ACCESSIBLE');

  // A ticket with no sender email can never receive a reply — the whole point of
  // source:'email' is the submitterEmail recipient (spec §6). Block instead of
  // silently creating a reply-less ticket.
  const submitterEmail = (row.fromAddress ?? '').trim();
  if (!submitterEmail) {
    throw new TicketConfigServiceError('This email has no usable sender address; it cannot be converted to a ticket', 400, 'INBOUND_ROW_NO_SENDER');
  }

  // Reconstruct the body + submitter name from the persisted `raw` JSONB, which is
  // provider-shaped. The Mailgun path stores its UNTRANSFORMED webhook form
  // (`stripped-text`/`body-plain`, and `from` = the full From header). The Gmail
  // path has no such form, so it persists neutral keys `bodyText`/`fromName`
  // (normalizeGmailMessage). Prefer the neutral keys, then fall back to the Mailgun
  // ones — reading only the Mailgun keys produced an empty description and no
  // submitter name for every converted Gmail row.
  const raw = (row.raw as Record<string, unknown> | null) ?? {};
  const description =
    (typeof raw.bodyText === 'string' && raw.bodyText) ||
    (typeof raw['stripped-text'] === 'string' && raw['stripped-text']) ||
    (typeof raw['body-plain'] === 'string' && raw['body-plain']) ||
    '';
  const fromName =
    (typeof raw.fromName === 'string' && raw.fromName.trim() ? raw.fromName.trim() : undefined) ||
    extractFromName(typeof raw.from === 'string' ? raw.from : '') || undefined;

  // One savepoint for the claim, the ticket and the link: a caller that answers
  // a refusal of createTicket (the route, the AI tool) must not commit the claim.
  return withDbTransactionIfHeld(async () => {
    // CLAIM-FIRST: atomically transition the row out of the review state BEFORE any
    // ticket is created. If a concurrent dismiss/convert won the race, this affects
    // 0 rows and we throw before createTicket runs — so a lost race never orphans a
    // ticket. The WHERE keys on (id, partnerId, parse_status IN review) so it's also
    // the real TOCTOU-safe transition (the read above is advisory only).
    const [claimed] = await db
      .update(ticketEmailInbound)
      .set({ parseStatus: 'created' })
      .where(and(
        eq(ticketEmailInbound.id, id),
        eq(ticketEmailInbound.partnerId, partnerId),
        inArray(ticketEmailInbound.parseStatus, REVIEW_STATUSES as unknown as string[]),
      ))
      .returning(returnQueueCols());
    if (!claimed) {
      // Lost the race: say whether the email was handled meanwhile or is gone.
      await readQueueRow(partnerId, id);
      throw new TicketConfigServiceError('Inbound email not found', 404, 'INBOUND_ROW_NOT_FOUND');
    }

    // Only now create the ticket. If createTicket throws, the savepoint rolls back
    // and undoes the claim above — the row is never left half-updated.
    const ticket = await createTicket(
      {
        orgId,
        subject: row.subject?.trim() || '(no subject)',
        description,
        source: 'email',
        submitterEmail,
        submitterName: fromName,
      },
      actor,
    );

    const [updated] = await db
      .update(ticketEmailInbound)
      .set({ ticketId: ticket.id })
      .where(and(eq(ticketEmailInbound.id, id), eq(ticketEmailInbound.partnerId, partnerId)))
      .returning(returnQueueCols());
    // The row was claimed by THIS transaction a moment ago, so it must still exist;
    // an empty result would mean the row vanished mid-transaction (shouldn't happen).
    if (!updated) throw new TicketConfigServiceError('Inbound email not found', 404, 'INBOUND_ROW_NOT_FOUND');
    return updated;
  });
}

/**
 * Drop a quarantined/failed inbound email out of the review queue by marking it
 * parse_status='ignored' (PR 1's terminal "do not process" value — no new enum
 * value). The row stays in the table for audit; the queue lists only
 * quarantined/failed, so an ignored row disappears. No ticket is created.
 */
export async function dismissEmailInbound(partnerId: string, id: string): Promise<EmailInboundQueueRow> {
  await readQueueRow(partnerId, id);
  const [updated] = await db
    .update(ticketEmailInbound)
    .set({ parseStatus: 'ignored' })
    // The status again, as in convert: an email that became a ticket after the
    // read above must not be marked as ignored.
    .where(and(
      eq(ticketEmailInbound.id, id),
      eq(ticketEmailInbound.partnerId, partnerId),
      inArray(ticketEmailInbound.parseStatus, REVIEW_STATUSES as unknown as string[]),
    ))
    .returning(returnQueueCols());
  if (!updated) await readQueueRow(partnerId, id);
  if (!updated) throw new TicketConfigServiceError('Inbound email not found', 404, 'INBOUND_ROW_NOT_FOUND');
  return updated;
}

// ---------------------------------------------------------------------------
// Phase 5: customer email-domain routing (sender domain -> customer org).
// Partner-admin managed. Org-ownership is enforced both here (explicit
// partner_id equality, mirroring convertEmailInbound) and at the DB layer via
// the composite FK (org_id, partner_id) -> organizations(id, partner_id).
// ---------------------------------------------------------------------------

/**
 * Partner-wide list (joined org name), or one org's rows with `opts.orgId`.
 * Rows are the explicit `CustomerDomainView` projection: the verification
 * token and evidence never leave the service.
 */
export async function listCustomerEmailDomains(
  partnerId: string,
  opts: { orgId?: string } = {},
): Promise<Array<CustomerDomainView & { orgName: string | null }>> {
  const where = opts.orgId
    ? and(eq(customerEmailDomains.partnerId, partnerId), eq(customerEmailDomains.orgId, opts.orgId))
    : eq(customerEmailDomains.partnerId, partnerId);
  const rows = await db
    .select({ ...customerDomainRowColumns(), orgName: organizations.name })
    .from(customerEmailDomains)
    .leftJoin(organizations, eq(customerEmailDomains.orgId, organizations.id))
    .where(where)
    .orderBy(asc(customerEmailDomains.domain));
  const views = await buildCustomerDomainViews(rows as unknown as CustomerDomainRow[]);
  const orgNames = new Map(rows.map((r) => [r.id, r.orgName ?? null]));
  return views.map((v) => ({ ...v, orgName: orgNames.get(v.id) ?? null }));
}

/**
 * A customer email domain's org: one of the partner's orgs (400 otherwise),
 * and not one Breeze manages (409 ORG_PROTECTED). A verified domain routes
 * self-registration, access requests and inbound mail to its org, so a
 * Breeze-managed org (the holding org, the partner's Quick Support org) never
 * gets one.
 */
async function assertCustomerDomainOrg(partnerId: string, orgId: string): Promise<void> {
  const [org] = await db
    .select({ id: organizations.id, type: organizations.type })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), eq(organizations.partnerId, partnerId)))
    .limit(1);
  if (!org) throw new TicketConfigServiceError('That organization is not in your partner', 400, 'ORG_NOT_ACCESSIBLE');
  const refusal = managedOrgRefusalForType(org.type);
  if (refusal) throw new TicketConfigServiceError(refusal.error, 409, refusal.code);
}

export async function createCustomerEmailDomain(
  partnerId: string,
  input: CreateCustomerEmailDomainInput,
  actor: { userId: string },
) {
  // Security boundary: the mapped org MUST belong to the caller's partner,
  // and may not be one Breeze manages.
  await assertCustomerDomainOrg(partnerId, input.orgId);

  // ON CONFLICT DO NOTHING instead of catch-and-map: see createCatalogItem in
  // catalogService.ts — postgres.js re-throws a raised unique violation at
  // transaction-commit time even after it's caught here, clobbering the mapped
  // 409 into a raw 500. A bare .onConflictDoNothing() is fine: the id PK is a
  // generated uuid, so the only realistic conflict is
  // customer_email_domains_partner_domain_uq.
  const rows = await db
    .insert(customerEmailDomains)
    .values({
      partnerId,
      orgId: input.orgId,
      domain: input.domain,
      autoCreateContact: input.autoCreateContact,
      createdBy: actor.userId,
    })
    .onConflictDoNothing()
    .returning(customerDomainRowColumns());
  const row = rows[0];
  if (!row) {
    throw new TicketConfigServiceError('That domain is already mapped', 409, 'DOMAIN_ALREADY_MAPPED');
  }
  const [view] = await buildCustomerDomainViews([row as CustomerDomainRow]);
  return view!;
}

export async function updateCustomerEmailDomain(
  partnerId: string,
  id: string,
  input: UpdateCustomerEmailDomainInput,
) {
  // Re-assert org ownership if the mapping is being re-pointed at another org.
  if (input.orgId) await assertCustomerDomainOrg(partnerId, input.orgId);

  const [updated] = await db
    .update(customerEmailDomains)
    // Explicit picks: verification columns are written only by the verification
    // service, never through a CRUD body (plan inv. 2).
    .set({
      ...(input.orgId !== undefined ? { orgId: input.orgId } : {}),
      ...(input.autoCreateContact !== undefined ? { autoCreateContact: input.autoCreateContact } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(customerEmailDomains.id, id), eq(customerEmailDomains.partnerId, partnerId)))
    .returning(customerDomainRowColumns());
  if (!updated) throw new TicketConfigServiceError('Domain mapping not found', 404, 'DOMAIN_MAPPING_NOT_FOUND');
  const [view] = await buildCustomerDomainViews([updated as CustomerDomainRow]);
  return view!;
}

export async function deleteCustomerEmailDomain(partnerId: string, id: string) {
  const [deleted] = await db
    .delete(customerEmailDomains)
    .where(and(eq(customerEmailDomains.id, id), eq(customerEmailDomains.partnerId, partnerId)))
    .returning({ id: customerEmailDomains.id });
  if (!deleted) throw new TicketConfigServiceError('Domain mapping not found', 404, 'DOMAIN_MAPPING_NOT_FOUND');
}
