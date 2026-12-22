/**
 * `POST /devices/query` (feature #13852, contract C2): the device list
 * endpoint. One page of agent devices across every organization the caller may
 * reach, with scope, filter, search, sort and an exact total compiled into a
 * fixed number of statements (`services/deviceListQuery/run.ts`).
 *
 * | Case | Status | `code` |
 * |---|---|---|
 * | ok | 200 | — (`DeviceListPage`) |
 * | schema, unknown filter field / sort key / projection, a class not listed yet | 400 | INVALID_LIST_QUERY (`details.path`) |
 * | `scope.orgIds` or `scope.siteIds` outside the caller's access | 403 | ACCESS_DENIED |
 * | a named group the caller cannot read | 404 | DEVICE_GROUP_NOT_FOUND |
 * | a statement over its time budget | 503 | LIST_QUERY_TIMEOUT |
 *
 * Mounted in `routes/devices/index.ts` BEFORE core routes: `query` is a static
 * segment core's `/:id` matcher would otherwise take. Not behind a preview
 * feature: it is an API other features call.
 */
import { Hono } from 'hono';
import { deviceListQuerySchema, ERROR_CODES } from '@breeze/shared';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { DeviceListQueryError } from '../../services/deviceListQuery/errors';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';

export const deviceQueryRoutes = new Hono();

deviceQueryRoutes.use('*', authMiddleware);

deviceQueryRoutes.post(
  '/query',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'The request body must be JSON', code: ERROR_CODES.INVALID_LIST_QUERY, details: { path: [] } }, 400);
    }
    const parsed = deviceListQuerySchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json({
        error: issue?.message ?? 'Invalid list query',
        code: ERROR_CODES.INVALID_LIST_QUERY,
        details: { path: (issue?.path ?? []).map((part) => (typeof part === 'symbol' ? String(part) : part)) },
      }, 400);
    }

    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    try {
      return c.json(await runDeviceListQuery(auth, permissions, parsed.data));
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
