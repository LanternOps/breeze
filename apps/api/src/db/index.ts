import { config } from 'dotenv';
// Load .env from monorepo root (when running from apps/api) or cwd (when running from root).
// Never under vitest (#9344): a developer's root .env must not change what unit
// tests do, and the integration / RLS-coverage configs load .env.test themselves.
if (!process.env.VITEST) {
  config({ path: '../../.env', quiet: true });
  config({ quiet: true }); // Also try cwd
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { captureMessage } from '../services/sentry';
import {
  logRequestDatabaseConfigSource,
  resolveRequestDatabaseConfig,
} from './requestDatabaseConfig';
import {
  formatUnsafeRequestDatabaseRoleMessage,
  REQUEST_DATABASE_ROLE_REMEDIATION,
  unsafeRequestDatabaseRoleCapabilities,
  type RequestDatabaseRole,
} from './requestDatabaseRoleSafety';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  DbAccessContextPrologueTimeoutError,
  DbPoolAcquireAbortedError,
  DbPoolAcquireTimeoutError,
  getDbAccessContextPrologueTimeoutMs,
  withAcquireAndPrologueDeadline,
  withPrologueDeadline,
  type PoolAcquisition,
  type PrologueDeadline,
  type PrologueDeadlineExpiry,
} from './prologueDeadline';
import {
  classifyPoolSlotSettlement,
  createPoolAdmission,
  nestedReserveFor,
  registerRequestPoolAdmission,
  requestPoolReserveWarnings,
  resolvePoolLaneConfig,
  type PoolSlot,
} from './poolAdmission';
import { effectivePoolLane, getPoolLaneStore, onPoolLaneSettled, runWithPoolLane } from './poolLane';
import { createAbandonedSlotReclaimScheduler } from './abandonedSlotReclaim';
import { isWedgedBackendReclaimDisabled, terminateBackendIfUnchanged, type BackendTransactionIdentity } from './wedgedBackends';
import { getDbPoolMax } from './poolSize';
import { countDbContext } from './dbContextCounts';
import { getDbRequestStatementTimeoutMs } from './requestStatementTimeout';
import { getRequestStatementBudgetMs, runDetachedFromRequest } from './requestStatementBudget';
import {
  installProcessAutoPrepareAdmission,
  resolveAutoPrepareConfig,
  stopAutoPrepareLog,
} from './autoPrepare';
import {
  classifyNotCommitted,
  createTransactionScope,
  exitScope,
  runInSavepointFrame,
  runInScope,
  type NotSaved,
  type TransactionScope,
} from './transactionScope';

const requestDatabaseConfig = resolveRequestDatabaseConfig();
logRequestDatabaseConfigSource(requestDatabaseConfig);

// Pool sizing (default 30, DB_POOL_MAX to tune) lives in ./poolSize so the
// alert worker can size its concurrency against it (#10859).
const requestPoolMax = getDbPoolMax();

const client = postgres(requestDatabaseConfig.url, {
  max: requestPoolMax,
  idle_timeout: 20,
  max_lifetime: 60 * 30,
  // #3022. This timer is a plain setTimeout inside the driver, so it expires
  // when the main thread is too busy to run the socket callbacks just as
  // readily as when the handshake actually fails — see
  // services/postgresConnectTimeout.ts, which classifies the two apart.
  //
  // The literal is duplicated as POSTGRES_CONNECT_TIMEOUT_SECONDS there rather
  // than imported from there: importing would pull the classifier and the
  // event-loop monitor into this module's graph, and this module is the one
  // db/requestDatabasePool.test.ts re-imports under a hard 15s budget. The two
  // values are pinned together by a contract test in that classifier's suite,
  // so they cannot drift silently.
  connect_timeout: 10,
  // Names the request pool in `pg_stat_activity`. Not decoration: #6048 was
  // diagnosed by hand from that view, and without this every backend — request
  // pool, health probe, reclaimer, psql — looked alike. The health probe and the
  // wedged-backend side clients set their own names for the same reason.
  connection: { application_name: 'breeze-api' },
});

// #8143. One permit per outermost transaction, DB_POOL_MAX of them, granted
// inside #8229's acquire budget. See db/poolAdmission.ts.
// #8840: R of them are an interactive reserve that agent and background work
// never take (DB_POOL_INTERACTIVE_RESERVE; 0 = kill switch; always 0 in a
// BREEZE_ROLE=worker process, which serves no console traffic).
const requestPoolLaneConfig = resolvePoolLaneConfig(process.env, requestPoolMax, nestedReserveFor(requestPoolMax));
for (const warning of requestPoolLaneConfig.warnings) console.warn(warning);
const requestPoolAdmission = createPoolAdmission({
  permits: requestPoolMax,
  interactiveReserve: requestPoolLaneConfig.interactiveReserve,
});
registerRequestPoolAdmission(requestPoolAdmission);
// #8840: work still queued when its response finishes has no claim on the reserve.
onPoolLaneSettled((store) => requestPoolAdmission.demoteLaneOwner(store));
// No interactive reserve on a console-serving process (#8840), a console-serving
// process under the #13656 minimum (DB_POOL_MAX >= 10, reserve >= 2), or no
// nested-escalation reserve (#8143). See requestPoolReserveWarnings.
const requestPoolSnapshot = requestPoolAdmission.snapshot();
for (const warning of requestPoolReserveWarnings({
  env: process.env,
  permits: requestPoolMax,
  nestedReserve: requestPoolSnapshot.nestedReserve,
  interactiveReserve: requestPoolSnapshot.interactiveReserve,
})) {
  console.warn(warning);
}
const abandonedSlotReclaimScheduler = createAbandonedSlotReclaimScheduler();

export type { RequestDatabaseRole } from './requestDatabaseRoleSafety';

/**
 * Reads the effective role from the exact module-scope postgres.js client that
 * backs `db`. This must not use a separate probe connection: startup is proving
 * the identity and RLS capabilities of the pool that will serve requests.
 */
export async function getRequestDatabaseRole(): Promise<RequestDatabaseRole> {
  let rows: readonly unknown[];
  try {
    rows = await client`
      SELECT current_user AS "currentUser",
             rolsuper AS "isSuperuser",
             rolbypassrls AS "bypassesRls",
             -- 'SET' on 16+: a membership granted WITH SET FALSE is still
             -- 'MEMBER' but cannot SET ROLE (#11929).
             (SELECT CASE WHEN current_setting('server_version_num')::int >= 160000
                          THEN pg_has_role(current_user, a.oid, 'SET')
                          ELSE pg_has_role(current_user, a.oid, 'MEMBER') END
                FROM pg_roles a WHERE a.rolname = 'breeze_audit_admin') AS "auditAdminMember"
      FROM pg_roles
      WHERE rolname = current_user
    `;
  } catch {
    throw new Error(
      '[database] Could not query the effective request database role. ' +
        REQUEST_DATABASE_ROLE_REMEDIATION,
    );
  }
  const role = rows[0] as RequestDatabaseRole | undefined;

  if (!role) {
    throw new Error(
      '[database] Could not verify the effective request database role: ' +
        `pg_roles returned no row for current_user. ${REQUEST_DATABASE_ROLE_REMEDIATION}`,
    );
  }

  return role;
}

export async function assertRequestDatabaseRoleSafe(): Promise<RequestDatabaseRole> {
  const role = await getRequestDatabaseRole();
  const unsafeCapabilities = unsafeRequestDatabaseRoleCapabilities(role);

  if (unsafeCapabilities.length > 0) {
    throw new Error(formatUnsafeRequestDatabaseRoleMessage(role, unsafeCapabilities));
  }

  return role;
}

// No `{ schema }` (#8052). With one, drizzle builds a relational query builder
// for every table (~570) each time it constructs a `PgDatabase` — on every
// transaction and savepoint — and no production code uses `db.query.*` /
// `tx.query.*`. Use the core builder (`db.select().from(...)`) instead.
//
// #13913: DB_AUTO_PREPARE=on passes an admission callback (db/autoPrepare.ts)
// that the patched drizzle adapter consults at execution, here and in every
// transaction and savepoint session it opens. Off (the default) calls
// drizzle exactly as before. This is the only drizzle instance given one: the
// audit-admin pool (auditAdminPool.ts) and the raw migration / extension
// clients never see it (autoPrepareScope.test.ts).
const autoPrepareAdmission = installProcessAutoPrepareAdmission(resolveAutoPrepareConfig());
const baseDb = autoPrepareAdmission.callback
  ? drizzle(client, { autoPrepare: autoPrepareAdmission.callback })
  : drizzle(client);
const dbContextStorage = new AsyncLocalStorage<typeof baseDb>();
// Parallel store holding the DbAccessContext METADATA (scope + allowlists) for
// the active request transaction. Kept separate from dbContextStorage (which
// resolves to the tx for query routing) so the tx-resolution hot path is
// untouched. Set/cleared in lockstep with dbContextStorage. Lets callers cheaply
// ask "does the active context already grant visibility to row X?" before
// deciding whether they must escalate to a system context (see
// getCurrentDbAccessContext + permissions.getUserPermissions).
const dbContextMetaStorage = new AsyncLocalStorage<DbAccessContext>();
// Work deferred until the OUTERMOST context's transaction has settled (see
// runAfterDbContextExit). One list per outermost context; joined inner
// contexts and savepoints share it.
type AfterContextExitTask = { label: string; run: () => unknown; commitOnly?: boolean };
const afterContextExitStorage = new AsyncLocalStorage<AfterContextExitTask[]>();
// The transaction of the OUTERMOST context, for work that joins it
// (joinHeldTransaction). `open` ends in the same turn in which COMMIT or
// ROLLBACK is decided, so nothing can be sent on the connection after it.
type HeldTransaction = { open: boolean; joined?: Set<Promise<unknown>> };
const heldTransactionStorage = new AsyncLocalStorage<HeldTransaction>();
// #8143. The pool permit of the OUTERMOST context in this async scope.
// Deliberately NOT exited by runOutsideDbContext: a context opened from inside
// runOutsideDbContext while this permit is still held is a NESTED acquisition
// (the #1105 escalation) and is served from the nested reserve. That includes
// fire-and-forget runOutsideDbContext work started while the parent permit is
// still held: it is queued ahead of top-level waiters and may take the reserve.
// That is a fairness cost only; the gate never grants more than its permits.
// A parent permit already released no longer counts. Prologue expiry
// handlers do NOT read this store from inside their timer callback (timer ALS
// propagation is not something to bet the abandon path on): each opener binds
// the slot into its handler synchronously, when the prologue starts.
const poolSlotStorage = new AsyncLocalStorage<PoolSlot>();

function getCurrentDb(): typeof baseDb {
  return dbContextStorage.getStore() ?? baseDb;
}

export type DbAccessScope = 'system' | 'partner' | 'organization';

export interface DbAccessContext {
  scope: DbAccessScope;
  orgId: string | null;
  accessibleOrgIds: string[] | null;
  /**
   * UUIDs of partners the caller can access. Undefined is treated as
   * "unset" — same behavior as the previous two-axis model: system scope
   * sees all partners, every other scope sees none. Populate this from
   * the JWT partnerId for partner-scope callers to enable RLS on
   * `partners` / `partner_users` to pass.
   */
  accessiblePartnerIds?: string[] | null;
  /**
   * The authenticated user's id, for the self-read branch of the
   * `users` RLS policy (so a user can always SELECT their own row even
   * when their caller scope doesn't otherwise grant access). Set from
   * `auth.user.id` in the middleware. Omit (or set to null) for non-
   * human callers (API keys, agents, system jobs).
   */
  userId?: string | null;
  /**
   * The caller's OWN partner id, used solely for read-visibility of
   * partner-wide catalog rows (org_id NULL, partner_id = this) via the
   * read-only branch of those tables' SELECT policy. This is NOT an access
   * grant — it does not widen partner-axis WRITE/admin access (that is
   * governed by `accessiblePartnerIds`). Set it for every caller scope
   * (including organization scope) to the caller's own partner. Omit (or
   * set to null) when no partner is in scope; the read branch simply won't
   * apply.
   */
  currentPartnerId?: string | null;
  /**
   * #6771. Org ids whose report HISTORY (definitions + run metadata) this
   * context may read even though they are not in `accessibleOrgIds` — an
   * active partner's own suspended/churned/offboarding/archived orgs. Written
   * as the `breeze.report_history_org_ids` GUC, which only the additive
   * `FOR SELECT` policies on `reports` / `report_runs` read, and only for a
   * PARTNER-scope context (`breeze_has_report_history_access`). It never
   * widens a write, never reaches any other table, and is NOT an org grant:
   * do not read it anywhere `accessibleOrgIds` is read.
   *
   * Undefined (the default everywhere) = none. Populated solely by
   * `authMiddleware` for the report-history GET routes
   * (`isReportHistoryReadRoute`) from `computeReportHistoryReach`; no other
   * code path may set it.
   */
  reportHistoryOrgIds?: readonly string[];
  /**
   * Short, low-cardinality name for the code path that opened this context,
   * e.g. `agentWs.heartbeat`. Purely diagnostic — it grants nothing and is
   * never sent to Postgres. Emitted as the `dbContextLabel` Sentry tag on the
   * #1105 held-connection warning so a recurring hold can be broken down by
   * source instead of arriving as one opaque bucket.
   *
   * Why this exists: BREEZE-A accumulated ~7k held-context warnings from the
   * agent WebSocket that were impossible to act on, because all 12 contexts
   * there funnel through ONE helper closure and every production frame minifies
   * to an anonymous arrow inside `onMessage`. The stack alone cannot tell
   * `heartbeat` from `command_result`. Set this wherever several distinct paths
   * share a context helper.
   *
   * When omitted, the warning falls back to a name derived from the opening
   * stack frame (#3218), which is adequate for the common case of one call site
   * per path — so an explicit label is only REQUIRED for the shared-closure
   * case above, where the derived name would collapse several paths into one.
   */
  label?: string;
}

