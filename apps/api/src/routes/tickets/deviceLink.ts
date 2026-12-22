import { Hono } from 'hono';
import { z } from 'zod';
import { confirmTicketDeviceSchema, ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { requireInteractiveSession, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { confirmTicketDevice } from '../../services/ticketDeviceConfirm';
import { actorFrom, getScopedTicketOr404, handleServiceError } from './tickets';

const idParam = z.object({ id: z.string().guid() });

export const ticketDeviceLinkRoutes = new Hono();

// POST /tickets/:id/device/confirm — a technician vouches for the device linked
// to the ticket (AI-run helpdesk loop W03, W00 C5). A person must be doing
// this: an API key or MCP token is refused before any lookup.
ticketDeviceLinkRoutes.post(
  '/:id/device/confirm',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  requireInteractiveSession(),
  zValidator('param', idParam),
  zValidator('json', confirmTicketDeviceSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    // Also applies the caller's site axis to the ticket's current device.
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    try {
      const data = await confirmTicketDevice(id, body, actorFrom(c));
      return c.json({ data });
    } catch (err) {
      return handleServiceError(c, err);
    }
  },
);
