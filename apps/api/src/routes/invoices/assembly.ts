import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { authMiddleware, requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { assembleFromOrgSchema, assembleFromTicketQuerySchema, bulkInvoiceIdsSchema } from '@breeze/shared';
import { assembleDraftFromOrg, assembleDraftFromTicket } from '../../services/invoiceService';
import { NO_DRAFTS_SEEN, draftsOfContracts, listTicketInvoices, type AssemblyActor } from '../../services/invoiceAssemblyReview';
import { invoiceActorFrom, handleServiceError } from './invoices';

export const invoiceAssemblyRoutes = new Hono();
// Mounted at the api root via `api.route('/', ...)`, so auth is applied PER-ROUTE
// below — NOT via `use('*', authMiddleware)`. A wildcard middleware on a router
// mounted at '/' runs for every request that reaches it, including sibling routes
// registered later (e.g. the public agent-binary download endpoint), which then
// 401s. That was the #1383 regression. Each route already depends on c.get('auth'),
// so authMiddleware simply leads each route's middleware chain.
const scopes = requireScope('partner', 'system');
const writePerm = requirePermission(PERMISSIONS.INVOICES_WRITE.resource, PERMISSIONS.INVOICES_WRITE.action);
const readPerm = requirePermission(PERMISSIONS.INVOICES_READ.resource, PERMISSIONS.INVOICES_READ.action);

/** The drafts that the person was shown before this press. Absent: a page that does not ask. */
const draftsSeen = z.string().regex(new RegExp(`^(${NO_DRAFTS_SEEN}|[0-9a-f]{64})$`)).optional();

const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** What the answer may name: the records this caller can open themselves. */
function assemblyActorFrom(c: { get: (k: string) => unknown }): AssemblyActor {
  const perms = c.get('permissions') as UserPermissions | undefined;
  const may = (p: { resource: string; action: string }) => !!perms && hasPermission(perms, p.resource, p.action);
  const actor = invoiceActorFrom(c);
  return { ...actor, allowedSiteIds: actor.allowedSiteIds, readsInvoices: may(PERMISSIONS.INVOICES_READ), readsTime: may(PERMISSIONS.TIME_ENTRIES_READ), readsTickets: may(PERMISSIONS.TICKETS_READ) };
}

// Mounted at top level so the paths read /orgs/:orgId/invoices/assemble and /tickets/:ticketId/invoice
invoiceAssemblyRoutes.post('/orgs/:orgId/invoices/assemble', authMiddleware, scopes, writePerm,
  zValidator('param', z.object({ orgId: z.string().guid() })),
  zValidator('json', assembleFromOrgSchema.omit({ orgId: true }).extend({ draftsSeen })),
  async (c) => {
    try { const orgId = c.req.valid('param').orgId; const b = c.req.valid('json');
      return c.json({ data: await assembleDraftFromOrg({ orgId, ...b }, assemblyActorFrom(c)) }); }
    catch (err) { return handleServiceError(c, err); }
  });
invoiceAssemblyRoutes.post('/tickets/:ticketId/invoice', authMiddleware, scopes, writePerm,
  zValidator('param', z.object({ ticketId: z.string().guid() })),
  zValidator('query', assembleFromTicketQuerySchema),
  async (c) => {
    try {
      const { currencyCode } = c.req.valid('query');
      // An older page sends no body, which a JSON validator would refuse.
      const body = await c.req.text();
      const answer = z.object({ draftsSeen }).safeParse(body ? parseJson(body) : {});
      if (!answer.success) return c.json({ error: 'Invalid request body', code: 'VALIDATION_ERROR' }, 400);
      return c.json({ data: await assembleDraftFromTicket(c.req.valid('param').ticketId, assemblyActorFrom(c), { currencyCode, draftsSeen: answer.data.draftsSeen }) });
    }
    catch (err) { return handleServiceError(c, err); }
  });
// The drafts and invoices that bill work of this ticket.
invoiceAssemblyRoutes.get('/tickets/:ticketId/invoices', authMiddleware, scopes, readPerm,
  zValidator('param', z.object({ ticketId: z.string().guid() })),
  async (c) => {
    try { return c.json({ data: await listTicketInvoices(c.req.valid('param').ticketId, invoiceActorFrom(c)) }); }
    catch (err) { return handleServiceError(c, err); }
  });
// Before chosen drafts are deleted: the ids of those that hold the billing period
// of a contract. Two segments, so that no `/invoices/:id` route takes it.
invoiceAssemblyRoutes.get('/invoices/drafts/of-contracts', authMiddleware, scopes, readPerm,
  zValidator('query', z.object({ ids: z.string().transform((ids) => ids.split(',')).pipe(bulkInvoiceIdsSchema.shape.ids) })),
  async (c) => {
    try { return c.json({ data: await draftsOfContracts(c.req.valid('query').ids, invoiceActorFrom(c)) }); }
    catch (err) { return handleServiceError(c, err); }
  });