export const SYSTEM_DB_ACCESS_CONTEXT: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
  // System scope already reads all rows via the scope short-circuit in the
  // policy helpers, so the own-partner read branch is irrelevant here.
  currentPartnerId: null,
};

function serializeAccessibleIds(scope: DbAccessScope, accessibleIds: string[] | null | undefined): string {
  // System scope always serializes to "*" regardless of whether the list
  // was provided. This keeps existing callers that only populated
  // accessibleOrgIds working as-is (system scope → system-wide access on
  // all axes) and matches the `breeze_accessible_*_ids()` helper shape.
  if (scope === 'system') {
    return '*';
  }

  if (accessibleIds === null || accessibleIds === undefined) {
    // Unset for a non-system scope means "no access" — the fail-closed
    // branch in the SQL helpers treats empty string as ARRAY[]::uuid[].
    return '';
  }

  if (accessibleIds.length === 0) {
    return '';
  }

  return accessibleIds.join(',');
}

// #1105 — held-context duration tripwire. withDbAccessContext sets the RLS
// GUCs with SET LOCAL, so it MUST hold an open transaction for the full
// duration of `fn` — pinning one pooled connection the whole time. If `fn`
// does slow NON-DB work (Redis/BullMQ enqueue, outbound HTTP, per-device
// loops) the connection sits idle-in-transaction; under a mass agent reconnect
// those connections are killed by idle_in_transaction_session_timeout and
// cascade into a pool-poisoning connection-exhaustion outage.
//
// This is a COARSE heuristic: it measures total time `fn` held the context,
// which it cannot distinguish from a legitimately slow DB query that keeps the
// connection busy (not idle). Both are worth knowing about, but the precise
// "slow non-DB work inside a context" signal comes from assertOutsideHeldDbContext
// once it is wired into the slow primitives (Phase 2). The default threshold is
// therefore set well above normal request latency to stay an outlier signal.
// Warn-only (prod-safe, mirroring the contextless-write guard, #1375); tune or
// disable via DB_CONTEXT_HELD_WARN_MS (0 disables).
function getHeldContextWarnMs(): number {
  const raw = Number.parseInt(process.env.DB_CONTEXT_HELD_WARN_MS ?? '', 10);
  if (!Number.isFinite(raw) || raw < 0) {
    return 2000;
  }
  return raw;
}

// The held-context warning marks a recurring CONDITION (a conn-hold bug), not N
// distinct errors. Capturing it to Sentry on EVERY occurrence floods the org's
// event quota: a single conn-hold worker produced 8.6k events in a week, which
// exhausted the budget and silently dropped ALL error reporting org-wide (the
// June 2026 Sentry blackout). Throttle the Sentry capture to at most once per
// scope per window so it still alerts/trends without flooding. `console.warn`
// stays unthrottled so logs remain complete. 0 disables the throttle (always
// capture). Tune via DB_CONTEXT_HELD_CAPTURE_THROTTLE_MS.
function getHeldContextCaptureThrottleMs(): number {
  const raw = Number.parseInt(process.env.DB_CONTEXT_HELD_CAPTURE_THROTTLE_MS ?? '', 10);
  if (!Number.isFinite(raw) || raw < 0) {
    return 5 * 60_000;
  }
  return raw;
}
const lastHeldContextCaptureAtByScope = new Map<string, number>();
export function __resetHeldContextCaptureThrottleForTests(): void {
  lastHeldContextCaptureAtByScope.clear();
}

/**
 * Per-scope throttle gate for the held-context Sentry capture. Returns true (and
 * records `now` as the scope's last-capture time) at most once per `throttleMs`
 * window per scope; `throttleMs === 0` disables throttling (always true). Pure
 * apart from the module-level last-seen map — exported for unit testing.
 */
export function shouldCaptureHeldContext(scope: string, now: number, throttleMs: number): boolean {
  if (throttleMs === 0) return true;
  const lastAt = lastHeldContextCaptureAtByScope.get(scope);
  if (lastAt === undefined || now - lastAt >= throttleMs) {
    lastHeldContextCaptureAtByScope.set(scope, now);
    return true;
  }
  return false;
}

// #3218 — the console warning must name the caller on its own. The `openedAt`
// stack was captured but only ever shipped to Sentry, so an operator reading
// droplet logs during an incident could not attribute a single hold. That is
// exactly when Sentry is least likely to have it: the hot error that causes the
// holds also saturates the DSN rate limit and drops the throttled hold captures.
// So we format ONE frame from the already-captured stack into the log line.
//
// Frames that name this module or its wrappers describe the emitter, not the
// caller, and node_modules / node-internal frames describe the runtime — both
// are skipped so the frame we print is the first APPLICATION frame.
const DB_CONTEXT_WRAPPER_FUNCTIONS = new Set([
  'withDbAccessContext',
  'withSystemDbAccessContext',
  'withResolvedDbAccessContext',
  'withArchivedOrgReadContext',
]);

export interface HeldContextOpenerFrame {
  /** Human-readable `path:line:col`, trimmed to a repo-relative path. */
  readonly location: string;
  /**
   * Low-cardinality `basename.fn` name derived from the frame, suitable for
   * Sentry grouping. Deliberately excludes line/column: those shift on every
   * unrelated edit, which would fork one issue into a new one per release.
   */
  readonly label: string | null;
}

// `at fn (loc)` | `at async fn (loc)` | `at loc`. Also handles V8's
// `at Object.foo [as bar] (loc)` — the bracketed alias stays inside `fn`.
const STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?(?:(.+?)\s+\((.+)\)|(.+))$/;

/**
 * Reduce a V8 function name to its bare identifier: drop the receiver prefix
 * (`Object.foo`), the `[as alias]` suffix, and the `new ` of a constructor
 * frame, any of which would otherwise leak into a grouping label.
 */
function stripFramePrefixes(fnName: string): string {
  return fnName
    .replace(/\s*\[as .+?\]$/, '')
    .replace(/^new\s+/, '')
    .split('.')
    .pop() ?? fnName;
}

function isNonApplicationFrame(location: string, fnName: string | null): boolean {
  if (location.includes('node_modules')) return true;
  // Node internals: `node:internal/...`, `internal/process/...`, `node:events`.
  if (location.startsWith('node:') || location.startsWith('internal/')) return true;
  // This module itself — the frame where `new Error()` was allocated. Matched on
  // the path so it also holds when the wrapper name is minified away in a build.
  // Backslashes are normalized first so a Windows dev path is excluded too.
  if (/(^|[/\\])db[/\\]index\.[cm]?[jt]s(:|$)/.test(location)) return true;
  // Name-based fallback. Deliberately redundant with the path test above: if
  // this file is ever split or renamed (the CLAUDE.md size guideline invites
  // exactly that), the path test stops matching and the emitter's own frame
  // would leak through as "the caller" — reproducing the BREEZE-9 bug this is
  // meant to prevent. The wrappers keep their names across such a move.
  return fnName !== null && DB_CONTEXT_WRAPPER_FUNCTIONS.has(stripFramePrefixes(fnName));
}

/**
 * Strip the machine-specific prefix so log lines stay short and comparable.
 * MUST run only AFTER a frame has been accepted as application code: it cuts
 * from the first `apps|packages|agent|scripts` segment found ANYWHERE, and
 * `scripts/` is a common directory inside third-party packages (undici,
 * react-native, chrome-launcher, …). Shortening first would hide the
 * `node_modules` prefix from the rejection test and promote a dependency's
 * frame to "the caller".
 */
function toRepoRelative(location: string): string {
  const match = /(?:^|\/)((?:apps|packages|agent|scripts)\/.+)$/.exec(location);
  return match?.[1] ?? location;
}

/**
 * Pick the first application frame out of a captured stack and describe it.
 * Returns null when the stack is absent or contains no application frame (e.g.
 * a context opened directly from a node-internal callback). Pure — exported for
 * unit testing.
 */
