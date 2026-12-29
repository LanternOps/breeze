import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { authMiddleware, dbAccessContextFromAuth, requireScope, withAuthDbAccessContext } from '../../middleware/auth';
import { executeCommandWithCallerPrecheck, CommandTypes } from '../../services/commandQueue';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { auditWriteOutcome, executeWrite } from './deviceWrite';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED, getPagination } from './helpers';
import { deviceIdParamSchema, pidParamSchema, paginationQuerySchema } from './schemas';
import {
  isCommandFailure,
  buildCommandFailureResponse,
  auditErrorMessage,
} from './fileBrowserHelpers';

const processListQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().max(500).optional(),
});

// Registered in middleware/selfManagedDbContextRoutes.ts: these handlers hold no
// request transaction. The checks run in a short context of the caller, the
// command is written and awaited with none held, and the audit entry has its own.
export const processesRoutes = new Hono();

// GET /devices/:deviceId/processes - List all processes
processesRoutes.get(
  '/devices/:deviceId/processes',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', processListQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const query = c.req.valid('query');
    const { page, limit } = getPagination(query, 500);
    const search = query.search || '';

    const result = await executeCommandWithCallerPrecheck(deviceId, CommandTypes.LIST_PROCESSES, {
      page,
      limit,
      search
    }, dbAccessContextFromAuth(auth), { userId: auth.user?.id, timeoutMs: 60000, expectedOrgId: device.orgId });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to get processes');
      return c.json(failure.body, failure.status);
    }

    try {
      const data = JSON.parse(result.stdout || '{}');
      return c.json({
        data: data.processes || [],
        meta: {
          total: data.total || 0,
          page: data.page || page,
          limit: data.limit || limit,
          totalPages: data.totalPages || 1
        }
      });
    } catch (parseError) {
      console.error('Failed to parse agent response for process listing:', parseError);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for process listing', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/processes/:pid - Get process details
processesRoutes.get(
  '/devices/:deviceId/processes/:pid',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', pidParamSchema),
  async (c) => {
    const { deviceId, pid } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeCommandWithCallerPrecheck(deviceId, CommandTypes.GET_PROCESS, {
      pid
    }, dbAccessContextFromAuth(auth), { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to get process details');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      return c.json({ data: payload });
    } catch (error) {
      console.error('Failed to parse agent response for process details:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for process details', code: 'invalid_agent_response' }, 500);
    }
  }
);

// POST /devices/:deviceId/processes/:pid/kill - Kill a process
processesRoutes.post(
  '/devices/:deviceId/processes/:pid/kill',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', pidParamSchema),
  zValidator('query', z.object({
    force: z.enum(['true', 'false']).optional(),
  })),
  async (c) => {
    const { deviceId, pid } = c.req.valid('param');
    const auth = c.get('auth');
    const force = c.req.valid('query').force === 'true';

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeWrite(deviceId, CommandTypes.KILL_PROCESS, {
      pid,
      force
    }, { userId: auth.user?.id, timeoutMs: 15000, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));
    const failure = isCommandFailure(result)
      ? buildCommandFailureResponse(result, 'Failed to kill process', { mutating: true })
      : null;

    await auditWriteOutcome({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'kill_process',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        pid,
        force,
        result: result.status,
        unverified: failure?.body.unverified
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      result: failure ? 'failure' : 'success',
      errorMessage: auditErrorMessage(result)
    });

    if (failure) return c.json(failure.body, failure.status);

    try {
      const data = JSON.parse(result.stdout || '{}');
      return c.json({
        success: true,
        message: `Process ${pid} (${data.name || 'unknown'}) terminated successfully`
      });
    } catch (parseError) {
      // The kill itself is confirmed — `isCommandFailure` above already ruled
      // out failed/timeout, so `status` is 'completed' and the agent acked the
      // termination. Only the metadata used to prettify the message failed to
      // parse, so reporting success is correct here. Logged rather than
      // swallowed: a bare catch in THIS handler is what let #4025 read as
      // routine, and an unparseable payload from a completed kill still says
      // something is wrong with the agent's response shape.
      console.error('Failed to parse agent response for process kill:', parseError);
      return c.json({
        success: true,
        message: `Process ${pid} terminated successfully`
      });
    }
  }
);
