/**
 * The network asset list (#15691), for Discovery, Monitoring and Printers:
 *
 *   GET /network/assets         -> NetworkAssetListAnswer
 *   GET /network/assets/summary -> NetworkAssetSummaryAnswer, the numbers above the list and what its filter offers
 *
 * The requests are `networkAssetListQuerySchema` and `networkAssetSummaryQuerySchema`; they and the answers are in
 * `@breeze/shared`. Reads run in the request's db access context; no system-context escalation.
 *
 * Scope: `resolveNetworkAssetScope`, the one rule for which network assets a caller sees. A caller restricted to no
 * site at all gets an empty page, and zeros.
 *
 * Every refusal is `{ error, code? }`. One of the request itself carries `INVALID_LIST_QUERY`, whether the schema or
 * the read refuses it, so a page can tell it from an organization that was not named. It also has `details`, in the
 * form of whoever refused (`formatZodError`, or the `path` of the device list), so read `error`, not `details`.
 */
import { Hono, type Context } from 'hono';
import type { ZodError } from 'zod';
import {
  ERROR_CODES,
  networkAssetListQuerySchema,
  networkAssetSummaryQuerySchema,
  type NetworkAssetListQuery,
  type NetworkAssetSummaryAnswer,
} from '@breeze/shared';
import { formatZodError, zValidator } from '../lib/validation';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { DeviceListQueryError } from '../services/deviceListQuery/errors';
import { runNetworkAssetList } from '../services/networkAssetList/run';
import { runNetworkAssetSummary } from '../services/networkAssetList/summary';
import { resolveNetworkAssetScope } from '../services/networkAssetScope';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';

export const networkAssetsRoutes = new Hono();
networkAssetsRoutes.use('*', authMiddleware);

/** The kind of request that ran too long. Never a filter value, the search text or an id. */
const listShape = (query: NetworkAssetListQuery) => ({
  sortKey: query.sortBy,
  search: query.search !== undefined,
  filter: query.filter !== undefined,
  monitored: query.monitored,
});

function refuseQuery(result: { success: boolean; error?: ZodError }, c: Context) {
  if (!result.success) return c.json({ ...formatZodError(result.error!), code: ERROR_CODES.INVALID_LIST_QUERY }, 400);
}

/** What `read` answers, or its refusal with status and code. One that ran too long leaves one log line that names the read. */
async function answer(c: Context, read: () => Promise<object>, timeoutEvent: string, shape: Record<string, unknown>) {
  const startedAt = performance.now();
  try {
    return c.json(await read());
  } catch (error) {
    if (!(error instanceof DeviceListQueryError)) throw error;
    if (error.errorCode === ERROR_CODES.LIST_QUERY_TIMEOUT) {
      console.warn(JSON.stringify({
        event: timeoutEvent,
        read: error.read ?? null,
        cancelled: error.cause !== undefined,
        ...shape,
        elapsedMs: Math.round(performance.now() - startedAt),
      }));
    }
    return c.json({
      error: error.message,
      code: error.errorCode,
      ...(error.details ? { details: error.details } : {}),
    }, error.status);
  }
}

networkAssetsRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', networkAssetListQuerySchema, refuseQuery),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const resolved = resolveNetworkAssetScope(auth, permissions, query);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
    // `restrictedToNothing` is an empty `allowedSiteIds`; the read answers it with an empty page and no statement, after
    // the checks of the request that every caller gets.
    return answer(c, () => runNetworkAssetList({ scope: resolved.scope, query }), 'network_asset_list_timeout', listShape(query));
  },
);

networkAssetsRoutes.get(
  '/summary',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', networkAssetSummaryQuerySchema, refuseQuery),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const resolved = resolveNetworkAssetScope(auth, permissions, query);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
    const profileId = query.profileId ?? null;
    return answer(c, async (): Promise<NetworkAssetSummaryAnswer> => (
      { data: await runNetworkAssetSummary({ scope: resolved.scope, profileId }) }
    ), 'network_asset_summary_timeout', { profile: profileId !== null });
  },
);