export function parseOpenerFrame(stack: string | undefined): HeldContextOpenerFrame | null {
  if (!stack) return null;

  for (const line of stack.split('\n')) {
    const match = STACK_FRAME_RE.exec(line);
    if (!match) continue;

    const fnName = match[1] ?? null;
    const rawLocation = match[2] ?? match[3];
    if (!rawLocation) continue;

    // Reject against the FULL path (see toRepoRelative), then shorten.
    const fullLocation = rawLocation.trim().replace(/^file:\/\//, '');
    if (isNonApplicationFrame(fullLocation, fnName)) continue;
    const location = toRepoRelative(fullLocation);

    // `apps/api/src/routes/devices.ts:42:10` → `devices`.
    const file = /([^/\\]+?)\.[cm]?[jt]sx?(?::\d+)*$/.exec(location)?.[1] ?? null;
    const fn = fnName ? stripFramePrefixes(fnName) || null : null;
    const label = file && fn ? `${file}.${fn}` : (file ?? fn);

    return { location, label };
  }

  return null;
}

/**
 * Compose the #1105 hold warning. Split out from the emitter so the exact text
 * that reaches the console — the thing #3218 is about — is unit-testable
 * without a live pool.
 *
 * Deliberately returns TWO strings. `message` is the Sentry-facing text and
 * carries only the low-cardinality label; `consoleLine` adds the precise
 * `file:line`. Sentry groups by message text, so a line number in `message`
 * would fork one issue into a new one on every unrelated edit above the call
 * site. The console has no such constraint and is where precision is needed.
 */
export function formatHeldContextWarning(input: {
  scope: DbAccessScope;
  label?: string | null;
  openerFrame: HeldContextOpenerFrame | null;
  heldMs: number;
  warnMs: number;
}): { message: string; consoleLine: string; tags: Record<string, string> } {
  const { scope, label: explicitLabel, openerFrame, heldMs, warnMs } = input;

  // The label goes in the MESSAGE, not just the tag: Sentry groups by message,
  // so including it splits one bucket into per-source issues that can be
  // resolved independently. An explicit label wins — it is curated and can
  // separate paths that share one helper closure (the agent-WS case). Otherwise
  // fall back to the opening frame so unlabelled callers, which are most of
  // them, still group per source instead of arriving as one opaque bucket. This
  // is a one-time regrouping for previously-unlabelled callers, by design.
  // Normalize ONCE, and gate both the message and the tag on the same value. A
  // blank label must fall through to the derived one rather than winning and
  // then rendering as nothing: `label: string` accepts '' at the call sites that
  // treat the label as REQUIRED precisely to stop a shared closure collapsing
  // into one anonymous bucket (agentWs, the ~7k-event BREEZE-A incident). With a
  // bare `??` an empty string would silently defeat that safeguard AND suppress
  // the fallback — strictly worse than passing no label at all.
  const normalizedExplicit = explicitLabel?.trim() ? explicitLabel.trim() : null;
  const label = normalizedExplicit ?? openerFrame?.label ?? null;
  const labelPart = label ? ` [${label}]` : '';
  const message =
    `withDbAccessContext (scope=${scope})${labelPart} held a pooled connection in an open `
    + `transaction for ${heldMs}ms (>= ${warnMs}ms) — long enough that it likely did slow `
    + `non-DB work (Redis/HTTP/loops) or a slow query inside the context. If the former, `
    + `move it after the context closes or wrap it in runOutsideDbContext (#1105).`;

  // `dbContextLabel` stays EXPLICIT-only so existing Sentry queries and
  // dashboards keep their meaning; the derived name gets its own tag rather
  // than silently widening that one.
  const tags: Record<string, string> = {};
  if (normalizedExplicit) tags.dbContextLabel = normalizedExplicit;
  if (openerFrame?.label) tags.dbContextOpener = openerFrame.label;

  return {
    message,
    consoleLine: openerFrame ? `${message} Opened at ${openerFrame.location}.` : message,
    tags,
  };
}

/**
 * Anything with drizzle's `.execute(sql`…`)` shape — the module-scope `db`, a
 * `db.transaction` handle, or the resolved `getCurrentDb()`. Lets the GUC
 * writer below be shared by every context opener instead of each one keeping
 * its own copy of the `set_config` prologue.
 */
interface GucExecutor {
  execute: (query: SQL) => Promise<unknown>;
}

/**
 * Write the seven `breeze.*` RLS GUCs (ONE statement, #8052) for `context` onto the CURRENT transaction
 * (`set_config(..., true)` == SET LOCAL, so they unwind with it).
 *
 * Single source of truth for the GUC contract: `withDbAccessContext`,
 * `withResolvedDbAccessContext` and `withArchivedOrgReadContext` all call this,
 * so a new context opener cannot silently ship a partial context — the exact
 * failure mode that turns "RLS denies" into "RLS returns zero rows".
 *
 * `statementTimeoutMs` (positive integer only) adds a transaction-local
 * `statement_timeout` to the same statement. Only the openers of a new
 * top-level transaction (`withDbAccessContext`, `withArchivedOrgReadContext`)
 * pass it, resolved by `effectiveStatementTimeoutMs`; this function never
 * looks up a default itself.
 */
async function applyAccessContextGucs(
  executor: GucExecutor,
  context: DbAccessContext,
  deadline?: PrologueDeadline,
  statementTimeoutMs?: number,
  idleInTransactionTimeoutMs?: number,
): Promise<void> {
  const serializedOrgIds = serializeAccessibleIds(context.scope, context.accessibleOrgIds);
  const serializedPartnerIds = serializeAccessibleIds(context.scope, context.accessiblePartnerIds);
  const serializedUserId = context.userId ?? '';
  // #6771: only a partner-scope context can carry report-history ids (the SQL
  // helper re-checks the scope). Written on EVERY context — as '' when unset —
  // so an opener that re-applies GUCs onto an ambient transaction
  // (`withResolvedDbAccessContext`) can never inherit a previous context's ids.
  const serializedReportHistoryOrgIds =
    context.scope === 'partner' && context.reportHistoryOrgIds && context.reportHistoryOrgIds.length > 0
      ? context.reportHistoryOrgIds.join(',')
      : '';

  // ONE statement for all seven GUCs (#8052); this used to be six sequential
  // round trips per transaction. All seven `set_config` calls sit in one target
  // list, so either all seven land or the statement errors and the transaction
  // aborts; there is no partially-applied context to observe.
  //
  // The text MUST keep starting with `select set_config('breeze.` — that is the
  // prefix the #6048/#6348 wedged-backend reclaimer matches on
  // (`WEDGED_BACKEND_PROLOGUE_QUERY_PREFIX` in wedgedBackends.ts).
  //
  // `deadline.throwIfAborted()` on BOTH sides of the round trip. `Promise.race`
  // does not cancel its loser (#6048): once the budget has expired the caller
  // has already been given a typed error and the connection is being reclaimed,
  // so a statement that finally resolved late must not let the opener carry on
  // onto a connection that is being torn down — or worse, has already been
  // recycled to a different tenant's request.
  const statement = sql`select set_config('breeze.scope', ${context.scope}, true), set_config('breeze.org_id', ${context.orgId ?? ''}, true), set_config('breeze.accessible_org_ids', ${serializedOrgIds}, true), set_config('breeze.accessible_partner_ids', ${serializedPartnerIds}, true), set_config('breeze.user_id', ${serializedUserId}, true), set_config('breeze.current_partner_id', ${context.currentPartnerId ?? ''}, true), set_config('breeze.report_history_org_ids', ${serializedReportHistoryOrgIds}, true)`;
  // The per-statement limit for a request transaction rides in the SAME
  // statement, so it costs no extra round trip and the text keeps its prefix.
  // Transaction-local like the GUCs, so it never outlives this transaction on
  // the pooled connection. Only the opener of a new top-level transaction
  // passes it; openers that re-apply GUCs mid-transaction never do.
  if (statementTimeoutMs !== undefined && Number.isInteger(statementTimeoutMs) && statementTimeoutMs > 0) {
    statement.append(sql`, set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`);
  }
  // #14533: only the readiness probe passes it. The server ends a session left
  // idle inside this transaction (a client that stalled between statements),
  // so the probe's connection cannot stay open past its bound on a live server.
  if (idleInTransactionTimeoutMs !== undefined && Number.isInteger(idleInTransactionTimeoutMs) && idleInTransactionTimeoutMs > 0) {
    statement.append(sql`, set_config('idle_in_transaction_session_timeout', ${String(idleInTransactionTimeoutMs)}, true)`);
  }

  deadline?.throwIfAborted();
  await executor.execute(statement);
  deadline?.throwIfAborted();
}

/**
 * Label for the #6048 prologue deadline. Low cardinality by construction: the
 * opener's name plus the context scope, never an org/device id.
 */
function prologueLabel(opener: string, context: DbAccessContext): string {
  return context.label ? `${opener}(${context.label})` : `${opener}(scope=${context.scope})`;
}

/**
 * Prologue expiry (#6048, re-scoped by #8143). Works for BOTH prologue sites:
 * the opener's own (runInPoolSlot binds its permit) and the narrowing prologue
 * of withResolvedDbAccessContext (same connection, same permit, bound by
 * withContextPrologueDeadline when the prologue starts). Abandoning the permit
 * releases the outermost caller at once through `slot.abandonment` and makes
 * COMMIT impossible. No reclaim pass is requested
 * here: the set_config cannot be old enough yet. The scheduler asks if the
 * permit is still held one prologue budget + 1 s later; its outcome reporting
 * (log + throttled Sentry on failure) lives in abandonedSlotReclaim.ts.
 */
function onPrologueDeadlineExpired(expiry: PrologueDeadlineExpiry, slot: PoolSlot | undefined): void {
  console.warn(
    `[db-prologue-deadline] RLS GUC prologue for ${expiry.contextLabel} exceeded ${expiry.timeoutMs}ms `
      + `(elapsed ${expiry.elapsedMs}ms, timer ${expiry.timer}). The transaction is abandoned and will roll back; `
      + 'its pool permit returns when it settles. '
      + (expiry.timer === 'late' ? 'The timer fired late, so the event loop was stalled (#3022). ' : '')
      + 'A permit still held one more prologue budget plus ~1 s later triggers a wedged-backend reclaim pass (#6048, #8143).',
  );
  // No permit: a prologue outside any gated opener (the test-only context entry).
  if (!slot) return;
  slot.abandon(new DbAccessContextPrologueTimeoutError(expiry));
  // Synchronous on purpose: the scheduler stamps abandonedAt at track time.
  abandonedSlotReclaimScheduler.track(slot, expiry.timeoutMs);
}

/**
 * Every OUTERMOST opener that checks a connection out goes through here.
 *
 *   1. #8229's acquire clock starts. Inside it, take a pool permit; if the
 *      budget expires first, `acquisition.signal` removes us from the gate
 *      queue, so the request never reaches the driver (#8143).
 *   2. The transaction callback calls `acquisition.acquired()` first, which
 *      starts the prologue clock (#8229) and refuses a late connection.
 *   3. The permit is released when the UNDERLYING transaction settles, never
 *      when the caller is answered.
 *   4. The caller is answered from a race of the transaction against the
 *      permit's abandonment, so any prologue on this connection, including the
 *      narrowing one in withResolvedDbAccessContext, releases the caller.
 *   5. runAfterDbContextExit work starts when the transaction has settled.
 */
/**
 * Per-opener settings, used only by withReadinessProbeDbContext (#14533).
 * `onSettled` is called once, when this opener holds and waits for nothing:
 * its permit was released (the underlying transaction settled), or it gave up
 * without one.
 */
interface PoolSlotOptions {
  acquireTimeoutMs?: number;
  /** Called synchronously when the opener starts: from here on, `onSettled` is owed. */
  onEntered?: () => void;
  onSettled?: () => void;
  /**
   * A hard bound on the whole opener, from its start: acquisition, BEGIN, the
   * prologue, the caller's work and COMMIT. When it passes and the transaction
   * has not settled, the caller is answered with ReadinessProbeDeadlineError,
   * `onDeadline` runs (it may end the backend) and the permit is released at
   * once, whether or not the driver has let go of the connection; `onSettled`
   * follows. The one exception to "released when the transaction settles".
   */
  deadlineMs?: number;
  onDeadline?: () => void;
  /** Transaction-local `idle_in_transaction_session_timeout`, set in the prologue. */
  idleInTransactionTimeoutMs?: number;
  /**
   * Called once, when the UNDERLYING transaction settled (the driver let go of
   * its connection), even after `deadlineMs` released the permit first.
   */
  onTransactionEnded?: () => void;
}

function runInPoolSlot<T>(
  opener: string,
  context: DbAccessContext,
  open: (acquisition: PoolAcquisition, slot: PoolSlot, transactionScope: TransactionScope) => Promise<T>,
  slotOptions: PoolSlotOptions = {},
): Promise<T> {
  const label = prologueLabel(opener, context);
  slotOptions.onEntered?.();
  let settled = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    slotOptions.onSettled?.();
  };
  const parent = poolSlotStorage.getStore();
  const nested = parent !== undefined && !parent.released;
  // #8840: a nested acquisition is charged to its PARENT's lane, so an agent
  // request's escalation can never reach the interactive reserve through a
  // store opened beneath it. Top level: the request's lane (no store, or a
  // settled interactive store, is background).
  const laneStore = nested ? undefined : getPoolLaneStore();
  const lane = nested ? parent.lane : effectivePoolLane(laneStore);
  const unauthenticated = lane === 'interactive' && laneStore?.unauthenticated === true;
  // Bound before the prologue clock can start (acquired() runs inside `open`).
  let boundSlot: PoolSlot | undefined;
  const opened = withAcquireAndPrologueDeadline(
    label,
    async (acquisition) => {
      const slot = await requestPoolAdmission.acquire(label, {
        nested,
        parent: nested ? parent : undefined,
        lane,
        unauthenticated,
        laneOwner: laneStore,
        signal: acquisition.signal,
      });
      boundSlot = slot;
      if (acquisition.signal.aborted) {
        // Granted in the same turn the acquire budget expired: the caller has
        // already been rejected, so hand the permit straight back rather than
        // spend a connection on BEGIN + ROLLBACK for nobody.
        slot.release('rejected');
        settle();
        throw new DbPoolAcquireAbortedError(label);
      }
      const pending: AfterContextExitTask[] = [];
      const transactionScope = createTransactionScope();
      // Deferred work held by an abandoned transaction runs only when it
      // settles, which may be much later (or never, with reclaim disabled).
      // Name it once, at abandonment, so a missing side effect is traceable.
      // The audit entries it remembers are corrected only then, too (#14783).
      slot.abandonment.catch(() => {
        if (pending.length > 0) {
          console.warn(
            `[db-pool-admission] ${label} was abandoned holding ${pending.length} after-exit task(s) `
              + `[${pending.map((task) => task.label).join(', ')}]; they run only when its transaction settles (#8143).`,
          );
        }
        if (transactionScope.remembered > 0) {
          console.warn(
            `[db-pool-admission] ${label} was abandoned with ${transactionScope.remembered} audit entr(ies) recorded `
              + 'during it; they are corrected only when its transaction settles (#14783).',
          );
        }
      });
      let transaction: Promise<T>;
      try {
        transaction = afterContextExitStorage.run(pending, () =>
          poolSlotStorage.run(slot, () =>
            runInScope(transactionScope, () => open(acquisition, slot, transactionScope))),
        );
      } catch (err) {
        slot.release(classifyPoolSlotSettlement(err));
        settle();
        throw err;
      }
      // Exactly one release, when the UNDERLYING transaction settles: commit,
      // rollback, a late connection refused with DbPoolAcquireAbortedError, or
      // a connection closed by the reclaimer. Deferred work starts after it.
      // #7277: `commitOnly` tasks run only when the transaction COMMITTED.
      let committed = false;
      let end: 'committed' | NotSaved = 'committed';
      void transaction
        .then(
          () => {
            committed = true;
            slot.release('resolved');
          },
          (err: unknown) => {
            // The permit first: nothing that follows may keep it.
            slot.release(classifyPoolSlotSettlement(err));
            end = classifyNotCommitted(transactionScope.commitReached, err);
          },
        )
        // One hop, not two (#14533 round 5): the readiness hook runs in the
        // same callback as settle, so deferred work below starts on the same
        // microtask it always did. A separate `.finally` for the hook delayed
        // every after-commit task by one tick, and a caller that purged a key
        // right after its context returned then lost the race to the task's
        // write (the blind helper-settings cache write landed after the purge).
        .finally(() => {
          try {
            slotOptions.onTransactionEnded?.();
          } finally {
            settle();
          }
        })
        .finally(() => {
          dbContextMemos.set(pending, null);
          transactionScope.state = 'settled';
          for (const task of pending.splice(0)) {
            if (task.commitOnly && !committed) continue;
            startAfterContextExitTask(task);
          }
          // #14783. After the deferred work, so that starts no later than before.
          const { onEnd } = transactionScope;
          transactionScope.onEnd = undefined; // releases what it remembered
          const run = onEnd?.(end);
          if (run) startAfterContextExitTask({ label: 'audit.corrections', run });
        })
        // Terminal: nobody awaits this chain, so a throw from release/drain or
        // a task start must be logged here, never become an unhandled rejection.
        .catch((err: unknown) => {
          console.error(`[db-pool-admission] settle path for ${label} threw (#8143):`, err);
        });
      return Promise.race([transaction, slot.abandonment]);
    },
    {
      onExpired: (expiry) => onPrologueDeadlineExpired(expiry, boundSlot),
      onAcquireExpired: (expiry) => {
        // A permit already GRANTED whose BEGIN is still queued (or hung) in the
        // driver is genuinely held: mark it abandoned so in_use, abandoned and
        // effective_permits (and the alert) show it until the transaction
        // settles. When the late connection arrives, acquired() refuses it with
        // DbPoolAcquireAbortedError, the driver rolls back and the permit
        // returns once. NOT tracked for wedged-backend reclaim: the reclaimer's
        // predicate only matches the set_config prologue, so it can never clear
        // a hung BEGIN. The caller still sees DbPoolAcquireTimeoutError: the
        // acquire race rejects first, and the abandon reason is the same type.
        const slot = boundSlot;
        const granted = slot !== undefined && !slot.released;
        if (granted) slot.abandon(new DbPoolAcquireTimeoutError(expiry));
        onPoolAcquireExpired(expiry, granted);
      },
      ...(slotOptions.acquireTimeoutMs !== undefined ? { acquireTimeoutMs: slotOptions.acquireTimeoutMs } : {}),
    },
  );
  // Gave up before a permit was granted: nothing is held or waited for. With a
  // permit, the release path above settles once the transaction has.
  if (slotOptions.onSettled) opened.catch(() => { if (boundSlot === undefined) settle(); });
  const deadlineMs = slotOptions.deadlineMs;
  if (deadlineMs !== undefined && !settled) {
    deadlineTimer = setTimeout(() => {
      if (settled) return;
      const slot = boundSlot;
      if (slot !== undefined && !slot.released) {
        const reason = new ReadinessProbeDeadlineError(label, deadlineMs);
        console.warn(`[db-pool-admission] ${reason.message}`);
        // The caller is answered now and COMMIT becomes impossible.
        slot.abandon(reason);
        try {
          slotOptions.onDeadline?.();
        } catch (err) {
          console.error(`[db-pool-admission] deadline handler for ${label} threw:`, err);
        }
        // The driver may still hold the connection (a hung BEGIN or COMMIT on
        // a socket that does not answer). The permit returns anyway; the later
        // settle of that transaction finds it released (release is idempotent).
        slot.release('connection-closed');
      }
      settle();
    }, deadlineMs);
    deadlineTimer.unref?.();
  }
  return opened;
}

