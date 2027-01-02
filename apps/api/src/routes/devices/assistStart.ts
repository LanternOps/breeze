import { agentSupportsAssistStart, assistRequestStartSchema, type AssistRecipientsResponse } from '@breeze/shared';
import { Hono } from 'hono';
import { withDbTransaction } from '../../db';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { spendFromBucket } from '../../middleware/rateLimitBudget';
import { readAssistDeviceBinding } from '../../services/assistRequests/access';
import { assistDeviceUnreachable, deviceSignsInPerPerson, requestsFeatureRefusal } from '../../services/assistRequests/availability';
import { listAssistRecipients } from '../../services/assistRequests/recipients';
import { redactAssistError } from '../../services/assistRequests/redactAssistError';
import { startTechnicianAssistRequest } from '../../services/assistRequests/start';
import { writeAuditEventAsync } from '../../services/auditEvents';
import { buildHelperConfigUpdate } from '../../services/helperSettings';
import { canAccessSite, getUserPermissions, hasPermission, PERMISSIONS } from '../../services/permissions';
import { getServiceManagementMode } from '../../services/serviceManagement';
import { TicketServiceError } from '../../services/ticketService';
import { getDeviceWithOrgCheck } from './helpers';

export const assistStartRoutes = new Hono();

type DeviceRow = NonNullable<Awaited<ReturnType<typeof getDeviceWithOrgCheck>>>;

async function startRefusal(device: DeviceRow) {
  const binding = await readAssistDeviceBinding(device, false);
  if (!binding) return 'requests_off';
  const settings = await buildHelperConfigUpdate(device.id, device.orgId, { skipCacheRead: true, skipCacheWrite: true });
  const mode = await getServiceManagementMode(binding.partnerId);
  if (!settings.enabled || requestsFeatureRefusal(mode, binding.partnerId, settings)) return 'requests_off';
  if (settings.endpointMessaging?.enabled !== true) return 'messaging_off';
  if (!deviceSignsInPerPerson(device) || !agentSupportsAssistStart(device.agentVersion)) return 'agent_unsupported';
  return null;
}

// POST re-checks reachability under the device lock, after nonce replay.
async function discoveryRefusal(device: DeviceRow) {
  return await startRefusal(device) ?? (assistDeviceUnreachable(device) ? 'device_unreachable' : null);
}

function unavailable(reason: NonNullable<AssistRecipientsResponse['reason']>): AssistRecipientsResponse {
  return { available: false, reason, recipients: [] };
}

assistStartRoutes.get(
  '/:id/assist-recipients',
  authMiddleware,
  async (c, next) => {
    const auth = c.get('auth');
    if (auth && auth.principal?.kind !== 'user_session') return c.json({ error: 'human_session_required' }, 403);
    await next();
  },
  requireScope('organization', 'partner', 'system'),
  async c => {
    const auth = c.get('auth');
    const device = await getDeviceWithOrgCheck(c.req.param('id')!, auth);
    if (!device) return c.json({ error: 'not_found' }, 404);
    const permissions = await getUserPermissions(auth.user.id, {
      partnerId: auth.partnerId ?? undefined, orgId: auth.orgId ?? undefined, scope: auth.scope,
    });
    if (!canAccessSite(permissions ?? auth, device.siteId)) return c.json({ error: 'not_found' }, 404);
    if (!permissions || !hasPermission(permissions, PERMISSIONS.ENDPOINT_MESSAGES_SEND.resource, PERMISSIONS.ENDPOINT_MESSAGES_SEND.action)
      || !hasPermission(permissions, PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action)) {
      return c.json(unavailable('no_permission'));
    }
    const reason = await discoveryRefusal(device);
    if (reason) return c.json(unavailable(reason));
    // A failed query can include the owner keys in its parameter list.
    const accounts = await withDbTransaction(() => listAssistRecipients(device, {
      allowedSiteIds: (permissions ?? auth).allowedSiteIds,
      allowedDeviceIds: auth.allowedDeviceIds,
    }))
      .catch(error => redactAssistError(error, 'Assist recipient lookup failed'));
    if (!accounts.length) return c.json(unavailable('no_recipient'));
    return c.json({
      available: true,
      recipients: accounts.map(({ ref, displayName, signedInNow, openRequests }) =>
        ({ ref, displayName, signedInNow, openRequests })),
    } satisfies AssistRecipientsResponse);
  },
);

assistStartRoutes.post(
  '/:id/assist-requests',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requireMfa(),
  async (c, next) => {
    const auth = c.get('auth');
    if (auth.principal?.kind !== 'user_session') return c.json({ error: 'human_session_required' }, 403);
    if (!await spendFromBucket(c, `assist-start:${auth.user.id}`, 10, 60)) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    await next();
  },
  requirePermission(PERMISSIONS.ENDPOINT_MESSAGES_SEND.resource, PERMISSIONS.ENDPOINT_MESSAGES_SEND.action),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('json', assistRequestStartSchema),
  async c => {
    const auth = c.get('auth');
    const device = await getDeviceWithOrgCheck(c.req.param('id')!, auth);
    if (!device || !canAccessSite(c.get('permissions'), device.siteId)) return c.json({ error: 'not_found' }, 404);
    const reason = await startRefusal(device);
    if (reason) return c.json({ error: reason }, 409);
    let result;
    try {
      result = await startTechnicianAssistRequest(auth, device, c.req.valid('json'));
    } catch (error) {
      if (error instanceof TicketServiceError && error.code === 'service_management_off') {
        return c.json({ error: 'requests_off' }, 409);
      }
      // A ticket rule refusal (an ineligible assignee, a merged ticket) keeps its
      // status; its message names the rule, never the caller's text.
      if (error instanceof TicketServiceError) {
        return c.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
      }
      // Never send query parameters (including the message) to the global logger.
      redactAssistError(error, 'Assist request start failed');
    }
    if ('code' in result) return c.json({ error: result.code }, 409);
    if (result.created) {
      await writeAuditEventAsync(c, {
        orgId: device.orgId, actorType: 'user', actorId: auth.user.id, action: 'assist_request.start',
        resourceType: 'ticket', resourceId: result.ticketId,
        details: { deviceId: device.id, requestId: result.requestId, commentId: result.commentId },
      });
    }
    return c.json(result, result.created ? 201 : 200);
  },
);
