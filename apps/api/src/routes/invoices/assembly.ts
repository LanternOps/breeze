import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { authMiddleware, requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { assembleFromOrgSchema, assembleFromTicketQuerySchema, bulkInvoiceIdsSchema } from '@breeze/shared';
import { assembleDraftFromOrg, assembleDraftFromTicket } from '../../services/invoiceService';
import { draftsOfContracts } from '../../services/invoiceAssemblyReview';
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

// Mounted at top level so the paths read /orgs/:orgId/invoices/assemble and /tickets/:ticketId/invoice
invoiceAssemblyRoutes.post('/orgs/:orgId/invoices/assemble', authMiddleware, scopes, writePerm,
  zValidator('param', z.object({ orgId: z.string().guid() })),
  zValidator('json', assembleFromOrgSchema.omit({ orgId: true })),
  async (c) => {
    try { const orgId = c.req.valid('param').orgId; const b = c.req.valid('json');
      return c.json({ data: await assembleDraftFromOrg({ orgId, ...b }, invoiceActorFrom(c)) }); }
    catch (err) { return handleServiceError(c, err); }
  });
invoiceAssemblyRoutes.post('/tickets/:ticketId/invoice', authMiddleware, scopes, writePerm,
  zValidator('param', z.object({ ticketId: z.string().guid() })),
  zValidator('query', assembleFromTicketQuerySchema),
  async (c) => {
    try {
      const { currencyCode } = c.req.valid('query');
      return c.json({ data: await assembleDraftFromTicket(c.req.valid('param').ticketId, invoiceActorFrom(c), { currencyCode }) });
    }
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
