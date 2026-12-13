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
const joinQuery = zValidator('query', z.object({ renew: z.literal('1').optional() }));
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
  const result = await setAssistPresence(target.ticketId, actor.userId, name, c.req.valid('query').renew === '1'
    ? { mode: 'renew', claimId: null }
    : { mode: 'join', takeover: false, switchTicket: false, client: null });
  if (!result) return unavailable(c);
  return 'code' in result ? c.json(result, 409) : c.json(result);
});

ticketAssistPresenceRoutes.delete('/:id/assist-presence', staffScope, ticketWrite, interactive, idParam, async c => {
  const auth = c.get('auth');
  if (auth.scope === 'organization' && !auth.orgId) {
    return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }
  const { id } = c.req.valid('param');
  const ticket = await withAuthDbAccessContext(auth, () => getScopedTicketOr404(auth, id));
  if (!ticket) return c.json({ code: 'not_found' }, 404);
  await clearAssistPresence(ticket.id, auth.user.id, null);
  return c.body(null, 204);
});
