import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { and, count, eq, isNull } from 'drizzle-orm';
import { db } from '../../db';
import { ticketParts, timeEntries } from '../../db/schema';
import { requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { ticketPartSchema, updateTicketPartSchema, listTimeEntriesQuerySchema, ERROR_CODES } from '@breeze/shared';

const idParam = z.object({ id: z.string().guid() });
const partIdParam = z.object({ id: z.string().guid() });
import {
  addTicketPart, updateTicketPart, deleteTicketPart,
  listTimeEntries, getTicketBillingSummary, getTicketTimeEntryDefaults, TimeEntryServiceError
} from '../../services/timeEntryService';
import { getScopedTicketOr404 } from './tickets';
import { timeActorFrom } from '../timeEntries/timeEntries';
import { ticketMergedResponse } from '../../services/ticketMerge/errors';

// Internal-only (spec D4): parts + per-ticket time data never reach org scope.
export const ticketPartsRoutes = new Hono();

const scopes = requireScope('partner', 'system');
const readPerm = requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action);
const writePerm = requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action);
// Per-ticket time data (entries, minutes, rates, amounts) is time-entry data:
// it needs the same grant as the standalone time list and the billables export.
const timeReadPerm = requirePermission(PERMISSIONS.TIME_ENTRIES_READ.resource, PERMISSIONS.TIME_ENTRIES_READ.action);

function handleServiceError(c: { json: (b: unknown, s: number) => Response }, err: unknown): Response {
  // #8972 W1: a write reached a merged tombstone → 409 with the survivor id.
  const merged = ticketMergedResponse(c, err);
  if (merged) return merged;
  if (err instanceof TimeEntryServiceError) {
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  throw err;
}

// /parts/:id BEFORE the hub's /:id routes — this router mounts first in index.ts.
ticketPartsRoutes.patch('/parts/:id', scopes, writePerm, zValidator('param', partIdParam), zValidator('json', updateTicketPartSchema), async (c) => {
  const auth = c.get('auth');
  const rows = await db.select().from(ticketParts).where(eq(ticketParts.id, c.req.valid('param').id)).limit(1);
  const part = rows[0];
  if (!part || !(await getScopedTicketOr404(auth, part.ticketId))) {
    return c.json({ error: 'Part not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }
  try {
    const updated = await updateTicketPart(part.id, c.req.valid('json'), timeActorFrom(c));
    return c.json({ data: updated });
  } catch (err) {
    return handleServiceError(c, err);
  }
});

ticketPartsRoutes.delete('/parts/:id', scopes, writePerm, zValidator('param', partIdParam), async (c) => {
  const auth = c.get('auth');
  const rows = await db.select().from(ticketParts).where(eq(ticketParts.id, c.req.valid('param').id)).limit(1);
  const part = rows[0];
  if (!part || !(await getScopedTicketOr404(auth, part.ticketId))) {
    return c.json({ error: 'Part not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }
  try {
    await deleteTicketPart(part.id, timeActorFrom(c));
    return c.json({ data: { deleted: true } });
  } catch (err) {
    return handleServiceError(c, err);
  }
});

ticketPartsRoutes.get('/:id/parts', scopes, readPerm, zValidator('param', idParam), async (c) => {
  const auth = c.get('auth');
  const ticket = await getScopedTicketOr404(auth, c.req.valid('param').id);
  if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
  const parts = await db.select().from(ticketParts).where(eq(ticketParts.ticketId, ticket.id));
  return c.json({ data: parts });
});

ticketPartsRoutes.post('/:id/parts', scopes, writePerm, zValidator('param', idParam), zValidator('json', ticketPartSchema), async (c) => {
  const auth = c.get('auth');
  const ticket = await getScopedTicketOr404(auth, c.req.valid('param').id);
  if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
  try {
    const part = await addTicketPart(ticket.id, c.req.valid('json'), timeActorFrom(c));
    return c.json({ data: part }, 201);
  } catch (err) {
    return handleServiceError(c, err);
  }
});

ticketPartsRoutes.get('/:id/time-entries', scopes, readPerm, timeReadPerm, zValidator('param', idParam), zValidator('query', listTimeEntriesQuerySchema), async (c) => {
  const auth = c.get('auth');
  const ticket = await getScopedTicketOr404(auth, c.req.valid('param').id);
  if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
  // Scope by the access-checked ticket, never by a caller-supplied `orgId`:
  // the web client injects the header org selector as `?orgId=`, and when it
  // differs from the ticket's org the list filtered every entry away while the
  // ticket-scoped billing summary still counted them. A ticket-linked entry's
  // org_id always equals its ticket's (time_entries_ticket_org_fk), so pinning
  // the ticket's org is exact and cannot widen access past the ticket check.
  const { orgId: _ignoredOrgId, ticketId: _ignoredTicketId, ...q } = c.req.valid('query');
  const { entries, total } = await listTimeEntries({ ...q, ticketId: ticket.id, orgId: ticket.orgId });
  return c.json({ data: entries, total });
});

ticketPartsRoutes.get('/:id/billing-summary', scopes, readPerm, timeReadPerm, zValidator('param', idParam), async (c) => {
  const auth = c.get('auth');
  const ticket = await getScopedTicketOr404(auth, c.req.valid('param').id);
  if (!ticket) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
  const summary = await getTicketBillingSummary(ticket.id);
  // #6466: getTicketBillingSummary's billableMinutes counts every billable row
  // (COALESCE(billable_minutes, duration_minutes) FILTER (WHERE is_billable)),
  // but the money aggregate beside it additionally filters hourlyRate IS NOT
  // NULL — so a rate-less billable entry inflates the hours next to a blank
  // amount with no explanation. This is a route-local read-only count (not a
  // change to timeEntryService.ts, owned separately by #6568) so the panel can
  // show an explicit "N entries have no rate" indicator instead.
  const [missingRateRow] = await db
    .select({ n: count() })
    .from(timeEntries)
    .where(and(eq(timeEntries.ticketId, ticket.id), eq(timeEntries.isBillable, true), isNull(timeEntries.hourlyRate)));
  const summaryWithMissingRate = {
    ...summary,
    time: { ...summary.time, missingRateCount: missingRateRow?.n ?? 0 }
  };
  // `defaults` (#5321) is what the server would stamp on a new entry for this
  // ticket. The quick-add prefills its rate from it and warns when it is null —
  // a rate-less billable entry is only refused much later, at invoice assembly
  // (ALL_MISSING_RATE 409), by which point the tech has moved on.
  //
  // Advisory only, so it is best-effort: the summary itself never depended on
  // organizations/partner data, and a ticket whose org or partner cannot be
  // resolved must not take the whole panel down. The client then sees
  // `defaults: null` and the quick-add falls back to a blank rate plus its
  // missing-rate warning. An UNEXPECTED fault still propagates as a 500 — only
  // a typed service error is downgraded, and it is logged either way.
  let defaults: Awaited<ReturnType<typeof getTicketTimeEntryDefaults>> | null = null;
  try {
    defaults = await getTicketTimeEntryDefaults(ticket.id, timeActorFrom(c));
  } catch (err) {
    if (!(err instanceof TimeEntryServiceError)) throw err;
    console.error('[tickets.billing-summary] time-entry defaults unavailable', ticket.id, err.code, err.message);
  }
  return c.json({ data: { ...summaryWithMissingRate, defaults } });
});
