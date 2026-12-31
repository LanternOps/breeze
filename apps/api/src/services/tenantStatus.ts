import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { devices, organizations, partners } from '../db/schema';
import { getRedis } from './redis';

export class TenantInactiveError extends Error {
  constructor(message = 'Tenant is not active') {
    super(message);
    this.name = 'TenantInactiveError';
  }
}

export function isUsableOrgStatus(status: string | null | undefined): boolean {
  return status === 'active' || status === 'trial';
}

/**
 * Org statuses whose rows fleet-wide background automation may still act on.
 *
 * This is the exact complement of the three LIFECYCLE-FROZEN statuses —
 * `archived` and `purging` (hidden, read-only, purge timer running) and
 * `merging` (fenced mid-merge). It deliberately does NOT re-litigate the legacy
 * statuses: a `suspended` or `churned` org's invoices went overdue and its
 * contracts renewed before Wave 4 and still do. The only new behaviour is that
 * a tenant the operator archived stops accruing new commerce it will never see.
 *
 * An inclusion list, not `NOT IN (...)`, so a status added later is excluded
 * from automation until someone deliberately admits it.
 */
export const AUTOMATION_ELIGIBLE_ORG_STATUSES = [
  'active',
  'trial',
  'suspended',
  'churned',
  'offboarding',
] as const;

/**
 * `EXISTS`-shaped org-status predicate for fleet-wide sweeps that select
 * org-scoped rows under a system context (invoice overdue sweep, contract
 * billing/renewal sweeps). Exported as a builder so each call site is
 * compiled-SQL assertable — a sweep test that seeds rows straight past the
 * WHERE clause cannot tell a present predicate from an absent one.
 */
