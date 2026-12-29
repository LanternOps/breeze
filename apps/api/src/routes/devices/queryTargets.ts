/**
 * `POST /devices/query/targets` (feature #13852 W3a1, contract C7): resolves a
 * "select all matching" selection of the device list for one bulk action
 * (`services/deviceListQuery/targets.ts`).
 *
 * Body: `{ query, excluded }` (the list query the user saw and the row ids
 * they unticked, at most 1,000) plus either
 *   - `{ countOnly: true, actions }`: each action's eligible count, whether it
 *     is over the action's cap, and why it is blocked, from one read; or
 *   - `{ action }`: the eligible ids (none when over the cap or blocked), the
 *     eligible and skipped counts, and the device-reported fields that chose
 *     the set.
 *
 * | Case | Status | `code` |
 * |---|---|---|
 * | ok | 200 | — |
 * | schema, unknown action, an action offered on selected rows only, any list query 400 | 400 | INVALID_LIST_QUERY (`details.path`) |
 * | `scope.orgIds` or `scope.siteIds` outside the caller's access | 403 | ACCESS_DENIED |
 * | a named group the caller cannot read | 404 | DEVICE_GROUP_NOT_FOUND |
 * | a statement over its time budget | 503 | LIST_QUERY_TIMEOUT |
 *
 * Mounted in `routes/devices/index.ts` before core routes, like `query.ts`.
 * Read-only: the bulk endpoints receive the ids and keep their own checks.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { deviceListQuerySchema, ERROR_CODES } from '@breeze/shared';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { DeviceListQueryError } from '../../services/deviceListQuery/errors';
import {
  preflightMatchingTargets,
  resolveMatchingTargets,
  ROW_ID_PATTERN,
} from '../../services/deviceListQuery/targets';

/** At most this many unticked rows travel with a matching selection. */
export const MAX_EXCLUDED_ROWS = 1000;

const base = {
  query: deviceListQuerySchema,
  excluded: z.array(z.string().regex(ROW_ID_PATTERN, 'A row id is class:id')).max(MAX_EXCLUDED_ROWS).default([]),
};

const actionId = z.string().min(1).max(64);

export const deviceListTargetsSchema = z.union([
  z.object({ ...base, countOnly: z.literal(true), actions: z.array(actionId).min(1).max(32) }).strict(),
  z.object({ ...base, action: actionId }).strict(),
]);

export const deviceQueryTargetsRoutes = new Hono();

deviceQueryTargetsRoutes.use('*', authMiddleware);

deviceQueryTargetsRoutes.post(
  '/query/targets',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'The request body must be JSON', code: ERROR_CODES.INVALID_LIST_QUERY, details: { path: [] } }, 400);
    }
    const parsed = deviceListTargetsSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json({
        error: issue?.message ?? 'Invalid targets request',
        code: ERROR_CODES.INVALID_LIST_QUERY,
        details: { path: (issue?.path ?? []).map((part) => (typeof part === 'symbol' ? String(part) : part)) },
      }, 400);
    }

    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    try {
      const request = parsed.data;
      if ('countOnly' in request) {
        return c.json(await preflightMatchingTargets(auth, permissions, request));
      }
      return c.json(await resolveMatchingTargets(auth, permissions, request));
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