/**
 * #8229 — throttle window for the pool-saturation warning. Saturation times out
 * many requests at once, so the warning is logged at most once per window and
 * reports how many expiries it folded in. Sentry still sees every caller's
 * typed error through normal error handling; this line exists so saturation is
 * visible even where a caller swallows it.
 */
const POOL_ACQUIRE_WARN_WINDOW_MS = 60_000;
let poolAcquireWarnedAt: number | null = null;
let poolAcquireSuppressed = 0;

function onPoolAcquireExpired(expiry: PrologueDeadlineExpiry, permitGranted: boolean): void {
  const nowMs = Date.now();
  if (poolAcquireWarnedAt !== null && nowMs - poolAcquireWarnedAt < POOL_ACQUIRE_WARN_WINDOW_MS) {
    poolAcquireSuppressed += 1;
    return;
  }
  const folded = poolAcquireSuppressed;
  poolAcquireWarnedAt = nowMs;
  poolAcquireSuppressed = 0;
  console.warn(
    `[db-pool-acquire] ${expiry.contextLabel} waited ${expiry.elapsedMs}ms for a pooled connection `
      + `(budget ${expiry.timeoutMs}ms, timer ${expiry.timer}) and gave up`
      + (folded > 0 ? `; ${folded} more such timeout(s) since the last warning` : '')
      + (permitGranted
        ? '. Its pool permit was already granted (BEGIN still queued in the driver), so the permit is marked '
          + 'abandoned and returns when that transaction settles; no reclamation requested (#8229, #8143).'
        : '. The pool is saturated or the event loop is starved — no reclamation requested, nothing '
          + 'is wedged (#8229).'),
  );
}

/**
 * Run a prologue on a connection the caller ALREADY holds under the #6048
 * prologue deadline, with the shared expiry reporting. Thin on purpose: every
 * opener must get the SAME bound, and a new one that forgets it would
 * reintroduce the leak.
 */
function withContextPrologueDeadline<T>(
  opener: string,
  context: DbAccessContext,
  work: (deadline: PrologueDeadline) => Promise<T>,
): Promise<T> {
  // The permit of the transaction this prologue runs on, read NOW (we are
  // inside its callback), so its expiry abandons that transaction (#8143).
  const slot = poolSlotStorage.getStore();
  return withPrologueDeadline(prologueLabel(opener, context), work, {
    onExpired: (expiry) => onPrologueDeadlineExpired(expiry, slot),
  });
}

/**
 * #1105 hold tripwire, extracted so every context opener that pins a pooled
 * connection reports the same way. Never throws: it exists to SURFACE problems
 * and must not become one (it runs from a `finally`, where a throw would mask
 * `fn`'s real return value or error).
 */
function reportHeldContextIfNeeded(input: {
  scope: DbAccessScope;
  label?: string;
  opener: Error | undefined;
  startedAt: number;
  warnMs: number;
}): void {
  try {
    if (input.warnMs <= 0) return;
    const heldMs = Date.now() - input.startedAt;
    if (heldMs < input.warnMs) return;

    // Formatting the stack costs a `.stack` access, so it happens here —
    // only once a hold has actually breached the threshold (#3218).
    const openerFrame = parseOpenerFrame(input.opener?.stack);
    const { message, consoleLine, tags } = formatHeldContextWarning({
      scope: input.scope,
      label: input.label,
      openerFrame,
      heldMs,
      warnMs: input.warnMs,
    });
    console.warn(consoleLine);
    // Throttle the Sentry capture per scope (see getHeldContextCaptureThrottleMs)
    // so a recurring conn-hold can't flood the org's event quota.
    if (shouldCaptureHeldContext(input.scope, Date.now(), getHeldContextCaptureThrottleMs())) {
      captureMessage(message, {
        eventCode: 'db_context_held_too_long',
        tags: Object.keys(tags).length > 0 ? tags : undefined,
      });
    }
  } catch (instrumentationError) {
    // Detection instrumentation must never alter fn's real result/error, so
    // this stays broad. But it must not swallow itself into total silence
    // either: #3218 exists because this warning was unattributable, and a
    // future slip in the frame parsing above would otherwise make the whole
    // warning vanish with no trace at all. Leave a breadcrumb, and guard
    // even that — a throw from the reporter would defeat the purpose.
    try {
      console.warn('[db-context-hold-warning] instrumentation failed:', instrumentationError);
    } catch {
      // Truly last resort: console itself is unusable. Preserve fn's outcome.
    }
  }
}

function reportAfterContextExitFailure(label: string, err: unknown): void {
  console.warn(`[db] work deferred until after the transaction failed: ${label}`, {
    error: err instanceof Error ? err.message : String(err),
  });
}

function startAfterContextExitTask(task: AfterContextExitTask): void {
  runOutsideDbContext(() => {
    try {
      // Deferred work is not part of the request's response, so it does not
      // carry the request statement budget (immediate, post-commit and
      // post-rollback starts alike). Only the budget store is exited here: the
      // pool-slot store keeps its live-parent behaviour.
      Promise.resolve(runDetachedFromRequest(() => task.run()))
        .catch((err: unknown) => reportAfterContextExitFailure(task.label, err));
    } catch (err) {
      reportAfterContextExitFailure(task.label, err);
    }
  });
}

/**
 * Run `work` once the current DB access context's transaction has settled —
 * committed or rolled back — and outside any context. Use it for queue/Redis
 * or network round trips that a request or heartbeat transaction must not
 * wait on while it holds its pooled connection (#1105): the transaction ends
 * first, then the work starts.
 *
 * Fire-and-forget: the caller never waits for `work` and never sees its
 * failure, which is logged with `label`. Work registered inside a joined inner
 * context or a savepoint waits for the OUTERMOST context. With no context
 * held, `work` starts immediately. `work` also runs when the transaction rolls
 * back, so it must be safe to run either way (e.g. an idempotent queue
 * request).
 *
 * "Settled" means the UNDERLYING transaction, not the caller's answer (#8143).
 * When a prologue expiry abandons a wedged transaction, its caller is released
 * at once but `work` waits until that transaction actually ends. Usually the
 * late statement completes and the transaction rolls back on its own;
 * otherwise the wedged-backend reclaim closes the connection. If the
 * connection is truly wedged and the reclaim is disabled or keeps being
 * declined, the transaction never settles and `work` never runs (the held
 * task labels are logged when the transaction is abandoned).
 */
export function runAfterDbContextExit(label: string, work: () => unknown): void {
  deferAfterContextExit({ label, run: work });
}

/**
 * Like {@link runAfterDbContextExit}, but `work` runs ONLY if the outermost
 * transaction COMMITTED — a rollback silently drops it (#7277). Use it to
 * publish an event that announces a state change: a subscriber must never be
 * told about a row that was rolled back. Everything else (fire-and-forget,
 * outside any context, runs immediately with no context held) is identical.
 *
 * Caveat: a savepoint that rolls back inside a transaction that still commits
 * does NOT drop work registered inside that savepoint; register after the
 * state change is final, or open it with {@link withDbTransactionAndItsCommitWork}.
 */
export function runAfterDbContextCommit(label: string, work: () => unknown): void {
  deferAfterContextExit({ label, run: work, commitOnly: true });
}

function deferAfterContextExit(task: AfterContextExitTask): void {
  const pending = dbContextStorage.getStore() ? afterContextExitStorage.getStore() : undefined;
  if (pending) {
    pending.push(task);
    return;
  }
  if (dbContextStorage.getStore()) {
    // A context without a deferral list (the test-only context entry): start
    // on the next turn, outside it.
    setImmediate(() => startAfterContextExitTask(task));
    return;
  }
  startAfterContextExitTask(task);
}

/**
 * An explicit isolation level forces a NEW top-level transaction, because
 * Drizzle savepoints ignore isolation options. That takes a SECOND pooled
 * connection, so it must never be opened while this request already holds one:
 * at concurrency >= pool size every request would hold connection #1 while
 * waiting for connection #2 and the pool deadlocks (#1105, #2417). The calling
 * route must be listed in SELF_MANAGED_DB_CONTEXT_ROUTES so it carries no
 * ambient context. Exported for the regression test.
 */
export function assertIsolationNotNested(contextHeld: boolean): void {
  if (!contextHeld) return;
  throw new Error(
    'withDbAccessContext: an isolationLevel opens a second pooled connection and a DB context is already held — '
    + 'add this route to SELF_MANAGED_DB_CONTEXT_ROUTES instead of nesting transactions',
  );
}

export interface DbAccessContextOptions {
  /** Opens a new top-level transaction at this isolation level; refused while a context is held. */
  isolationLevel?: 'repeatable read' | 'serializable';
  /**
   * Transaction-local `statement_timeout` (ms) for a NEW top-level transaction,
   * set in the RLS prologue statement. A statement that runs longer is
   * cancelled by Postgres (57014). Ignored unless it is a positive integer, and
   * ignored entirely when a context is already held: the call then joins that
   * context and keeps whatever limit it has.
   *
   * When omitted, a new non-system transaction opened inside a user-facing
   * request takes the request's default limit (`./requestStatementBudget`).
   * An explicit value, `0` included, replaces that default.
   */
  statementTimeoutMs?: number;
}

/**
 * The limit a NEW top-level transaction opens with: the caller's explicit
 * `statementTimeoutMs` if given (`0` included), otherwise, for a non-system
 * context, the default limit of the user-facing request this runs in (none
 * outside one). System-scope transactions are exempt from that default.
 *
 * Only the openers of a fresh transaction call this, never
 * `applyAccessContextGucs`, which also re-applies GUCs mid-transaction
 * (narrowing, scope restoration) where no limit may be added.
 */
