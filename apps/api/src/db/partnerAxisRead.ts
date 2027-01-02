import {
  getCurrentDbAccessContext,
  runOutsideDbContext,
  withSystemDbAccessContext,
} from './index';

/**
 * Run a read of a PARTNER-AXIS table in a system RLS context (issue #2822).
 *
 * Partner-axis tables (`partners`, and everything in `PARTNER_TENANT_TABLES` in
 * `apps/api/src/__tests__/integration/rls-coverage.integration.test.ts`) are
 * gated by `breeze_has_partner_access(...)`, which evaluates against the
 * `breeze.accessible_partner_ids` GUC. `computeAccessiblePartnerIds`
 * (apps/api/src/middleware/auth.ts) returns `[]` for `scope === 'organization'`,
 * and agentAuth / clientAiAuth / portal auth / org-scoped OAuth bearers all set
 * `accessiblePartnerIds: []` too. Under those contexts the read returns ZERO
 * ROWS — it does not raise — so the value silently collapses to a default, an
 * empty list, or a spurious 404, for exactly the population the feature was
 * meant to serve. A mocked-DB unit test cannot see this; only real Postgres can.
 *
 * Callers must keep the lookup hard-pinned to an id that came from the verified
 * auth context (e.g. `auth.partnerId`) or from a row already resolved under the
 * caller's own RLS context. Escaping RLS here widens which COLUMNS of the
 * caller's own partner are legible; it must never widen WHICH partner row can
 * be selected. Do not feed client-supplied ids through this helper.
 *
 * SECOND CONSUMER (#3860): `services/recipientLocale.ts` wraps its `users` /
 * `organizations` / `partners` hops in ONE call. The escape is a generic
 * system-scope read, so it also lifts the dual-axis `users` policy (a
 * partner-staff recipient with `org_id IS NULL` is invisible to org scope);
 * the same "ids come from verified context only" obligation applies there.
 *
 * AVAILABILITY: the escape is taken ONLY when it is actually needed.
 * `withDbAccessContext` opens a real `baseDb.transaction`, pinning one pooled
 * connection for the whole callback, and `runOutsideDbContext` exits the
 * AsyncLocalStorage store — so the nested `withSystemDbAccessContext` does not
 * nest, it opens a SECOND transaction on a SECOND pooled connection while the
 * first is still held. A caller that is already system-scoped gains nothing
 * (partner-axis tables are fully visible to it) and would double-hold
 * connections against the 25-connection US ceiling, where postgres-js has no
 * acquire timeout. Same skip branch as `getEnrollmentDefaultsForOrg`
 * (services/enrollmentDefaults.ts, #2818).
 *
 * WHY THIS ONE SURVIVED #4673 W03, which deleted the config-policy sibling
 * (`withPartnerWideVisibility`): that sibling's rows are PARTNER-WIDE — they
 * live on org-axis tables with `org_id IS NULL`, so a SELECT-only RLS branch
 * (`org_id IS NULL AND partner_id = breeze_current_partner_id()`) can grant
 * them without touching write targeting. These rows are on PARTNER-AXIS tables
 * (`partners`, PARTNER_TENANT_TABLES): there is no `org_id IS NULL` shape to
 * key a branch on, and the only gate is `breeze_has_partner_access`, which also
 * governs WRITES. Granting it to org scope would widen UPDATE/DELETE, so the
 * escape stays until #2822 designs a read-only partner-axis branch. Do not
 * "clean this up" by analogy with W03.
 */
export async function readWithPartnerAxisVisibility<T>(fn: () => Promise<T>): Promise<T> {
  // `getCurrentDbAccessContext()` reflects the GUCs actually SET LOCAL on the
  // held transaction, so a reported scope of 'system' means the session really
  // is running with breeze.scope = 'system' and breeze_has_partner_access
  // short-circuits true. Anything else — including no context at all — takes
  // the escape.
  //
  // Note for test authors: these are named imports on purpose. A unit suite
  // whose `vi.mock('../db')` factory omits any of the three will fail loudly
  // with "No <name> export is defined on the mock" rather than silently
  // skipping the escape and reintroducing #2822. Add them to the factory:
  //   getCurrentDbAccessContext: vi.fn(() => undefined),
  //   runOutsideDbContext: vi.fn((fn) => fn()),
  //   withSystemDbAccessContext: vi.fn(async (fn) => fn()),
  const ambientScope = getCurrentDbAccessContext()?.scope;

  if (ambientScope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

/**
 * Read ONE partner's rows of an OWN-PARTNER-READABLE partner-axis table on the
 * caller's own connection whenever the ambient RLS context can already see
 * them (#7647). Own-partner-readable means the table carries the additive,
 * SELECT-only policy `partner_id = public.breeze_current_partner_id()`
 * (writes stay on `breeze_has_partner_access`). Today that is ONLY
 * `patch_policies` and `patch_approvals`
 * (2026-11-13-140000-patch-partner-axis-own-partner-select.sql),
 * `patch_version_holds` (2027-02-28-210000-patch-version-holds-org-reach.sql;
 * without the holds limited to an org the session cannot access), and the
 * partner ceiling rows (`org_id IS NULL`) of the dual-owner `ai_data_policies`
 * (`ai_data_policies_partner_wide_select`, 2026-12-29-230000-ai-data-policies.sql;
 * the query must stay pinned to `org_id IS NULL` too). Do not route any other
 * table through here until it has the same branch, or the in-place read
 * returns zero rows silently — the #2822 failure.
 *
 * In place when the context is system scope, or its `currentPartnerId` is
 * `partnerId` (the own-partner branch — org-scoped users, agents, API keys),
 * or its `accessiblePartnerIds` include `partnerId` (breeze_has_partner_access).
 * Anything else (no ambient context, the portal's null own partner, another
 * partner) falls back to `readWithPartnerAxisVisibility`, which still costs a
 * second pooled connection — the deadlock shape the in-place path exists to
 * avoid, so that fallback should only be reachable by partner-less callers.
 *
 * Same obligation as `readWithPartnerAxisVisibility`: `partnerId` must be
 * server-derived from an access-checked row (e.g. the device's org), never
 * client-supplied, and every query inside `fn` must stay pinned to it.
 */
export async function readOwnPartnerAxisRows<T>(partnerId: string, fn: () => Promise<T>): Promise<T> {
  if (ambientContextSeesOwnPartnerRows(partnerId)) return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

/** Whether the ambient context can SELECT `partnerId`'s rows of an own-partner-readable table in place. */
export function ambientContextSeesOwnPartnerRows(partnerId: string): boolean {
  const ctx = getCurrentDbAccessContext();
  if (!ctx) return false;
  if (ctx.scope === 'system') return true;
  if (ctx.currentPartnerId != null && ctx.currentPartnerId === partnerId) return true;
  return Array.isArray(ctx.accessiblePartnerIds) && ctx.accessiblePartnerIds.includes(partnerId);
}
