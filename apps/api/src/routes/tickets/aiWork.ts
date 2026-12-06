import { Hono } from 'hono';
import { z } from 'zod';
import { ERROR_CODES, ticketWorkGoalSchema } from '@breeze/shared';
import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { zValidator } from '../../lib/validation';
import { dbAccessContextFromAuth, requireInteractiveSession, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { confirmTicketDevice } from '../../services/ticketDeviceConfirm';
import { actorFrom, getScopedTicketOr404, handleServiceError } from './tickets';

const idParam = z.object({ id: z.string().guid() });
const runParam = z.object({ id: z.string().guid(), runId: z.string().guid() });
const bodySchema = z.object({ goal: ticketWorkGoalSchema.optional() }).strict();

export const ticketAiWorkRoutes = new Hono();

// POST /tickets/:id/ai-work — the Diagnose button (AI-run helpdesk loop W04,
// #4176). A press is a technician's attestation of the linked device, so a
// person must be doing it: an API key or MCP token is refused before any
// lookup. The press first confirms the device through the one confirm
// writer (W00 C5), committed in its own transaction under the caller's RLS
// context so the launcher's separate connection (and every later re-check,
// which passes no attestedBy) sees it; then it launches a ticket_work run as
// the technician. If the launch is refused the confirmation stands: the
// technician did confirm the device.
//
// The run reads the linked device and writes what it found onto the ticket,
// so the press also needs the caller's own read access to that device:
// devices:read, plus the same org/site device gate the AI chat tools apply
// (verifyDeviceAccess). Both refuse with 403 before the confirm or any run
// row is written. The automatic launch from a triage proposal has no human
// caller and does not pass through this route.
ticketAiWorkRoutes.post(
  '/:id/ai-work',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  requireInteractiveSession(),
  zValidator('param', idParam),
  zValidator('json', bodySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { goal } = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    // Also applies the caller's site axis to the ticket's current device.
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    if (ticket.deviceId) {
      // Lazy, like the launcher below: keeps the AI tool graph off this router's import path.
      const { verifyDeviceAccess } = await import('../../services/aiTools');
      const access = await verifyDeviceAccess(ticket.deviceId, auth);
      if ('error' in access) {
        return c.json({ error: 'Device access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
      }
    }

    const actor = actorFrom(c);
    try {
      if (ticket.deviceId) {
        const deviceId = ticket.deviceId;
        await runOutsideDbContext(() =>
          withDbAccessContext(dbAccessContextFromAuth(auth), () => confirmTicketDevice(id, { deviceId }, actor)));
      }
      // Lazy: keeps the run-admission graph off the ticket router's import path.
      const { launchTicketWorkRun } = await import('../../services/aiAgents/ticketWorkLauncher');
      const result = await runOutsideDbContext(() => launchTicketWorkRun({
        orgId: ticket.orgId,
        ticketId: id,
        trigger: { kind: 'technician', userId: actor.userId, ...(goal ? { goal } : {}) },
      }));
      if (!result.launched) {
        return c.json({ error: 'Device diagnosis could not start', code: 'TICKET_WORK_REFUSED', reason: result.reason }, 409);
      }
      return c.json({ data: { runId: result.runId } }, 202);
    } catch (err) {
      return handleServiceError(c, err);
    }
  },
);

// GET /tickets/:id/ai-work — the ticket's diagnosis runs, newest first (AI-run
// helpdesk loop W05, #4176). Gated like the ticket's AI drafts (aiDrafts.ts):
// tickets:read and the scoped ticket, which applies the caller's site axis to
// the ticket's CURRENT device. Each run is then read on its OWN device's site
// and device (ticketWorkReads `caller`), since the ticket may since have been
// relinked. Not ai_agents:read: a technician who can read the ticket sees its
// diagnosis and decides its cards from the ticket.

/** The caller's site and exact-device axes, applied to each run's own device. */
function readCaller(auth: Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>) {
  return { allowedSiteIds: auth.allowedSiteIds, allowedDeviceIds: auth.allowedDeviceIds };
}

ticketAiWorkRoutes.get(
  '/:id/ai-work',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    // Lazy: keeps the run-trace graph off the ticket router's import path.
    const { listTicketWorkRuns } = await import('../../services/aiAgents/ticketWorkReads');
    return c.json({ data: await listTicketWorkRuns({ orgId: ticket.orgId, ticketId: id, caller: readCaller(auth) }) });
  },
);

// GET /tickets/:id/ai-work/runs/:runId — one diagnosis run, in the shape the
// run card polls. The run must be on THIS ticket, in the ticket's org, a
// ticket_work run, and on a device inside the caller's site and device axes;
// any miss is a bare 404, so a URL carrying another org's or another ticket's
// run id, or a run on a device the caller cannot read, learns nothing.
ticketAiWorkRoutes.get(
  '/:id/ai-work/runs/:runId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', runParam),
  async (c) => {
    const auth = c.get('auth');
    const { id, runId } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    const { loadTicketWorkRunForTicket } = await import('../../services/aiAgents/ticketWorkReads');
    const run = await loadTicketWorkRunForTicket({
      orgId: ticket.orgId,
      ticketId: id,
      runId,
      userId: auth.user.id,
      orgCondition: auth.orgCondition(actionIntents.orgId),
      caller: readCaller(auth),
    });
    if (!run) return c.json({ error: 'Run not found', code: ERROR_CODES.NOT_FOUND }, 404);
    return c.json({ data: run });
  },
);