export function buildAutomationEligibleOrgPredicate(orgIdColumn: PgColumn): SQL {
  const statuses = sql.join(
    AUTOMATION_ELIGIBLE_ORG_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  return sql`EXISTS (
    SELECT 1 FROM ${organizations} AS automation_eligible_org
     WHERE automation_eligible_org.id = ${orgIdColumn}
       AND automation_eligible_org.status::text IN (${statuses})
  )`;
}

/**
 * `EXISTS`-shaped predicate for scheduled agent work (discovery scans, SNMP
 * polls, network checks): true exactly for the tenants `getAgentTenantState`
 * answers `active` for. An undeleted org in `active` or `trial` under an
 * undeleted partner in `active`.
 *
 * A `draining` (offboarding) tenant is excluded: the agent socket refuses it
 * at upgrade, its agents only see the narrowed drain surface, and offboarding
 * itself sends nothing through these schedulers. Schedulers add this
 * predicate so a suspended, offboarding or deleted tenant gets no new
 * scheduled work over a socket opened before the change; each dispatch
 * handler re-reads `getAgentTenantState` before it sends.
 */
export const AGENT_ACTIVE_ORG_STATUSES = ['active', 'trial'] as const;
export const AGENT_ACTIVE_PARTNER_STATUSES = ['active'] as const;

export function buildAgentTenantActivePredicate(orgIdColumn: PgColumn): SQL {
  const orgStatuses = sql.join(AGENT_ACTIVE_ORG_STATUSES.map((status) => sql`${status}`), sql`, `);
  const partnerStatuses = sql.join(AGENT_ACTIVE_PARTNER_STATUSES.map((status) => sql`${status}`), sql`, `);
  return sql`EXISTS (
    SELECT 1 FROM ${organizations} AS agent_active_org
      JOIN ${partners} AS agent_active_partner ON agent_active_partner.id = agent_active_org.partner_id
     WHERE agent_active_org.id = ${orgIdColumn}
       AND agent_active_org.deleted_at IS NULL
       AND agent_active_partner.deleted_at IS NULL
       AND agent_active_org.status::text IN (${orgStatuses})
       AND agent_active_partner.status::text IN (${partnerStatuses})
  )`;
}

/**
 * Run a tenant-status read under a genuine system-scoped DB context, whatever
 * the caller's ambient context is.
 *
 * Whether a tenant is active is an INFRASTRUCTURE question, not a tenant-data
 * one — it must not be filtered by the caller's RLS visibility. But
 * `withSystemDbAccessContext` early-returns (no-ops) when a context is already
 * active; it does NOT widen a narrower ambient context. So when a request has
 * already established an org/partner-scoped context whose partner allowlist is
 * empty — the manual-API-key MCP path is exactly this (`accessiblePartnerIds:
 * []`, see middleware/apiKeyAuth.ts) — a bare `withSystemDbAccessContext` here
 * would run the `partners` read under that narrow context, RLS
 * (`breeze_has_partner_access` → false) filters it to 0 rows, and an active
 * partner looks unresolvable: `getActiveOrgTenant` returns null → the owning
 * partnerId is never threaded into `getUserPermissions` → every MCP `tools/call`
 * dies "no role assigned" (#2108 / re-report of #2019).
 *
 * Fix: when the ambient context is narrower than system, exit it FIRST
 * (`runOutsideDbContext`) then open a fresh system transaction — the same
 * escalation `services/permissions.ts` (getUserPermissions) already uses.
 * Contextless callers (agent paths, pre-auth middleware) and already-system
 * callers are unchanged and acquire no extra connection: the former open a
 * fresh system tx exactly as before, the latter reuse the active system tx.
 */
function readAsSystem<T>(fn: () => Promise<T>): Promise<T> {
  const ambient = getCurrentDbAccessContext();
  if (ambient && ambient.scope !== 'system') {
    return runOutsideDbContext(() => withSystemDbAccessContext(fn));
  }
  return withSystemDbAccessContext(fn);
}

export async function getActivePartner(partnerId: string): Promise<{ id: string } | null> {
  return readAsSystem(async () => {
    const [partner] = await db
      .select({ id: partners.id, status: partners.status, deletedAt: partners.deletedAt })
      .from(partners)
      .where(and(eq(partners.id, partnerId), isNull(partners.deletedAt)))
      .limit(1);

    if (!partner || partner.status !== 'active') return null;
    return { id: partner.id };
  });
}

// Partner statuses allowed to hold an authenticated session. `pending`
// is legitimate — a self-service signup that has verified email but not
// yet completed payment. It MUST be able to authenticate so the
// downstream partnerGuard (status !== 'active' → 403 PARTNER_INACTIVE)
// can redirect it to the billing page. Feature gating is partnerGuard's
// job, not the auth/token gate's. `suspended`/`churned`/soft-deleted
// stay rejected — that is the SR-001..SR-024 (PR #568) mid-session
// cutoff we keep. Deliberately distinct from getActivePartner (strictly
// 'active'), which the org-cascade / API-key path relies on — do not
// merge them.
const PARTNER_SESSION_ALLOWED_STATUSES = new Set(['active', 'pending']);

export async function getSessionAllowedPartner(partnerId: string): Promise<{ id: string } | null> {
  return readAsSystem(async () => {
    const [partner] = await db
      .select({ id: partners.id, status: partners.status, deletedAt: partners.deletedAt })
      .from(partners)
      .where(and(eq(partners.id, partnerId), isNull(partners.deletedAt)))
      .limit(1);

    if (!partner || !PARTNER_SESSION_ALLOWED_STATUSES.has(partner.status)) return null;
    return { id: partner.id };
  });
}

/**
 * The org and its owning partner when both are active, else null. `orgType`
 * (always set by this function; optional in the type so narrower stubs still
 * fit) lets a caller refuse a Breeze-managed org (`quick_support`,
 * `unassigned_pool`) from the same read, without a second lookup.
 */
export async function getActiveOrgTenant(
  orgId: string
): Promise<{ orgId: string; partnerId: string; orgType?: string } | null> {
  return readAsSystem(async () => {
    const [org] = await db
      .select({
        orgId: organizations.id,
        orgStatus: organizations.status,
        orgDeletedAt: organizations.deletedAt,
        partnerId: organizations.partnerId,
        orgType: organizations.type,
      })
      .from(organizations)
      .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
      .limit(1);

    if (!org || !isUsableOrgStatus(org.orgStatus) || org.orgDeletedAt) return null;

    const activePartner = await getActivePartner(org.partnerId);
    if (!activePartner) return null;

    return { orgId: org.orgId, partnerId: org.partnerId, orgType: org.orgType };
  });
}

/**
 * Options for tightening the tenant-status gate when the caller is NOT a
 * first-party dashboard session.
 *
 * `strictForOauth` (Task 15 / MCP H-1): when true, require partners.status
 * === 'active' for partner-scope contexts (instead of admitting `pending`).
 * The lax behavior is correct for first-party JWTs — a `pending` partner
 * needs to authenticate so partnerGuard can redirect them to billing — but
 * is WRONG for OAuth bearer tokens: a `pending` partner should never have
 * an OAuth grant honored, and any flip to suspended/churned post-issuance
 * must invalidate already-minted access tokens at request time (proactive
 * revoke + this request-time check are belt-and-suspenders). Org-scope is
 * unaffected — `getActiveOrgTenant` already cascades through
 * `getActivePartner` which is strict.
 */
export interface AssertActiveTenantOptions {
  strictForOauth?: boolean;
}

export async function assertActiveTenantContext(
  context: {
    scope: 'system' | 'partner' | 'organization';
    partnerId: string | null;
    orgId: string | null;
  },
  options: AssertActiveTenantOptions = {},
): Promise<void> {
  if (context.scope === 'system') return;

  if (context.scope === 'partner') {
    if (!context.partnerId) {
      throw new TenantInactiveError('Partner is not active');
    }
    if (options.strictForOauth) {
      // OAuth bearer / non-session caller: require strictly active.
      // Rejects pending, suspended, churned, soft-deleted.
      if (!(await getActivePartner(context.partnerId))) {
        throw new TenantInactiveError('Partner is not active');
      }
      return;
    }
    // Session gate, not feature gate: admit `pending` (partnerGuard
    // handles the billing redirect). Strictly-dead tenants still rejected.
    if (!(await getSessionAllowedPartner(context.partnerId))) {
      throw new TenantInactiveError('Partner is not active');
    }
    return;
  }

  if (!context.orgId) {
    throw new TenantInactiveError('Organization context required');
  }

  const org = await getActiveOrgTenant(context.orgId);
  if (!org || (context.partnerId && org.partnerId !== context.partnerId)) {
    throw new TenantInactiveError('Organization is not active');
  }
}

// Hot-path agent tenant-status gate for the agent REST (heartbeat, inventory,
// log-ship, command fetch/result, patches) and WS upgrade paths. Agent
// credentials are org-scoped; a suspended/churned/soft-deleted org or partner
// must not keep authenticating its fleet. The first-party JWT and API-key
// paths already enforce this via getActiveOrgTenant — the agent paths did not.
//
// Positive results are cached in Redis for a short TTL, so the per-heartbeat
// cost on the happy path is a single GET. Negatives are deliberately NOT
// cached HERE (in Redis, shared across instances): a reactivated tenant should
// resume promptly. The callers bound inactive-tenant traffic instead — since
// #8050 both agent ingresses negative-cache the resulting DENIAL in-process
// for 60 s per (agentId, token) (middleware/agentAuthNegativeCache.ts), which
// caps reactivation latency at that TTL. Redis errors fall through to the authoritative DB check — fail to
// the source of truth, never fail open.
const AGENT_TENANT_OK_CACHE_PREFIX = 'agent_tenant_ok:';
const AGENT_TENANT_OK_CACHE_SECONDS = 60;
// Cache values: '1' = fully active, 'drain' = offboarding drain mode.
const AGENT_TENANT_CACHE_ACTIVE = '1';
const AGENT_TENANT_CACHE_DRAINING = 'drain';

/**
 * Agent-facing tenant state (#2774):
 * - 'active'   — org active/trial under an active partner: full agent surface.
 * - 'draining' — org and/or partner is `offboarding`: the agent may still
 *   authenticate, but only on the narrowed drain surface (heartbeat, command
 *   poll/result filtered to self_uninstall, token rotation, log ship) so a
 *   queued self_uninstall is deliverable while users are already locked out.
 * - null       — everything else (suspended/churned/pending/soft-deleted):
 *   agents fail closed exactly as before.
 *
 * This is deliberately a SEPARATE predicate from getActiveOrgTenant: the
 * user/API-key/OAuth gates must keep rejecting `offboarding` — only the agent
 * delivery path is allowed to see the drain window.
 */
export type AgentTenantState = 'active' | 'draining';

/**
 * The tenant rule itself, without the read: the organization's and its
 * partner's statuses → agent tenant state. `getAgentTenantState` applies it to
 * one org read; other readers (device-keyed checks) apply the SAME function so
 * there is one rule, not a second status list. A missing organization or
 * partner row, a soft-deleted partner, and any status not named here answer
 * null. Organization soft-delete is the caller's WHERE clause, as before.
 */
export function agentTenantStateFromStatuses(input: {
  orgStatus: string | null | undefined;
  partnerStatus: string | null | undefined;
  partnerDeletedAt: Date | string | null | undefined;
}): AgentTenantState | null {
  const { orgStatus, partnerStatus, partnerDeletedAt } = input;
  if (!orgStatus || !partnerStatus || partnerDeletedAt) return null;

  const orgUsable = isUsableOrgStatus(orgStatus);
  if (orgUsable && partnerStatus === 'active') return 'active';

  const orgDraining =
    orgStatus === 'offboarding'
    && (partnerStatus === 'active' || partnerStatus === 'offboarding');
  const partnerDraining = partnerStatus === 'offboarding' && orgUsable;
  if (orgDraining || partnerDraining) return 'draining';

  return null;
}

/**
 * The same rule for a row that also reports the organization's soft-delete
 * marker, for readers that join the organization without filtering it (the
 * live agent connection re-check). A soft-deleted organization answers null,
 * exactly as the organization read in `getAgentTenantState` finds no row.
 */
export function agentTenantStateFromRow(input: {
  orgStatus: string | null | undefined;
  orgDeletedAt: Date | string | null | undefined;
  partnerStatus: string | null | undefined;
  partnerDeletedAt: Date | string | null | undefined;
}): AgentTenantState | null {
  if (input.orgDeletedAt) return null;
  return agentTenantStateFromStatuses(input);
}

/**
 * True only for the fully active state (organization active or trial under an
 * active partner) — the rule the agent socket upgrade applies. A draining
 * tenant authenticates on a narrowed surface but is not active.
 */
export function isTenantStateActive(state: AgentTenantState | null): boolean {
  return state === 'active';
}

export async function getAgentTenantState(orgId: string): Promise<AgentTenantState | null> {
  const cacheKey = `${AGENT_TENANT_OK_CACHE_PREFIX}${orgId}`;
  const redis = getRedis();

  if (redis) {
    try {
      const cached = await redis.get(cacheKey);
      if (cached === AGENT_TENANT_CACHE_ACTIVE) return 'active';
      if (cached === AGENT_TENANT_CACHE_DRAINING) return 'draining';
    } catch {
      // Cache read failed — fall through to the authoritative DB check.
    }
  }

  const state = await readAsSystem(async (): Promise<AgentTenantState | null> => {
    const [row] = await db
      .select({
        orgStatus: organizations.status,
        partnerStatus: partners.status,
        partnerDeletedAt: partners.deletedAt,
      })
      .from(organizations)
      .innerJoin(partners, eq(partners.id, organizations.partnerId))
      .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
      .limit(1);

    if (!row) return null;
    return agentTenantStateFromStatuses(row);
  });

  if (state && redis) {
    try {
      await redis.set(
        cacheKey,
        state === 'active' ? AGENT_TENANT_CACHE_ACTIVE : AGENT_TENANT_CACHE_DRAINING,
        'EX',
        AGENT_TENANT_OK_CACHE_SECONDS
      );
    } catch {
      // Best-effort cache write; correctness does not depend on it.
    }
  }

  return state;
}

/**
 * The tenant state of a device's organization, read fresh under system scope
 * (no cache: a command admitted on a stale positive would outlive the change
 * that should have refused it). One query. `found: false` when no device row
 * has this id, so the caller keeps its own not-found answer; a device whose
 * organization is soft-deleted or has no partner row answers state null, as
 * `getAgentTenantState` does. A read error propagates, as it does there.
 */
export async function readAgentTenantStateForDevice(
  deviceId: string,
): Promise<{ found: false } | { found: true; orgId: string; state: AgentTenantState | null }> {
  return readAsSystem(async () => {
    const [row] = await db
      .select({
        orgId: devices.orgId,
        orgStatus: organizations.status,
        partnerStatus: partners.status,
        partnerDeletedAt: partners.deletedAt,
      })
      .from(devices)
      .leftJoin(organizations, and(eq(organizations.id, devices.orgId), isNull(organizations.deletedAt)))
      .leftJoin(partners, eq(partners.id, organizations.partnerId))
      .where(eq(devices.id, deviceId))
      .limit(1);
    if (!row) return { found: false as const };
    return { found: true as const, orgId: row.orgId, state: agentTenantStateFromStatuses(row) };
  });
}

/**
 * The tenant state of each organization, read fresh under system scope in one
 * query (no cache, as `readAgentTenantStateForDevice`). Every id asked for is
 * answered: an organization with no row, or a soft-deleted one, answers null.
 * A read error propagates.
 */
export async function readAgentTenantStatesForOrgs(
  orgIds: readonly string[],
): Promise<Map<string, AgentTenantState | null>> {
  const ids = [...new Set(orgIds)];
  const states = new Map<string, AgentTenantState | null>(ids.map((id) => [id, null]));
  if (ids.length === 0) return states;
  await readAsSystem(async () => {
    const rows = await db
      .select({
        orgId: organizations.id,
        orgStatus: organizations.status,
        partnerStatus: partners.status,
        partnerDeletedAt: partners.deletedAt,
      })
      .from(organizations)
      .leftJoin(partners, eq(partners.id, organizations.partnerId))
      .where(and(inArray(organizations.id, ids), isNull(organizations.deletedAt)));
    for (const row of rows) states.set(row.orgId, agentTenantStateFromStatuses(row));
  });
  return states;
}

/**
 * Whether each partner accepts new work for its organizations: the same rule
 * applied to an active organization under that partner, so there is no second
 * status list. Read fresh under system scope in one query. A partner with no
 * row answers false. A read error propagates.
 */
export async function readPartnersAcceptingWork(
  partnerIds: readonly string[],
): Promise<Map<string, boolean>> {
  const ids = [...new Set(partnerIds)];
  const accepts = new Map<string, boolean>(ids.map((id) => [id, false]));
  if (ids.length === 0) return accepts;
  await readAsSystem(async () => {
    const rows = await db
      .select({
        partnerId: partners.id,
        partnerStatus: partners.status,
        partnerDeletedAt: partners.deletedAt,
      })
      .from(partners)
      .where(inArray(partners.id, ids));
    for (const row of rows) {
      accepts.set(row.partnerId, isTenantStateActive(agentTenantStateFromStatuses({
        orgStatus: 'active',
        partnerStatus: row.partnerStatus,
        partnerDeletedAt: row.partnerDeletedAt,
      })));
    }
  });
  return accepts;
}

/**
 * The tenant state of each device's organization, read fresh under system
 * scope in one query: the batch form of `readAgentTenantStateForDevice`. A
 * device with no row is left out of the map, so the caller keeps its own
 * not-found answer. A read error propagates.
 */
export async function readAgentTenantStatesForDevices(
  deviceIds: readonly string[],
): Promise<Map<string, AgentTenantState | null>> {
  const ids = [...new Set(deviceIds)];
  const states = new Map<string, AgentTenantState | null>();
  if (ids.length === 0) return states;
  await readAsSystem(async () => {
    const rows = await db
      .select({
        deviceId: devices.id,
        orgId: devices.orgId,
        orgStatus: organizations.status,
        partnerStatus: partners.status,
        partnerDeletedAt: partners.deletedAt,
      })
      .from(devices)
      .leftJoin(organizations, and(eq(organizations.id, devices.orgId), isNull(organizations.deletedAt)))
      .leftJoin(partners, eq(partners.id, organizations.partnerId))
      .where(inArray(devices.id, ids));
    for (const row of rows) states.set(row.deviceId, agentTenantStateFromStatuses(row));
  });
  return states;
}

/**
 * True when the agent may authenticate AT ALL — i.e. 'active' OR 'draining'.
 * Callers that must distinguish full capability from the narrowed drain
 * surface (agentAuth route allowlist, agentWs upgrade refusal) use
 * getAgentTenantState directly; boolean callers where drain-mode access is
 * intended (mTLS cert renewal — an agent quarantined mid-drain could never
 * collect its uninstall) keep this wrapper.
 */
export async function isAgentTenantActive(orgId: string): Promise<boolean> {
  return (await getAgentTenantState(orgId)) !== null;
}

/**
 * Drop the cached positive `isAgentTenantActive` result for each org. Called
 * when a tenant is suspended/deleted so a still-cached `OK` can't admit the
 * fleet during the brief window before (or if) the device-level
 * `agentTokenSuspendedAt` flag is written — the next agent request re-checks
 * the (now-inactive) DB status. Best-effort: the device flag remains the
 * real-time cutoff, so a Redis error here is non-fatal.
 */
export async function invalidateAgentTenantCache(orgIds: string[]): Promise<void> {
  if (orgIds.length === 0) return;
  const redis = getRedis();
  if (!redis) return;
  try {
    await Promise.all(orgIds.map((id) => redis.del(`${AGENT_TENANT_OK_CACHE_PREFIX}${id}`)));
  } catch {
    // Best-effort; the device-level agentTokenSuspendedAt flag is the cutoff.
  }
}
