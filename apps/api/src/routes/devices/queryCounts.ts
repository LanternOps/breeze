/**
 * `POST /devices/query/counts` (feature #13852): counts over the device list's
 * matching set, for a page's summary tiles
 * (`services/deviceListQuery/counts.ts`). Each count is the list's total for
 * `query` with the count's filter ANDed in, read in one statement.
 *
 * Body: `{ query, counts: [{ key, filter? }] }` (at most 8 counts; `query` is
 * the list's own, its page, sort and fields unread). Answer:
 * `{ counts: { [key]: number }, evaluatedAt }`.
 *
 * | Case | Status | `code` |
 * |---|---|---|
 * | ok | 200 | — (`DeviceListCounts`) |
 * | schema, unknown filter field or projection, a refused filter value | 400 | INVALID_LIST_QUERY (`details.path`) |
 * | `scope.orgIds` or `scope.siteIds` outside the caller's access | 403 | ACCESS_DENIED |
 * | a named group the caller cannot read | 404 | DEVICE_GROUP_NOT_FOUND |
 * | a statement over its time budget | 503 | LIST_QUERY_TIMEOUT |
 *
 * The same scope and permission as `POST /devices/query`. Mounted in
 * `routes/devices/index.ts` before core routes, like `query.ts`.
 */
import { Hono } from 'hono';
import { deviceListCountsSchema, ERROR_CODES } from '@breeze/shared';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { DeviceListQueryError } from '../../services/deviceListQuery/errors';
import { readDeviceListCounts } from '../../services/deviceListQuery/counts';

export const deviceQueryCountsRoutes = new Hono();

deviceQueryCountsRoutes.use('*', authMiddleware);

deviceQueryCountsRoutes.post(
  '/query/counts',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'The request body must be JSON', code: ERROR_CODES.INVALID_LIST_QUERY, details: { path: [] } }, 400);
    }
    const parsed = deviceListCountsSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json({
        error: issue?.message ?? 'Invalid counts request',
        code: ERROR_CODES.INVALID_LIST_QUERY,
        details: { path: (issue?.path ?? []).map((part) => (typeof part === 'symbol' ? String(part) : part)) },
      }, 400);
    }

    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    try {
      return c.json(await readDeviceListCounts(auth, permissions, parsed.data.query, parsed.data.counts));
    } catch (error) {
      if (!(error instanceof DeviceListQueryError)) throw error;
      return c.json({
        error: error.message,
        code: error.errorCode,
        ...(error.details ? { details: error.details } : {}),
      }, error.status);
    }
  },
);
