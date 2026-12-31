/**
 * `POST /devices/query/export` (feature #13852, contract C7): the device list
 * as a CSV file, from the same compiled query and scope as `POST /devices/query`
 * (`services/deviceListQuery/export.ts`). One read of at most 10,001 rows in
 * the request's transaction; more than 10,000 is refused rather than cut.
 *
 * | Case | Status | `code` |
 * |---|---|---|
 * | ok | 200 | — (`text/csv`, attachment `devices-YYYY-MM-DD.csv`, the UTC date, as today's Devices export names it) |
 * | schema, unknown or non-exportable column, unknown filter field / sort key | 400 | INVALID_LIST_QUERY (`details.path`) |
 * | `scope.orgIds` or `scope.siteIds` outside the caller's access | 403 | ACCESS_DENIED |
 * | a named group the caller cannot read | 404 | DEVICE_GROUP_NOT_FOUND |
 * | more than 10,000 matching rows | 422 | EXPORT_TOO_LARGE |
 * | a statement over its time budget | 503 | LIST_QUERY_TIMEOUT |
 *
 * Mounted in `routes/devices/index.ts` BEFORE core routes: `query` is a static
 * segment core's `/:id` matcher would otherwise take.
 */
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { DeviceListQueryError } from '../../services/deviceListQuery/errors';
import { deviceListExportBodySchema, runDeviceListExport } from '../../services/deviceListQuery/export';

export const deviceQueryExportRoutes = new Hono();

deviceQueryExportRoutes.use('*', authMiddleware);

deviceQueryExportRoutes.post(
  '/query/export',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'The request body must be JSON', code: ERROR_CODES.INVALID_LIST_QUERY, details: { path: [] } }, 400);
    }
    const parsed = deviceListExportBodySchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json({
        error: issue?.message ?? 'Invalid export request',
        code: ERROR_CODES.INVALID_LIST_QUERY,
        details: { path: (issue?.path ?? []).map((part) => (typeof part === 'symbol' ? String(part) : part)) },
      }, 400);
    }

    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    let result;
    try {
      result = await runDeviceListExport(auth, permissions, parsed.data);
    } catch (error) {
      if (!(error instanceof DeviceListQueryError)) throw error;
      return c.json({
        error: error.message,
        code: error.errorCode,
        ...(error.details ? { details: error.details } : {}),
      }, error.status);
    }

    if (result.kind === 'tooLarge') {
      return c.json({
        error: `The export matches more than ${result.maxRows.toLocaleString('en-US')} rows. Narrow the filter or select fewer rows.`,
        code: ERROR_CODES.EXPORT_TOO_LARGE,
      }, 422);
    }
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="devices-${new Date().toISOString().slice(0, 10)}.csv"`);
    c.header('Cache-Control', 'no-store');
    return c.body(result.csv);
  },
);
