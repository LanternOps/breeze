/**
 * The network asset list (#15691), one read for Discovery, Monitoring and Printers:
 *
 *   GET /network/assets -> NetworkAssetListAnswer
 *
 * The request is `networkAssetListQuerySchema` and the answer `NetworkAssetListAnswer`, both in `@breeze/shared`. Reads
 * run in the request's db access context; no system-context escalation.
 *
 * Scope: `resolveNetworkAssetScope`, the one rule for which network assets a caller sees. A caller restricted to no
 * site at all gets an empty page.
 *
 * Every refusal is `{ error, code? }`. One of the request itself carries `INVALID_LIST_QUERY`, whether the schema or
 * the read refuses it, so a page can tell it from an organization that was not named. It also has `details`, in the
 * form of whoever refused (`formatZodError`, or the `path` of the device list), so read `error`, not `details`.
 */
import { Hono } from 'hono';
import { ERROR_CODES, networkAssetListQuerySchema, type NetworkAssetListQuery } from '@breeze/shared';
import { formatZodError, zValidator } from '../lib/validation';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { DeviceListQueryError } from '../services/deviceListQuery/errors';
import { runNetworkAssetList } from '../services/networkAssetList/run';
import { resolveNetworkAssetScope } from '../services/networkAssetScope';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';

export const networkAssetsRoutes = new Hono();
networkAssetsRoutes.use('*', authMiddleware);

/** One line for a read that ran too long: which one, and the kind of request. Never a filter value, the search text or an id. */
function warnListTimeout(query: NetworkAssetListQuery, error: DeviceListQueryError, elapsedMs: number): void {
  console.warn(JSON.stringify({
    event: 'network_asset_list_timeout',
    read: error.read ?? null,
    cancelled: error.cause !== undefined,
    sortKey: query.sortBy,
    search: query.search !== undefined,
    filter: query.filter !== undefined,
    monitored: query.monitored,
    elapsedMs,
  }));
}

networkAssetsRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', networkAssetListQuerySchema, (result, c) => {
    if (!result.success) return c.json({ ...formatZodError(result.error), code: ERROR_CODES.INVALID_LIST_QUERY }, 400);
  }),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const resolved = resolveNetworkAssetScope(auth, permissions, query);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
    // `restrictedToNothing` is an empty `allowedSiteIds`; the read answers it with an empty page and no statement, after
    // the checks of the request that every caller gets.
    const startedAt = performance.now();
    try {
      return c.json(await runNetworkAssetList({ scope: resolved.scope, query }));
    } catch (error) {
      if (!(error instanceof DeviceListQueryError)) throw error;
      if (error.errorCode === ERROR_CODES.LIST_QUERY_TIMEOUT) {
        warnListTimeout(query, error, Math.round(performance.now() - startedAt));
      }
      return c.json({
        error: error.message,
        code: error.errorCode,
        ...(error.details ? { details: error.details } : {}),
      }, error.status);
    }
  },
);
