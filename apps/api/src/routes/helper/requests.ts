import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { assistReplySchema, assistRequestCreateSchema } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { withDbAccessContext } from '../../db';
import { helperDbAccessContext } from '../../middleware/helperAuth';
import { spendFromBucket, TOO_MANY_REQUESTS } from '../../middleware/rateLimitBudget';
import { requestRefusal } from '../../services/assistRequests/availability';
import { createAssistRequest } from '../../services/assistRequests/create';
import { getAssistRequestThread } from '../../services/assistRequests/thread';
import { replyToAssistRequest, readAssistRequest } from '../../services/assistRequests/reply';
import { listAssistRequests } from '../../services/assistRequests/list';
import { getAssistRequestsUnread } from '../../services/assistRequests/unread';
import { principalRateLimitSuffix } from '../../services/helperPrincipalTokens';
import { ServiceManagementOffError } from '../../services/serviceManagement';
import { TicketServiceError } from '../../services/ticketService';

export const helperRequestRoutes = new Hono();
const missing = { error: 'Request not found' };

function helperRead(c: Context) {
  const scope = helperDbAccessContext({ orgId: c.get('helperDevice').orgId, partnerId: c.get('auth').helperDevicePartnerId });
  return <T>(fn: () => Promise<T>) => withDbAccessContext(scope, fn);
}

helperRequestRoutes.use('*', async (c, next) => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal');
  const partnerId = c.get('auth').helperDevicePartnerId;
  const settings = c.get('helperSettings');
  const refusal = requestRefusal(device, partnerId, settings, principal);
  if (refusal === 'service_management_off' && c.req.method === 'POST' && /\/requests\/?$/.test(c.req.path)) {
    return c.json({ code: refusal }, 409);
  }
  if (refusal) return c.json({ code: 'requests_unavailable' }, 403);
  return next();
});

helperRequestRoutes.post('/', zValidator('json', assistRequestCreateSchema), async c => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal')!;
  const owner = principalRateLimitSuffix(principal.principalKey);
  if (!await spendFromBucket(c, `assist_req_create:${device.id}:${owner}`, 5, 600, { refundOnReject: true })
    || !await spendFromBucket(c, `assist_req_create_device:${device.id}`, 20, 3600, { refundOnReject: true })) {
    return c.json({ error: TOO_MANY_REQUESTS }, 429);
  }
  try {
    const result = await createAssistRequest(device, principal, c.req.valid('json'), helperRead(c));
    if (!result) return c.json(missing, 404);
    return c.json(result.request, result.created ? 201 : 200);
  } catch (error) {
    if (error instanceof ServiceManagementOffError || (error instanceof TicketServiceError && error.code === 'service_management_off')) {
      return c.json({ code: 'service_management_off' }, 409);
    }
    throw error;
  }
});

function perOwnerMinute(bucket: 'view' | 'read', limit: number): MiddlewareHandler {
  return async (c, next) => {
    const device = c.get('helperDevice');
    const owner = principalRateLimitSuffix(c.get('helperPrincipal')!.principalKey);
    if (!await spendFromBucket(c, `assist_req_${bucket}:${device.id}:${owner}`, limit, 60, { refundOnReject: true })) {
      return c.json({ error: TOO_MANY_REQUESTS }, 429);
    }
    return next();
  };
}

const viewBudget = perOwnerMinute('view', 120);

helperRequestRoutes.get('/', viewBudget, async c => {
  const requests = await listAssistRequests(c.get('helperDevice'), c.get('helperPrincipal')!);
  return c.json({ requests });
});

helperRequestRoutes.get('/unread', viewBudget, async c => {
  const summary = await getAssistRequestsUnread(c.get('helperDevice'), c.get('helperPrincipal')!);
  return c.json(summary);
});

const idParam = zValidator('param', z.object({ id: z.uuid() }));
const readBody = z.object({
  throughSeq: z.string().regex(/^\d{1,19}$/).refine(value => value.length < 19 || value <= '9223372036854775807'),
});
helperRequestRoutes.get('/:id', viewBudget, idParam, zValidator('query', z.object({ since: z.string().max(128).optional() })), async c => {
  const thread = await getAssistRequestThread(c.get('helperDevice'), c.get('helperPrincipal')!,
    c.req.valid('param').id, c.req.valid('query').since);
  return thread ? c.json(thread) : c.json(missing, 404);
});

helperRequestRoutes.post('/:id/replies', idParam, zValidator('json', assistReplySchema), async c => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal')!;
  const owner = principalRateLimitSuffix(principal.principalKey);
  if (!await spendFromBucket(c, `assist_req_reply:${device.id}:${owner}`, 30, 600, { refundOnReject: true })) {
    return c.json({ error: TOO_MANY_REQUESTS }, 429);
  }
  const result = await replyToAssistRequest(device, principal, c.req.valid('param').id, c.req.valid('json'), helperRead(c));
  if (!result) return c.json(missing, 404);
  return c.json(result.body, result.status);
});

helperRequestRoutes.post('/:id/read', perOwnerMinute('read', 60), idParam, zValidator('json', readBody), async c => {
  const result = await readAssistRequest(c.get('helperDevice'), c.get('helperPrincipal')!,
    c.req.valid('param').id, c.req.valid('json').throughSeq, helperRead(c));
  if (!result) return c.json(missing, 404);
  return 'code' in result ? c.json(result, 409) : c.json(result);
});