function effectiveStatementTimeoutMs(context: DbAccessContext, explicitMs: number | undefined): number | undefined {
  if (explicitMs !== undefined) return explicitMs;
  return context.scope !== 'system' ? getRequestStatementBudgetMs() : undefined;
}

/**
 * Runs `fn` in a transaction carrying `context`'s RLS GUCs. When a DB context
 * is already held, `fn` runs in it and `options.statementTimeoutMs` is ignored
 * (`options.isolationLevel` is refused instead; see assertIsolationNotNested).
 * A new non-system transaction opened inside a user-facing request carries
 * that request's default per-statement limit unless `options` gives one.
 */
export async function withDbAccessContext<T>(
  context: DbAccessContext,
  fn: () => Promise<T>,
  options?: DbAccessContextOptions,
): Promise<T> {
  return openDbAccessContext(context, fn, options);
}

async function openDbAccessContext<T>(
  context: DbAccessContext,
  fn: () => Promise<T>,
  options: DbAccessContextOptions | undefined,
  slotOptions?: PoolSlotOptions,
): Promise<T> {
  // An explicit isolation level requires a new top-level transaction: Drizzle
  // savepoints ignore isolation options, and our GUC SELECTs already took a
  // snapshot. Keep the ambient caller's permissions even on this new connection.
  // This transaction is independent of any outer writes; callers must pass all writes through it.
  const isolationLevel = options?.isolationLevel;
  if (isolationLevel) {
    assertIsolationNotNested(!!dbContextStorage.getStore());
    context = dbContextMetaStorage.getStore() ?? context;
  }
  if (dbContextStorage.getStore()) {
    return fn();
  }
  const statementTimeoutMs = effectiveStatementTimeoutMs(context, options?.statementTimeoutMs);

  const warnMs = getHeldContextWarnMs();
  // Capture the OPENER's stack HERE — at function entry, before any await and
  // before the transaction callback — so the caller's frame is genuinely live
  // on the synchronous stack.
  //
  // This used to be allocated inside the transaction callback, after the
  // prologue's `await tx.execute(...)` hops (six at the time). That only ever
  // worked via V8's async-stack reconstruction, which links a frame ONLY at a real `await`: a caller doing
  // `return withSystemDbAccessContext(...)` (a bare return, no await — 66 call
  // sites in this repo, including most BullMQ job workers) was dropped from the
  // trace entirely. Those degraded to an unattributed warning, or worse, named
  // the next function out and misidentified the culprit. Allocating at entry is
  // idiom-independent: the caller's frame is on the stack at call time no matter
  // how it invoked us.
  //
  // Cost is unchanged: `new Error()` captures the structured trace but V8 only
  // formats it on first `.stack` access, which happens ONLY when a hold actually
  // breaches the threshold. The hot path pays one small allocation, not stack
  // serialization, and only when the tripwire is armed at all.
  const opener = warnMs > 0 ? new Error('withDbAccessContext opened here') : undefined;

  return runInPoolSlot('withDbAccessContext', context, (acquisition, slot, transactionScope) =>
    baseDb.transaction(async (tx) => {
      // FIRST, before any statement: the pool has handed us a connection, so
      // the prologue clock starts here, not at call time (#8229). Throws — and
      // so releases the connection — if the acquire budget already expired.
      const deadline = acquisition.acquired();
      await applyAccessContextGucs(
        tx as unknown as GucExecutor, context, deadline, statementTimeoutMs, slotOptions?.idleInTransactionTimeoutMs);
      // Disarmed the instant the prologue lands: `fn` below is the caller's own
      // work and must never be bounded by the prologue budget (#6048). A context
      // held too long is a different fault, already reported by the #1105
      // tripwire underneath.
      deadline.disarm();
      // #13611: a new top-level transaction is open (a joined context returned
      // earlier). Synchronous and non-throwing.
      countDbContext(context.label, context.scope);

      // Timed from HERE, not from function entry: the hold being measured is the
      // one on a pooled connection, which only starts once the transaction owns
      // one. Time spent waiting for the pool is a different problem.
      const startedAt = warnMs > 0 ? Date.now() : 0;
      const held: HeldTransaction = { open: true };
      try {
        const result = await dbContextStorage.run(tx as unknown as typeof baseDb, () =>
          dbContextMetaStorage.run(context, () => heldTransactionStorage.run(held, fn)),
        );
        // Joined work is part of this transaction: it ends before the COMMIT.
        while (held.joined?.size) await Promise.all(held.joined);
        // #8143: an abandoned transaction must never COMMIT. Its caller already
        // has a typed error; a caller that swallowed an inner timeout and
        // returned normally would otherwise commit work nobody is waiting for,
        // on a connection whose RLS context may not be the one it believes.
        slot.throwIfAbandoned();
        transactionScope.commitReached = true;
        return result;
      } finally {
        held.open = false;
        reportHeldContextIfNeeded({
          scope: context.scope,
          label: context.label,
          opener,
          startedAt,
          warnMs,
        });
      }
    }, isolationLevel ? { isolationLevel } : undefined),
    slotOptions,
  );
}

/**
 * `withDbAccessContext` with the default per-statement limit for user-facing
 * requests (`DB_REQUEST_STATEMENT_TIMEOUT_MS`, default 60 s, `0` = off), so a
 * request statement that runs longer than the limit is cancelled and cannot
 * hold a pooled connection indefinitely.
 *
 * For the middlewares that wrap a whole user-facing request in one
 * transaction: web app sessions, API keys, OAuth and MCP connections, partner
 * service principals, the client AI, the Office add-ins and the customer
 * portal (the partner API's read requests use
 * `withResolvedRequestDbAccessContext`). Background jobs, device
 * check-ins and `withSystemDbAccessContext` are deliberately not bounded by
 * it. Transactions a request opens for itself carry the same limit through the
 * request statement budget (`./requestStatementBudget`), which the same
 * middlewares enter. A route that needs a longer limit for one statement can raise it locally
 * with `set_config('statement_timeout', …, true)` inside its transaction.
 * Joining an already-held context leaves that context's limit as it is.
 */
export function withRequestDbAccessContext<T>(context: DbAccessContext, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(context, fn, { statementTimeoutMs: getDbRequestStatementTimeoutMs() });
}

/**
 * The shared system context, optionally carrying a diagnostic `label`.
 *
 * Exported as its own function so the blank-label rule has ONE home and a unit
 * test can pin it: a whitespace-only label must fall through to the shared
 * constant rather than being stored, because `formatHeldContextWarning` treats
 * a blank explicit label as "unlabelled" and would then suppress neither the
 * tag nor the derived fallback consistently. Returns the shared frozen-by-
 * convention constant when there is no label, so the common case allocates
 * nothing.
 */
export function systemDbAccessContext(label?: string): DbAccessContext {
  const normalized = label?.trim();
  return normalized ? { ...SYSTEM_DB_ACCESS_CONTEXT, label: normalized } : SYSTEM_DB_ACCESS_CONTEXT;
}

/**
 * Open (or join) a system-scoped RLS context.
 *
 * `label` is the optional #3218/#4276 diagnostic name for the code path opening
 * this context — e.g. `metricRollups.scanOrgs`. It grants nothing and never
 * reaches Postgres; it only names the context in the #1105 held-connection
 * warning (message text + `dbContextLabel` tag). Pass one whenever the opener
 * is an anonymous arrow, which is every BullMQ worker handler: under the tsup
 * single-file bundle `parseOpenerFrame` collapses all of them to a bare
 * `index`, so without a label the hold arrives in Sentry unattributed.
 *
 * Keep labels low-cardinality — they become part of the grouped Sentry message,
 * so one per code path, never one per org/device/job id.
 *
 * System scope has no other knobs by construction; a caller that needs to vary
 * anything else about the context should use `withDbAccessContext` directly.
 */
export async function withSystemDbAccessContext<T>(fn: () => Promise<T>, label?: string): Promise<T> {
  return withDbAccessContext(systemDbAccessContext(label), fn);
}

/** A readiness probe already holds, or waits for, its permit (#14533). */
export class ReadinessProbeBusyError extends Error {
  constructor() {
    super('a readiness database probe still holds or waits for its pool permit; not starting a second one (#14533)');
    this.name = 'ReadinessProbeBusyError';
  }
}

/**
 * A readiness probe passed its hard deadline before its transaction settled
 * (#14533): its permit was released and its backend, when known, terminated.
 */
export class ReadinessProbeDeadlineError extends Error {
  constructor(label: string, deadlineMs: number) {
    super(`${label} did not settle within its ${deadlineMs}ms deadline; its pool permit is released and its backend, when known, is terminated (#14533)`);
    this.name = 'ReadinessProbeDeadlineError';
  }
}

/**
 * An earlier readiness probe passed its hard deadline and its transaction has
 * not ended (#14533 round 4): no further database probe starts until it has.
 */
export class ReadinessProbeAbandonedError extends Error {
  constructor() {
    super('an earlier readiness database probe passed its deadline and its transaction has not ended; not starting another until it has (#14533)');
    this.name = 'ReadinessProbeAbandonedError';
  }
}

/** True while a readiness probe holds or waits for its permit (one per process). */
let readinessProbeHeld = false;
/**
 * True while a probe that passed its hard deadline still has a transaction the
 * driver has not let go of (round 4). Its permit was returned at the deadline,
 * so without this a database that hangs would collect one abandoned connection
 * per evaluation.
 */
let readinessProbeAbandonedOpen = false;

/** Reads this probe's backend identity; see BackendTransactionIdentity in ./wedgedBackends. */
const READINESS_PROBE_IDENTITY_SQL = sql`select pid,
  (extract(epoch from backend_start) * 1000000)::bigint::text as "backendStartUs",
  (extract(epoch from xact_start) * 1000000)::bigint::text as "xactStartUs"
  from pg_stat_activity where pid = pg_backend_pid()`;

/**
 * `/ready`'s database probes (#14533, the decision on #14260): ONE system
 * context, so both probes share one permit, charged to the interactive lane so
 * it never queues behind agent or background work, with its own acquisition
 * deadline. Capped at one per process: while a probe holds or waits for its
 * permit, another call is refused at once with ReadinessProbeBusyError.
 * And while a probe that passed its deadline still has a transaction the
 * driver has not let go of, another call is refused with
 * ReadinessProbeAbandonedError (round 4): `/ready` answers not ready from that
 * failure, and a hanging database never collects more than one abandoned
 * probe connection from this process.
 *
 * Bounded end to end (round 3 of #14533):
 * - On the server, the prologue sets `statement_timeout` and
 *   `idle_in_transaction_session_timeout` to `statementTimeoutMs`, locally.
 * - On the client, `deadlineMs` bounds everything from the call: acquisition,
 *   BEGIN, the prologue, the work and COMMIT. When it passes first, the caller
 *   gets ReadinessProbeDeadlineError, the backend is terminated through the
 *   wedged-backend side client unless that reclaim is disabled, and the permit
 *   is released at once. The terminate is conditional (round 4): the pid, the
 *   backend's start and its transaction's start are read first thing in the
 *   transaction, and only a backend that still matches all three is signalled,
 *   so a reused pid or a pooled connection already running other work is
 *   never ended. Without a transaction start (activity tracking off) nothing
 *   is terminated; the server's own timeouts end it. The next evaluation runs
 *   a fresh probe once that transaction has ended.
 * - Until then the hold lasts until the transaction settles, not until the
 *   caller stops waiting, so a probe the evaluator gave up on never runs beside
 *   a second one.
 *
 * Always a new top-level transaction, even when called inside a held context.
 */
