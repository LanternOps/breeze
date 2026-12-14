import { ERROR_CODES } from '@breeze/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requesterReplyDedupePrefix } from '../../services/requesterReplyNotifications';
import { zValidator } from '../../lib/validation';
import { requireInteractiveSession, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { markNotificationsReadByDedupeKeyPrefix } from '../../services/userNotifications';
import { getScopedTicketOr404 } from './tickets';

export const ticketReplyNotificationRoutes = new Hono();

ticketReplyNotificationRoutes.post(
  '/:id/reply-notifications/read',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  requireInteractiveSession(),
  zValidator('param', z.object({ id: z.string().guid() })),
  async c => {
    const auth = c.get('auth');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, c.req.valid('param').id);
    if (!ticket) return c.json({ code: 'not_found' }, 404);

    // user_notifications_user_isolation permits this self-update in the request transaction.
    const marked = await markNotificationsReadByDedupeKeyPrefix(
      [auth.user.id], requesterReplyDedupePrefix(ticket.id), [],
    );
    return c.json({ marked });
  },
);
