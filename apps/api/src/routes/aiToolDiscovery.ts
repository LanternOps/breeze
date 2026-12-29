import type { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { readPriorMs } from '../db/lockTimeout';
import { requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { pgErrorCode } from '../utils/pgErrors';
import { buildDiscoveryReport, type DiscoveryReport } from '../services/aiToolDiscoveryReport';
import { loadDiscoveryRegistry, readDiscoveryRows, type DiscoveryRows } from '../services/aiToolDiscoveryInputs';
import { aiSessionContentVisible } from '../services/aiSessionContentAccess';
import { resolveTopologySessionVisibility, topologySessionCondition } from '../services/topology/aiSessionAccess';

/**
 * `GET /ai/admin/tool-discovery` (#12421 W04): the tool-discovery report for
 * one org and window, for the "Tool discovery" tab of the AI risk dashboard.
 *
 * Access is the `/admin/tool-executions` contract: `ai_sessions:read_all`,
 * `orgId` defaulting to the caller's own, 403 for an org the caller cannot
 * access, and the caller's topology site filter on `ai_sessions`. The rows
 * are read on the request path under the caller's own DB context (RLS
 * applies as the caller), never the system context the W01 CLI uses.
 *
 * The report is always built in per-org mode, so it carries the top empty
 * search queries (users' words, redacted and bounded at write time): the
 * caller already holds `ai_sessions:read_all` for that org (spec §3.5). An
 * organization login gets the words only of sessions it may read
 * (`aiSessionContentAccess.ts`). The
 * raw `candidates` list is never returned; the response is an allowlist of
 * the report's keys, so a key later added to the report does not reach the
 * wire by default.
 *
 * Read-only. No cross-org mode over HTTP.
 */

/** The longest window the endpoint answers. The dashboard's longest range is 30 days. */
export const TOOL_DISCOVERY_MAX_WINDOW_DAYS = 31;

/**
 * Time budget for each of the report's reads on the request path, applied with
 * SET LOCAL statement_timeout. Hosted databases are I/O-bound and the reads
 * have no row limit, so a request must not be able to run a long scan. The
 * CLI's system-scope path (discovery-report.loader.ts) is not bounded.
 */
export const TOOL_DISCOVERY_READ_TIMEOUT_MS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 7 * DAY_MS;

export const TOOL_DISCOVERY_RESPONSE_KEYS = [
  'searchesPerTurn',
  'emptySearchRate',
  'turns',
  'searches',
  'topEmptyQueries',
  'neverDiscovered',
  'discoveredNotCalled',
  'perTool',
  'searchHintCandidates',
  'e1',
  'e2',
] as const satisfies ReadonlyArray<keyof DiscoveryReport>;

export type ToolDiscoveryResponse = Pick<DiscoveryReport, (typeof TOOL_DISCOVERY_RESPONSE_KEYS)[number]>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINGERPRINT_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** List caps for the two report lists that grow with the data rather than with the registry. */
export const TOOL_DISCOVERY_MAX_HINT_CANDIDATES = 25;
export const TOOL_DISCOVERY_MAX_E2_SHAPES = 20;

function toResponse(report: DiscoveryReport): ToolDiscoveryResponse {
  const picked = Object.fromEntries(TOOL_DISCOVERY_RESPONSE_KEYS.map((key) => [key, report[key]])) as ToolDiscoveryResponse;
  // Both lists are sorted most-frequent first by the aggregation.
  picked.searchHintCandidates = report.searchHintCandidates.slice(0, TOOL_DISCOVERY_MAX_HINT_CANDIDATES);
  picked.e2 = { ...report.e2, shapes: report.e2.shapes.slice(0, TOOL_DISCOVERY_MAX_E2_SHAPES) };
  return picked;
}

/** A date Postgres can store and JS can print as a plain ISO year (no `-010000-…` extended years). */
function isStorableDate(d: Date): boolean {
  const year = d.getUTCFullYear();
  return !isNaN(d.getTime()) && year >= 1970 && year <= 9999;
}

/**
 * `readDiscoveryRows` in a savepoint of the request transaction, with each
 * statement limited to TOOL_DISCOVERY_READ_TIMEOUT_MS. SET LOCAL only, so the
 * limit ends with the transaction and never reaches the pooled connection. A
 * cancelled read throws 57014 out of here: catch it OUTSIDE this call. On
 * success the prior limit is put back, so the rest of the request runs
 * unbounded as before; on a throw the savepoint rollback reverts it.
 */
async function readDiscoveryRowsBounded(args: Parameters<typeof readDiscoveryRows>[0]): Promise<DiscoveryRows> {
  return withDbTransaction(async () => {
    const priorMs = readPriorMs(await db.execute(
      sql`select setting::bigint as prior_ms from pg_catalog.pg_settings where name = 'statement_timeout'`,
    ));
    if (priorMs === null) throw new Error('tool-discovery: could not read statement_timeout to restore');
    // Integer constants only, so the literals cannot carry anything else.
    await db.execute(sql.raw(`SET LOCAL statement_timeout = ${TOOL_DISCOVERY_READ_TIMEOUT_MS}`));
    const rows = await readDiscoveryRows(args);
    await db.execute(sql.raw(`SET LOCAL statement_timeout = ${priorMs}`));
    return rows;
  });
}

const requireAiSessionsReadAll = requirePermission(
  PERMISSIONS.AI_SESSIONS_READ_ALL.resource,
  PERMISSIONS.AI_SESSIONS_READ_ALL.action,
);

export function registerAiToolDiscoveryRoute(routes: Hono): void {
  routes.get(
    '/admin/tool-discovery',
    requireScope('organization', 'partner', 'system'),
    requireAiSessionsReadAll,
    async (c) => {
      const auth = c.get('auth');
      const orgParam = c.req.query('orgId');
      const sinceParam = c.req.query('since');
      const untilParam = c.req.query('until');
      const fingerprint = c.req.query('fingerprint') || undefined;

      if (orgParam && !UUID_RE.test(orgParam)) {
        return c.json({ error: "Invalid 'orgId'" }, 400);
      }
      if (fingerprint !== undefined && !FINGERPRINT_RE.test(fingerprint)) {
        return c.json({ error: "Invalid 'fingerprint'" }, 400);
      }
      const until = untilParam ? new Date(untilParam) : new Date();
      if (!isStorableDate(until)) {
        return c.json({ error: `Invalid 'until' date: ${untilParam}` }, 400);
      }
      const since = sinceParam ? new Date(sinceParam) : new Date(until.getTime() - DEFAULT_WINDOW_MS);
      if (!isStorableDate(since)) {
        return c.json({ error: `Invalid 'since' date: ${sinceParam}` }, 400);
      }
      if (since.getTime() > until.getTime()) {
        return c.json({ error: "'since' must not be after 'until'" }, 400);
      }
      if (until.getTime() - since.getTime() > TOOL_DISCOVERY_MAX_WINDOW_DAYS * DAY_MS) {
        return c.json({ error: `The window may span at most ${TOOL_DISCOVERY_MAX_WINDOW_DAYS} days` }, 400);
      }

      const orgId = orgParam || auth.orgId;
      if (!orgId) {
        // Partner/system caller without a specific org. Unlike
        // /admin/tool-executions (empty analytics), this is a 400: an all-zero
        // report would read as "no AI activity" for an org nobody chose. The
        // dashboard tab shows "choose an organization" on this code.
        return c.json({ error: 'Choose an organization for the tool-discovery report', code: 'org_required' }, 400);
      }
      if (orgId !== auth.orgId && !auth.canAccessOrg(orgId)) {
        return c.json({ error: 'Access denied to this organization' }, 403);
      }

      const condition = topologySessionCondition(await resolveTopologySessionVisibility(auth));
      let rows: DiscoveryRows;
      try {
        rows = await readDiscoveryRowsBounded({ sessions: { orgId, condition, contentVisible: auth.scope === 'organization' ? aiSessionContentVisible(auth) : undefined }, since, until });
      } catch (err) {
        // Outside the savepoint, so the failed read stays there and the request
        // transaction can still commit (docs/agents/tenancy-rls.md). 57014 is
        // query_canceled: our statement_timeout, or an operator's cancel.
        if (pgErrorCode(err) === '57014') {
          return c.json({ error: 'The tool-discovery report took too long to build', code: 'report_timeout' }, 503);
        }
        throw err;
      }
      const { registry, isEscalatedCall, actionInputKey } = await loadDiscoveryRegistry();
      const report = buildDiscoveryReport({
        ...rows,
        registry,
        isEscalatedCall,
        actionInputKey,
        window: { since, until },
        mode: 'org',
        fingerprint,
      });
      return c.json(toResponse(report));
    },
  );
}