export function withReadinessProbeDbContext<T>(
  fn: () => Promise<T>,
  options: { acquireTimeoutMs: number; statementTimeoutMs?: number; deadlineMs: number },
): Promise<T> {
  if (readinessProbeAbandonedOpen) return Promise.reject(new ReadinessProbeAbandonedError());
  if (readinessProbeHeld) return Promise.reject(new ReadinessProbeBusyError());
  readinessProbeHeld = true;
  let entered = false;
  let transactionEnded = false;
  let abandoned = false;
  let backendPid: number | undefined;
  let backendIdentity: BackendTransactionIdentity | undefined;
  const onSettled = (): void => { readinessProbeHeld = false; };
  const onTransactionEnded = (): void => {
    transactionEnded = true;
    if (abandoned) readinessProbeAbandonedOpen = false;
  };
  const onDeadline = (): void => {
    if (!transactionEnded) {
      abandoned = true;
      readinessProbeAbandonedOpen = true;
    }
    if (backendPid === undefined || isWedgedBackendReclaimDisabled()) return;
    const identity = backendIdentity;
    if (identity === undefined) {
      console.warn(`[readiness] the expired probe's backend ${backendPid} has no transaction start to match (activity tracking off?); not terminating it by pid alone. The server's own timeouts end it`);
      return;
    }
    void terminateBackendIfUnchanged(identity).then(
      (signalled) => {
        if (!signalled) console.warn(`[readiness] the expired probe's backend ${identity.pid} was not signalled (it no longer runs that transaction); the server's own timeouts or TCP keepalive end any remainder`);
      },
      (err: unknown) => console.warn(`[readiness] terminating the expired probe's backend ${identity.pid} failed; the server's own timeouts or TCP keepalive end it:`, err),
    );
  };
  const work = async (): Promise<T> => {
    const rows = await db.execute(READINESS_PROBE_IDENTITY_SQL) as unknown as Array<{
      pid?: unknown; backendStartUs?: unknown; xactStartUs?: unknown;
    }>;
    const row = rows?.[0];
    const pid = Number(row?.pid);
    if (Number.isInteger(pid) && pid > 0) {
      backendPid = pid;
      const isMicros = (value: unknown): value is string => typeof value === 'string' && /^-?\d+$/u.test(value);
      if (isMicros(row?.backendStartUs) && isMicros(row?.xactStartUs)) {
        backendIdentity = { pid, backendStartUs: row.backendStartUs, xactStartUs: row.xactStartUs };
      }
    }
    return fn();
  };
  const statementTimeoutMs = options.statementTimeoutMs;
  const open = () => runWithPoolLane('interactive', () => openDbAccessContext(
    systemDbAccessContext('readiness-probe'),
    work,
    statementTimeoutMs !== undefined ? { statementTimeoutMs } : undefined,
    {
      // Never wait for a permit past the hard deadline: a waiter still queued
      // then could be granted after the hold was given up.
      acquireTimeoutMs: Math.min(options.acquireTimeoutMs, options.deadlineMs),
      deadlineMs: options.deadlineMs,
      onDeadline,
      ...(statementTimeoutMs !== undefined ? { idleInTransactionTimeoutMs: statementTimeoutMs } : {}),
      onEntered: () => { entered = true; },
      onSettled,
      onTransactionEnded,
    },
  ));
  // Top level: no enclosing transaction, permit or deferred-work list.
  const result = poolSlotStorage.exit(() => dbContextStorage.exit(() => dbContextMetaStorage.exit(() =>
    afterContextExitStorage.exit(open))));
  // A failure before the opener started holds nothing.
  result.catch(() => { if (!entered) onSettled(); });
  return result;
}

/**
 * Resolve a tenant context and run work in the same transaction that performed
 * that resolution. The transaction begins in system scope so the resolver can
 * discover an allowlist, then its SET LOCAL RLS context is narrowed before
 * `fn` runs. This is intentionally different from nesting withDbAccessContext:
 * nested calls retain the existing context and therefore cannot safely bridge
 * a lock-protected allowlist discovery into tenant-scoped request work.
 */
export async function withResolvedDbAccessContext<T, R>(
  resolve: () => Promise<{ context: DbAccessContext; value: R }>,
  fn: (value: R) => Promise<T>,
  options?: { statementTimeoutMs?: number },
): Promise<T> {
  // `statementTimeoutMs` rides in the FIRST prologue, the system-scope one
  // that opens the transaction, so it covers `resolve` as well as `fn`. The
  // narrowing prologue below never carries it. Ignored when a context is
  // already held (this then joins it, as before).
  const openOptions = options?.statementTimeoutMs !== undefined
    ? { statementTimeoutMs: options.statementTimeoutMs }
    : undefined;
  return withDbAccessContext(systemDbAccessContext(), async () => {
    const resolved = await resolve();
    const activeDb = getCurrentDb();
    // A SECOND prologue, on the connection the system-scope transaction already
    // holds — so it gets its own #6048 bound. The reclaimer's predicate matches
    // any `set_config` prologue, so a wedge here is recoverable the same way.
    await withContextPrologueDeadline(
      'withResolvedDbAccessContext',
      resolved.context,
      async (deadline) => {
        await applyAccessContextGucs(activeDb as unknown as GucExecutor, resolved.context, deadline);
        deadline.disarm();
      },
    );
    return dbContextMetaStorage.run(resolved.context, () => fn(resolved.value));
  }, openOptions);
}

/**
 * `withResolvedDbAccessContext` with the default per-statement limit for
 * user-facing requests (`DB_REQUEST_STATEMENT_TIMEOUT_MS`, default 60 s, `0` =
 * off), so a request statement that runs longer than the limit is cancelled
 * and cannot hold a pooled connection indefinitely. The limit covers the
 * resolve phase and the narrowed request work alike.
 *
 * For the partner API's read requests, which resolve their allowlist in the
 * same transaction as the request work. Background jobs and
 * `withSystemDbAccessContext` are deliberately not bounded by it. A route that
 * needs a longer limit for one statement can raise it locally with
 * `set_config('statement_timeout', …, true)` inside its transaction. Joining an
 * already-held context leaves that context's limit as it is.
 */
export function withResolvedRequestDbAccessContext<T, R>(
  resolve: () => Promise<{ context: DbAccessContext; value: R }>,
  fn: (value: R) => Promise<T>,
): Promise<T> {
  return withResolvedDbAccessContext(resolve, fn, { statementTimeoutMs: getDbRequestStatementTimeoutMs() });
}

/**
 * One named read with system visibility, inside a READ ONLY transaction that a
 * caller's own context opened, on that SAME transaction (so the same
 * snapshot), then the opener's context again.
 *
 * For a report that reads in the caller's context and has a few numbers the
 * caller's row policy cannot give right (for example approval decisions made
 * by other people), without a second pooled connection or a second snapshot.
 * Each use states, at its call site, why the caller's context would give a
 * wrong answer, and pins its statements to the org the route already checked.
 *
 * - Refused unless the transaction is READ ONLY (`transaction_read_only`):
 *   no write can ever happen under the raised scope.
 * - Inside it, `getCurrentDbAccessContext()` reads system, so readers that
 *   join an ambient system context join this one instead of opening their own.
 * - Statements of the transaction must not run beside `fn` (no Promise.all
 *   across the boundary): while it runs, every statement on the transaction
 *   has system visibility.
 * - The opener's GUCs are written back after `fn`, also when `fn` throws. If
 *   that write fails the transaction is aborted, so nothing more can run on it.
 * - Already in system scope: runs `fn` as it is.
 */
export async function withSystemReadInReadOnlyTransaction<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const context = dbContextMetaStorage.getStore();
  const tx = dbContextStorage.getStore();
  if (!context || !tx) {
    throw new Error(`withSystemReadInReadOnlyTransaction(${label}): runs inside a caller's transaction`);
  }
  if (context.scope === 'system') return fn();
  const executor = tx as unknown as GucExecutor;
  const [row] = Array.from(
    (await executor.execute(sql`select current_setting('transaction_read_only') as read_only`)) as unknown as Iterable<{ read_only: string }>,
  );
  if (row?.read_only !== 'on') {
    throw new Error(`withSystemReadInReadOnlyTransaction(${label}): the transaction is not READ ONLY`);
  }
  const system = systemDbAccessContext(label);
  await applyAccessContextGucs(executor, system);
  let result: T;
  try {
    result = await dbContextMetaStorage.run(system, fn);
  } catch (err) {
    // A failed write-back leaves the transaction aborted: nothing can run on it.
    await applyAccessContextGucs(executor, context).catch(() => undefined);
    throw err;
  }
  await applyAccessContextGucs(executor, context);
  return result;
}

// `PG_UUID_REGEX` is the same shape `breeze_accessible_org_ids()` pre-validates
// the GUC payload against (migrations/2026-05-18-a) — deliberately the
// version/variant-agnostic pattern, not the RFC-4122-strict one, so a real org
// id can never be rejected here. A single malformed id makes that helper return
// `ARRAY[]::uuid[]` for the WHOLE list — every row then denies, silently and
// uniformly. Callers pass ids that came out of the database, so a miss is a
// programming error and deserves a throw, not a zero-row result.

/**
 * Read rows belonging to ARCHIVED organizations inside a Postgres `READ ONLY`
 * transaction (org-lifecycle Wave 4 / spec Part 2, "Hidden + read-only").
 *
 * `archived` (and `purging`, `merging`) orgs are excluded from
 * `computeAccessibleOrgIds` on purpose, so they are invisible to every normal
 * request, worker, agent and RLS context. This is the ONE explicit door, and it
 * is deliberately a narrow one:
 *
 * - **Read-onlyness is enforced by Postgres, not by middleware.** The
 *   transaction opens `SET TRANSACTION READ ONLY` as its first statement, so
 *   ANY write inside `fn` — through drizzle, raw SQL, a nested service call, a
 *   trigger-invoked function — fails with SQLSTATE `25006`
 *   (`read_only_sql_transaction`). App-layer 409s on archived orgs are additive
 *   UX; this is the boundary.
 * - **Deny-by-default is untouched.** The context grants exactly the org ids
 *   passed in and nothing else: no partner-axis access (`accessiblePartnerIds`
 *   stays null, so `breeze_has_partner_access` is false for every partner), no
 *   user-id self-read, no partner-wide catalog read branch. Cross-partner rows
 *   stay invisible because they are simply not in the id set. Callers MUST
 *   resolve those ids from the caller's own verified partner id — never from
 *   client input.
 * - **It refuses to nest.** `withDbAccessContext` early-returns when a context
 *   already exists, which is right for its purpose but would be a hole here:
 *   the ambient transaction is read-WRITE, so nesting would quietly run an
 *   "archived read" with none of the guarantees above. Wrap the call in
 *   `runOutsideDbContext()` when a request context is already open (that opens
 *   a second pooled connection while the first is held — keep `fn` short).
 *
 * Scope shape: `'partner'` with an explicit org allowlist, i.e. exactly the
 * shape `authMiddleware` builds for a partner-scope request, minus the partner
 * axis. That is deliberate — the RLS helpers only branch on `= 'system'`
 * (`breeze_has_org_access` is pure allowlist membership otherwise), so a bespoke
 * scope string would change nothing in Postgres while widening the
 * `DbAccessScope` union across every ambient-scope check in the codebase. The
 * path is identified by `label: 'archivedOrgRead'` instead, which is what the
 * #1105 hold warning and its Sentry tag report on.
 */
export async function withArchivedOrgReadContext<T>(
  orgIds: string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (dbContextStorage.getStore() || dbContextMetaStorage.getStore()) {
    throw new Error(
      'withArchivedOrgReadContext cannot nest inside an existing DB access context: '
        + 'the ambient transaction is read-write, so nesting would silently drop the '
        + 'READ ONLY guarantee that IS the archived-read boundary. Wrap the call in '
        + 'runOutsideDbContext() (it opens a second pooled connection — keep it short).',
    );
  }

  const uniqueOrgIds = Array.from(new Set(orgIds));
  const malformed = uniqueOrgIds.filter((id) => !PG_UUID_REGEX.test(id));
  if (malformed.length > 0) {
    throw new Error(
      `withArchivedOrgReadContext received ${malformed.length} malformed org id(s); `
        + 'breeze_accessible_org_ids() fails the whole list closed on any non-UUID, '
        + 'which would return zero rows instead of erroring.',
    );
  }

  const context: DbAccessContext = {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: uniqueOrgIds,
    accessiblePartnerIds: null,
    userId: null,
    currentPartnerId: null,
    label: 'archivedOrgRead',
  };

  // Partner scope, so it carries the request's default limit when opened
  // inside a user-facing request, like withDbAccessContext without options.
  const statementTimeoutMs = effectiveStatementTimeoutMs(context, undefined);
  const warnMs = getHeldContextWarnMs();
  // Captured at entry, before any await — see withDbAccessContext for why.
  const opener = warnMs > 0 ? new Error('withArchivedOrgReadContext opened here') : undefined;

  return runInPoolSlot('withArchivedOrgReadContext', context, (acquisition, slot, transactionScope) =>
    baseDb.transaction(async (tx) => {
      // Before any statement — see withDbAccessContext (#8229).
      const deadline = acquisition.acquired();
      const executor = tx as unknown as GucExecutor;
      // FIRST statement in the transaction. `SET TRANSACTION` may not follow a
      // query or data-modification statement, so it has to precede even the
      // `set_config` SELECTs below (which are themselves fine in a read-only
      // transaction — a GUC write is not a data write).
      deadline.throwIfAborted();
      await executor.execute(sql`SET TRANSACTION READ ONLY`);
      await applyAccessContextGucs(executor, context, deadline, statementTimeoutMs);
      deadline.disarm();
      countDbContext(context.label, context.scope); // #13611

      const startedAt = warnMs > 0 ? Date.now() : 0;
      try {
        const result = await dbContextStorage.run(tx as unknown as typeof baseDb, () =>
          dbContextMetaStorage.run(context, fn),
        );
        slot.throwIfAbandoned(); // #8143: never commit an abandoned transaction
        transactionScope.commitReached = true;
        return result;
      } finally {
        reportHeldContextIfNeeded({
          scope: context.scope,
          label: context.label,
          opener,
          startedAt,
          warnMs,
        });
      }
    }),
  );
}

