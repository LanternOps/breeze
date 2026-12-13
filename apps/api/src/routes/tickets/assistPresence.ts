import { ERROR_CODES } from '@breeze/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { db } from '../../db';
import { assistRequests } from '../../db/schema';
import { zValidator } from '../../lib/validation';
import { requireInteractiveSession, requirePermission, requireScope, withAuthDbAccessContext } from '../../middleware/auth';
import { spendFromBucket, TOO_MANY_REQUESTS } from '../../middleware/rateLimitBudget';
import { clearAssistPresence, setAssistPresence } from '../../services/assistRequests/presence';
import { assistStaffName } from '../../services/assistRequests/staffName';
import { PERMISSIONS } from '../../services/permissions';
import { actorFrom, getScopedTicketOr404 } from './tickets';

export const ticketAssistPresenceRoutes = new Hono();

const idParam = zValidator('param', z.object({ id: z.string().guid() }));
const claim = z.string().uuid().optional();
const leaveQuery = zValidator('query', z.object({ claim }));
const joinQuery = zValidator('query', z.object({
  renew: z.literal('1').optional(),
  takeover: z.literal('1').optional(),
  switch: z.literal('1').optional(),
  claim,
  client: z.enum(['web', 'mobile']).optional(),
})
  .refine(q => !q.renew || !(q.takeover || q.switch), 'Cannot take over or switch on renewal')
  .refine(q => !q.claim || !!q.renew, 'A claim requires renewal')
  .refine(q => !(q.takeover || q.switch) || !!q.client, 'Takeover and switch require a client')
  .refine(q => !q.renew || !q.client || !!q.claim, 'Renewal with a client requires a claim'));
const ticketWrite = requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action);
const staffScope = requireScope('organization', 'partner', 'system');
const interactive = requireInteractiveSession();

class PresenceBudgetUnavailable extends Error {}

function unavailable(c: Context) {
  c.header('Retry-After', '30');
  return c.json({ code: 'presence_unavailable' }, 503);
}

ticketAssistPresenceRoutes.put('/:id/assist-presence', staffScope, ticketWrite, interactive, idParam, joinQuery, async c => {
  const auth = c.get('auth');
  if (auth.scope === 'organization' && !auth.orgId) {
    return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }
  const { id } = c.req.valid('param');
  const target = await withAuthDbAccessContext(auth, async () => {
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return null;
    const [request] = await db.select({ id: assistRequests.id }).from(assistRequests)
      .where(and(eq(assistRequests.ticketId, ticket.id), eq(assistRequests.orgId, ticket.orgId), isNull(assistRequests.foldedIntoRequestId)))
      .limit(1);
    if (!request) return { code: 'not_assist_ticket' } as const;
    if (ticket.status === 'closed') return { code: 'ticket_closed' } as const;
    return { ticketId: ticket.id };
  });
  if (!target) return c.json({ code: 'not_found' }, 404);
  if ('code' in target) return c.json({ code: target.code }, 409);

  const actor = actorFrom(c);
  try {
    const admitted = await spendFromBucket(c, `assist:join:${actor.userId}:${target.ticketId}`, 12, 60, {
      refundOnReject: true,
      onStoreUnavailable: cause => { throw new PresenceBudgetUnavailable('Presence budget unavailable', { cause }); },
    });
    if (!admitted) return c.json({ error: TOO_MANY_REQUESTS }, 429);
  } catch (error) {
    if (error instanceof PresenceBudgetUnavailable) return unavailable(c);
    throw error;
  }

  const name = assistStaffName(actor.name) ?? '';
  const query = c.req.valid('query');
  const result = await setAssistPresence(target.ticketId, actor.userId, name, query.renew
    ? { mode: 'renew', claimId: query.claim ?? null }
    : { mode: 'join', takeover: !!query.takeover, switchTicket: !!query.switch, client: query.client ?? null });
  if (!result) return unavailable(c);
  if (!('code' in result)) return c.json(result);
  if (result.code !== 'live_elsewhere') return c.json(result, 409);

  const other = await withAuthDbAccessContext(auth, () => getScopedTicketOr404(auth, result.ticketId));
  return c.json({ code: result.code, ticket: other ? { id: other.id, number: other.ticketNumber } : null }, 409);
});

ticketAssistPresenceRoutes.delete('/:id/assist-presence', staffScope, ticketWrite, interactive, idParam, leaveQuery, async c => {
  const auth = c.get('auth');
  if (auth.scope === 'organization' && !auth.orgId) {
    return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }
  const { id } = c.req.valid('param');
  const ticket = await withAuthDbAccessContext(auth, () => getScopedTicketOr404(auth, id));
  if (!ticket) return c.json({ code: 'not_found' }, 404);
  await clearAssistPresence(ticket.id, auth.user.id, c.req.valid('query').claim ?? null);
  return c.body(null, 204);
});