/**
 * True when the current async scope is inside an active
 * `withDbAccessContext` / `withSystemDbAccessContext` call. Use to assert
 * RLS context is established before a tenant-scoped query in code paths
 * where a bare-pool fallback would be a silent security bug
 * (e.g. PAM auto-elevation lookups — a missing context falls back to the
 * unprivileged `breeze_app` role with no GUC, RLS denies, and the caller
 * sees a silent empty result instead of an auto-deny).
 */
export function hasDbAccessContext(): boolean {
  return dbContextStorage.getStore() !== undefined;
}

/**
 * Throw unless the caller is inside an active withDbAccessContext /
 * withSystemDbAccessContext. Use at the top of a function that performs a
 * multi-statement all-or-nothing write and does NOT open its own transaction,
 * where a missing context means each write lands on the bare pool with no GUC —
 * and forced RLS on breeze_app silently matches 0 rows (#1375), leaving a
 * half-written document with no error.
 *
 * Note: __runInDbContextForTests satisfies this without a real transaction. That
 * is deliberate and TEST ONLY (see its doc); production callers must use the
 * context helpers, both of which open baseDb.transaction.
 */
export function assertInTransaction(label: string): void {
  if (!hasDbAccessContext()) {
    throw new Error(
      `${label} must run inside withDbAccessContext / withSystemDbAccessContext — `
      + 'without one every write lands on the bare pool with no RLS GUC and silently affects 0 rows',
    );
  }
}

/**
 * Run `fn` as a part of the transaction that the caller holds: it commits or
 * rolls back with it, and the COMMIT waits for it. Undefined, and `fn` is not
 * called, when no transaction is held, or when it has ended already. That
 * happens in work that nobody awaited: `hasDbAccessContext()` still answers yes
 * there, but the connection may belong to someone else by now.
 *
 * For a write that must go with the caller's change although the caller may not
 * await it. `fn` must send its statement at once, and a statement that fails
 * spoils the whole transaction, as any other does.
 */
export function joinHeldTransaction<T>(fn: () => Promise<T>): Promise<T> | undefined {
  const held = dbContextStorage.getStore() ? heldTransactionStorage.getStore() : undefined;
  if (!held?.open) return undefined;
  const work = fn();
  const joined = held.joined ??= new Set();
  const settled: Promise<unknown> = work.then(() => undefined, () => undefined).then(() => { joined.delete(settled); });
  joined.add(settled);
  return work;
}

/** Compose ambient-db services inside a real driver-owned savepoint. Rebind
 * only the executor: the caller's RLS GUCs and access metadata are unchanged.
 * Using raw SQL SAVEPOINT here is insufficient: postgres.js also tracks errors
 * in its transaction callback, so a caught SQL failure would poison the outer
 * commit even after an explicit ROLLBACK TO.
 *
 * Catch outside this call, and do not start it beside sibling statements in a
 * Promise.all: they share one connection, so a sibling's next statement can land
 * in the aborted transaction before the rollback runs, and fail on the outer
 * scope (#11203). */
export async function withDbTransaction<T>(fn: () => Promise<T>): Promise<T> {
  assertInTransaction('withDbTransaction');
  const executor = dbContextStorage.getStore()!;
  // The frame wraps the whole promise, not the callback (#14783): the driver may
  // still roll the savepoint back after the callback returned.
  return runInSavepointFrame(() =>
    executor.transaction(tx => dbContextStorage.run(tx as unknown as typeof baseDb, fn)));
}

/**
 * `withDbTransaction`, and a rollback of it also drops what was registered with
 * {@link runAfterDbContextCommit} inside it: for work whose refusal is answered
 * while the outer transaction still commits. Work of `runAfterDbContextExit`
 * stays, as it runs after a rollback too.
 */
export async function withDbTransactionAndItsCommitWork<T>(fn: () => Promise<T>): Promise<T> {
  const pending = dbContextStorage.getStore() ? afterContextExitStorage.getStore() : undefined;
  const before = new Set(pending);
  try {
    return await withDbTransaction(fn);
  } catch (error) {
    if (pending) {
      const kept = pending.filter((task) => before.has(task) || !task.commitOnly);
      pending.splice(0, pending.length, ...kept);
    }
    throw error;
  }
}

/**
 * Runs ambient-`db` services on a transaction the caller already opened from
 * the held context (`db.transaction(tx => …)`, `withFilterStatementTimeout`),
 * so their statements run inside it and not on its parent. Like
 * `withDbTransaction` it rebinds only the executor: the RLS GUCs and the access
 * metadata are the held context's. `tx` must be open and must come from that
 * context.
 */
export function runOnDbTransaction<T>(tx: Parameters<Parameters<typeof baseDb.transaction>[0]>[0], fn: () => Promise<T>): Promise<T> {
  assertInTransaction('runOnDbTransaction');
  return dbContextStorage.run(tx as unknown as typeof baseDb, fn);
}

/**
 * `withDbTransaction` for code that may run with no context held, such as a
 * helper shared by routes and workers. With none held, statements autocommit on
 * the bare pool, so a caught failure poisons nothing and `fn` just runs. It never
 * opens a context, so contextless code keeps its RLS scope: use
 * `withSystemDbAccessContextIsolated` where the caller wants system scope then.
 */
export async function withDbTransactionIfHeld<T>(fn: () => Promise<T>): Promise<T> {
  return hasDbAccessContext() ? withDbTransaction(fn) : fn();
}

/**
 * `withSystemDbAccessContext` for a statement whose failure the caller catches.
 * The scope is the same in both cases: with none held it opens a system context
 * (its own transaction, so the catch already worked); with one held it stays in
 * that context's scope and never escalates. The difference is that with one held
 * `fn` runs in a savepoint, so the failure stops there instead of rethrowing when
 * the held transaction ends (#11203, #11225).
 *
 * Catch outside this call. The `withDbTransaction` rules apply: do not start it
 * beside sibling statements in a Promise.all.
 */
export async function withSystemDbAccessContextIsolated<T>(fn: () => Promise<T>): Promise<T> {
  return hasDbAccessContext() ? withDbTransaction(fn) : withSystemDbAccessContext(fn);
}

/**
 * The DbAccessContext metadata (scope + org/partner allowlists) of the active
 * request transaction, or undefined when no context is established. Use this to
 * decide whether the ambient context already grants RLS visibility to a specific
 * row BEFORE deciding to escalate to a system context — its `scope`,
 * `accessibleOrgIds`, and `accessiblePartnerIds` mirror exactly what
 * `breeze_has_org_access` / `breeze_has_partner_access` evaluate, so an
 * allowlist hit here means RLS will return the row. Returns the same object
 * passed to `withDbAccessContext`; do not mutate it.
 */
export function getCurrentDbAccessContext(): DbAccessContext | undefined {
  return dbContextMetaStorage.getStore();
}

// Keyed by the outermost context's deferral list (one per outermost context,
// shared by joined inner contexts and savepoints, new for every top-level
// transaction), then by the active DbAccessContext object, so a scope change
// inside one transaction gets its own maps. `null` once the context settled.
type DbContextMemos = WeakMap<DbAccessContext, Map<symbol, Map<string, unknown>>>;
const dbContextMemos = new WeakMap<AfterContextExitTask[], DbContextMemos | null>();

/**
 * A map that belongs to the OUTERMOST DB context in this async
 * scope: one request transaction, or one job's system context. Joined inner
 * contexts and savepoints see the same map; any other top-level context (the
 * next request, or a nested escalation opened through runOutsideDbContext)
 * gets a new one; outside any context this returns undefined. Use it to
 * memoise a lookup within one request, never as a cache across requests.
 *
 * `namespace` keeps unrelated callers apart. A caller that changes the state
 * its memo describes, inside the same context, must clear its own map.
 *
 * The map also belongs to the active access context: when the scope changes
 * inside one outermost context (withResolvedDbAccessContext narrowing from
 * system to the tenant, or withSystemReadInReadOnlyTransaction), the new scope
 * gets its own map, so one scope's answer is never handed to another. Use a
 * module-private `Symbol()` as the namespace, never `Symbol.for`, so two
 * features cannot collide.
 *
 * Released when the outermost transaction settles: a continuation that
 * outlives it gets undefined.
 */
export function getDbContextMemo<V>(namespace: symbol): Map<string, V> | undefined {
  const owner = dbContextStorage.getStore() ? afterContextExitStorage.getStore() : undefined;
  const scope = dbContextMetaStorage.getStore();
  if (!owner || !scope) return undefined;
  let byScope = dbContextMemos.get(owner);
  if (byScope === null) return undefined;
  if (!byScope) {
    byScope = new WeakMap();
    dbContextMemos.set(owner, byScope);
  }
  let byNamespace = byScope.get(scope);
  if (!byNamespace) {
    byNamespace = new Map();
    byScope.set(scope, byNamespace);
  }
  let memo = byNamespace.get(namespace);
  if (!memo) {
    memo = new Map();
    byNamespace.set(namespace, memo);
  }
  return memo as Map<string, V>;
}

export type RunOutsideDbContextFn = <T>(fn: () => T) => T;

/**
 * Runs a function outside any active AsyncLocalStorage DB context,
 * ensuring `db` resolves to `baseDb` (the connection pool) rather
 * than a request-scoped transaction. Use this for long-lived background
 * tasks that outlive the originating HTTP request. Exits the tx-routing
 * store, the metadata store, the after-exit deferral list and the transaction
 * scope (#14783), so a nested
 * withSystemDbAccessContext opens a genuinely fresh context (with its own
 * deferral list) and getCurrentDbAccessContext reflects reality.
 */
export const runOutsideDbContext: RunOutsideDbContextFn = <T>(fn: () => T): T => {
  return dbContextStorage.exit(() => dbContextMetaStorage.exit(() => afterContextExitStorage.exit(() => exitScope(fn))));
};

/**
 * TEST ONLY. Enters the tx-routing store without opening a real transaction,
 * so the contextless-write guard can be exercised against the REAL `db` proxy
 * with no database. Production code must use withDbAccessContext /
 * withSystemDbAccessContext — this sets no GUCs and grants no RLS visibility;
 * it only makes `hasDbAccessContext()` true, which is precisely the condition
 * the guard keys on.
 */
export function __runInDbContextForTests<T>(fn: () => T): T {
  return dbContextStorage.run(baseDb, fn);
}

// Query-builder write methods that, when invoked on the bare pool (no active
// RLS access context), silently match 0 rows under the forced-RLS `breeze_app`
// role instead of erroring (#1375). We instrument these to surface the
// missing-context bug to logs + Sentry.
const CONTEXTLESS_WRITE_GUARD_METHODS = new Set<PropertyKey>(['insert', 'update', 'delete']);

// Raw SQL writes go through `db.execute(sql`...`)`, which the builder-method set
// above cannot see — so a contextless raw DELETE/UPDATE/INSERT would slip the
// guard entirely (the exact style cascadeDeletePartner uses). This classifies
// the leading verb of an execute() statement.
//
// A non-CTE write starts directly with the verb. A CTE-prefixed write
// (`WITH ... DELETE FROM t`) carries the data-modifying statement after the
// CTE block, so we also match a write verb anchored to its target keyword:
// `INSERT INTO`, `UPDATE <ident> SET`, `DELETE FROM`. Anchoring to the target
// is what keeps a *read* like `WITH cte AS (SELECT ...) SELECT ...` from being
// misclassified when the query merely MENTIONS those verbs — e.g. a catalog
// inspection containing `UNNEST(ARRAY['SELECT','INSERT','UPDATE','DELETE'])`.
// String literals are stripped first (in classifyContextlessExecuteVerb) so a
// quoted `'DELETE'` can never match, and the bare verbs in such a list aren't
// followed by INTO/FROM/an UPDATE target+SET, so they don't match the anchored
// form either. SELECT/WITH reads never match; genuine raw writes still do.
const RAW_WRITE_LEADING_RE = /^\s*(insert|update|delete)\b/i;
// `UPDATE <target> ... SET` allows an optional ONLY and a table alias between
// the target and SET (`UPDATE foo AS f SET`), bounded so it can't run away into
// an unrelated later `set`. Literals are already stripped, so a bare `update`
// keyword here is a real statement, not a quoted word.
const RAW_WRITE_STMT_RE = /\b(?:(insert)\s+into|(update)\s+(?:only\s+)?[a-z_"][a-z0-9_."]*\b[\s\S]{0,80}?\bset\b|(delete)\s+from)\b/i;
// Single-quoted SQL string literals (with '' escape) — removed before
// classification so verbs appearing inside a literal cannot trip the match.
const SQL_STRING_LITERAL_RE = /'(?:[^']|'')*'/g;

// Dedup so a hot contextless path can't flood Sentry and bury the signal.
// Keyed by the originating stack → each distinct call site reports once.
// `console.warn` still fires every time (logs stay complete); only the Sentry
// capture is throttled. The reset hook keeps the guard's own tests deterministic.
const reportedContextlessSites = new Set<string>();
export function __resetContextlessWriteGuardForTests(): void {
  reportedContextlessSites.clear();
}

function reportContextlessWrite(label: string): void {
  const stack = new Error().stack;
  const message =
    `DB write ${label} ran with no RLS access context — `
    + `wrap in withDbAccessContext/withSystemDbAccessContext (#1375)`;
  // #1379 A1 — opt-in escalation: set DB_CONTEXTLESS_WRITE_STRICT to make a
  // contextless write THROW instead of only warning, so a targeted run (a
  // developer hunting a #1375 regression) fails loudly. OFF by default — prod
  // AND CI stay warn-only for now. Global CI enforcement is deferred: ~20 RLS
  // negative-control integration tests deliberately issue contextless writes
  // through this proxy to prove DB-layer rejection, and must be migrated off
  // the proxy (or opt out) before the gate can be flipped on suite-wide
  // (tracked as a #1379 follow-up). Mirrors assertOutsideHeldDbContext's
  // strict gate.
  //
  // This comment used to assert, flatly, that "device_commands writes run
  // under an explicit system context" and therefore nothing intentional ever
  // reaches here. That was FALSE for ~2 months and produced BREEZE-7: the
  // agent WS result path, its REST twin, and the restore-cancel path all wrote
  // device_commands contextless. All three are fixed (agentWs.ts,
  // routes/agents/commands.ts, routes/backup/restore.ts) — but the claim is
  // stated narrowly now, because the broad version is what stopped anyone
  // checking:
  //   - auditAdminPool bypasses this proxy entirely (verified: separate pool).
  //   - The three device_commands paths above nest withSystemDbAccessContext
  //     inside runOutsideDbContext.
  // It is NOT a verified claim about every device_commands write in the repo
  // (there are ~30), nor about writes issued through db.transaction(...) —
  // `transaction` is not in CONTEXTLESS_WRITE_GUARD_METHODS and the `tx` handed
  // to the callback is a raw Drizzle transaction, not this Proxy, so those
  // writes are invisible to the guard entirely. Before flipping the strict gate
  // on suite-wide, re-verify rather than trusting this paragraph.
  if (STRICT_TRIPWIRE_VALUES.has((process.env.DB_CONTEXTLESS_WRITE_STRICT ?? '').trim().toLowerCase())) {
    throw new Error(message);
  }
  console.warn(message);
  const key = stack ?? label;
  if (reportedContextlessSites.has(key)) return;
  reportedContextlessSites.add(key);
  captureMessage(message, { eventCode: 'db_contextless_write' });
}

// Best-effort extraction of the leading SQL text from a drizzle `sql` object so
// execute() can be classified read-vs-write. Defensive: any shape surprise just
// yields '' (treated as a non-write — fail open, since this is observability,
// not a security control). The window is generous (not just a short prefix) so
// a data-modifying statement that trails a long CTE block — `WITH big AS (...)
// DELETE FROM t` — is still reached by the anchored classifier below.
function rawSqlLeadingText(arg: unknown): string {
  try {
    const chunks = (arg as { queryChunks?: unknown[] })?.queryChunks;
    if (!Array.isArray(chunks)) return '';
    let text = '';
    for (const ch of chunks) {
      const v = (ch as { value?: unknown })?.value;
      if (typeof v === 'string') text += v;
      else if (Array.isArray(v)) text += (v as unknown[]).join('');
      if (text.length >= 4096) break; // enough to clear a long leading CTE
    }
    return text;
  } catch {
    return '';
  }
}

// Returns the leading write verb ('insert'|'update'|'delete') of a raw `sql`
// statement, or null for reads. Exported so the guard's classification can be
// unit-tested without opening a DB connection.
//
// Strips single-quoted string literals first so a verb inside a literal (e.g.
// a catalog query's `ARRAY['SELECT','INSERT','UPDATE','DELETE']`) never trips
// the match. A statement is a write when it either *starts* with a write verb
// (plain INSERT/UPDATE/DELETE) or contains the verb anchored to its target
// (`INSERT INTO`, `UPDATE <ident> SET`, `DELETE FROM`) — the latter catches a
// data-modifying CTE statement that trails a `WITH ...` prefix while ignoring
// reads that merely mention the verbs.
export function classifyContextlessExecuteVerb(arg: unknown): string | null {
  const text = rawSqlLeadingText(arg).replace(SQL_STRING_LITERAL_RE, "''");

  const leading = text.match(RAW_WRITE_LEADING_RE);
  if (leading && leading[1]) return leading[1].toLowerCase();

  const stmt = text.match(RAW_WRITE_STMT_RE);
  if (stmt) {
    const verb = stmt[1] ?? stmt[2] ?? stmt[3];
    if (verb) return verb.toLowerCase();
  }

  return null;
}

/**
 * #1105 tripwire guard. Call at the top of a known-slow primitive — a
 * Redis/BullMQ enqueue or an outbound HTTP request — to flag when it runs while
 * a withDbAccessContext transaction is still held. That is the txn-around-slow-
 * work pattern: the held transaction's pooled connection sits idle across the
 * primitive's latency, and under a mass agent reconnect those connections are
 * killed and cascade into a pool-poisoning connection-exhaustion outage.
 *
 * The fix at a call site is to do the slow work AFTER the context closes, or
 * inside `runOutsideDbContext(...)` (which exits the context so this guard is a
 * no-op). Warn-only by default — prod-safe, mirroring the contextless-write
 * guard (#1375) — so it never breaks a running deploy. Set
 * DB_CONTEXT_TRIPWIRE_STRICT (1/true/yes/on) to throw instead, so a
 * newly-introduced violation fails the build rather than only surfacing in
 * Sentry after an incident.
 */
const STRICT_TRIPWIRE_VALUES = new Set(['1', 'true', 'yes', 'on']);

// Dedup the Sentry capture per call site, mirroring the contextless-write
// guard above: the tripwire marks a wrong CALL SITE, not N distinct errors, so
// one report per site per process is the whole signal. Unthrottled, a single
// hot path burned ~2.2k events/day (BREEZE-H) against the org quota — the same
// flood-then-blackout failure mode #1894 fixed for the held-duration warning.
// `console.warn` still fires every time so logs stay complete.
const reportedHeldContextSites = new Set<string>();
export function __resetHeldContextAssertDedupeForTests(): void {
  reportedHeldContextSites.clear();
}

/**
 * Returns true at most once per key (originating call site) for the lifetime of
 * the process; subsequent calls with the same key return false. Pure apart from
 * the module-level seen-set — exported for unit testing.
 */
export function shouldReportHeldContextSite(key: string): boolean {
  if (reportedHeldContextSites.has(key)) return false;
  reportedHeldContextSites.add(key);
  return true;
}

/**
 * True while this async scope's OUTERMOST context still holds its pooled
 * connection, even inside `runOutsideDbContext`. That helper only re-routes
 * new queries to the pool; the transaction that opened the context, and its
 * connection, stay open until the context's callback returns. The permit store
 * is the one runOutsideDbContext deliberately leaves in place, and a permit is
 * released when its transaction settles, so work that outlives the context
 * (deferred tasks, fire-and-forget promises) reads false here.
 */
export function isPooledConnectionHeld(): boolean {
  if (hasDbAccessContext()) return true;
  const slot = poolSlotStorage.getStore();
  return slot !== undefined && !slot.released;
}

export interface AssertOutsideHeldDbContextOptions {
  /**
   * Also report when the caller sits inside `runOutsideDbContext` while an
   * outer context still holds its connection. Use it for waits on another
   * host, where runOutsideDbContext moves the queries but not the held
   * connection.
   */
  includeOuterTransaction?: boolean;
}

export function assertOutsideHeldDbContext(operation: string, options: AssertOutsideHeldDbContextOptions = {}): void {
  const inContext = hasDbAccessContext();
  if (!inContext && !(options.includeOuterTransaction && isPooledConnectionHeld())) {
    return;
  }
  const message = inContext
    ? `${operation} ran inside a held withDbAccessContext transaction — it pins a pooled `
      + `connection idle-in-transaction across slow work (#1105). Move it after the context `
      + `closes or wrap it in runOutsideDbContext().`
    : `${operation} ran inside runOutsideDbContext while an outer withDbAccessContext `
      + `transaction still holds its pooled connection (#1105). runOutsideDbContext does not `
      + `release that connection: run the work after the outer context closes, or let the `
      + `route own its DB context (SELF_MANAGED_DB_CONTEXT_ROUTES).`;
  if (STRICT_TRIPWIRE_VALUES.has((process.env.DB_CONTEXT_TRIPWIRE_STRICT ?? '').trim().toLowerCase())) {
    throw new Error(message);
  }
  console.warn(message);
  const stack = new Error().stack;
  if (!shouldReportHeldContextSite(stack ?? operation)) return;
  captureMessage(message, {
    eventCode: 'db_operation_inside_held_context',
  });
}

const proxiedDb = new Proxy(baseDb, {
  get(_target, prop) {
    const activeDb = getCurrentDb() as unknown as Record<PropertyKey, unknown>;
    const value = activeDb[prop];
    if (typeof value !== 'function') {
      return value;
    }
    const bound = (value as (...args: unknown[]) => unknown).bind(activeDb);

    // Contextless-write guard (#1375 / #1379). The check fires at CALL time, not
    // on getter access, so merely referencing `db.update` no longer warns.
    if (CONTEXTLESS_WRITE_GUARD_METHODS.has(prop)) {
      return (...args: unknown[]) => {
        if (!hasDbAccessContext()) reportContextlessWrite(`.${String(prop)}()`);
        return bound(...args);
      };
    }

    if (prop === 'execute') {
      return (...args: unknown[]) => {
        if (!hasDbAccessContext()) {
          const verb = classifyContextlessExecuteVerb(args[0]);
          if (verb) reportContextlessWrite(`.execute(${verb})`);
        }
        return bound(...args);
      };
    }

    // A savepoint of the held context (#14783). With none held this is a
    // transaction of its own, which belongs to no frame.
    if (prop === 'transaction') {
      return (...args: unknown[]) => hasDbAccessContext()
        ? runInSavepointFrame(() => bound(...args) as Promise<unknown>)
        : bound(...args);
    }

    return bound;
  }
}) as typeof baseDb;

export const db = Object.assign(proxiedDb, {
  runOutsideDbContext,
});

export type Database = typeof db;

// Dedicated audit-admin pool (issue #915). Re-exported here so the
// retention worker has a single db import surface. See auditAdminPool.ts
// for the rationale (connection-level privilege separation).
export {
  getAuditAdminDb,
  hasDedicatedAuditAdminPool,
  logAuditAdminPoolMode,
  closeAuditAdminPool,
  type AuditAdminDb,
} from './auditAdminPool';

// #6048 — the typed prologue-timeout error, re-exported so a caller that wants
// to distinguish "our own GUC prologue budget expired" from a genuine driver
// error has one import surface for the DB module.
export {
  DbAccessContextPrologueTimeoutError,
  DbAccessContextPrologueAbortedError,
  DbPoolAcquireTimeoutError,
  DbPoolAcquireAbortedError,
  getDbAccessContextPrologueTimeoutMs,
  getDbPoolAcquireTimeoutMs,
  getDeadlineExpiryTotals,
} from './prologueDeadline';

// #8143 — the process gate, for metrics and the pool-recovery integration suite.
export {
  getRequestPoolAdmission,
  type PoolAdmissionSnapshot,
  type PoolAdmissionTotals,
} from './poolAdmission';

import { closeAuditAdminPool as closeAuditAdminPoolInternal } from './auditAdminPool';

export async function closeDb(): Promise<void> {
  // No reclaim passes against a pool that is shutting down (#8143). stop() is
  // idempotent; a later abandonment would re-arm it, as before close.
  abandonedSlotReclaimScheduler.stop();
  stopAutoPrepareLog();
  // Drain the dedicated audit-admin pool (#915) alongside the main pool so a
  // graceful shutdown doesn't leak its connection.
  await Promise.all([client.end(), closeAuditAdminPoolInternal()]);
}
