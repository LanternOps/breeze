import { canManagePartnerWidePolicies } from '../../services/partnerWideAccess';
import { Hono } from 'hono';
import { heldSendHttpResponse, isEmailSendHeldError } from '../../services/emailDomains/heldSend';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { requireScope, requirePermission, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import {
  createManualInvoiceSchema, updateInvoiceSchema, manualLineSchema, catalogLineSchema,
  bundleLineSchema, updateLineSchema, listInvoicesQuerySchema, billingListTotalsQuerySchema, changeCurrencySchema
} from '@breeze/shared';
import {
  createManualInvoice, getInvoice, listInvoices, addManualLine, addCatalogLine, addBundleLine,
  updateLine, removeLine, deleteDraftInvoice, updateInvoice, updateIssuedDueDate,
  changeInvoiceCurrency, refreshDraftTimeLines, getInvoiceSourceChanges, takeOverSourceChanges, takeOverTimeHours, getOwnedInvoiceOr404, requireInvoiceAccess
} from '../../services/invoiceService';
import { readInvoiceSource, type InvoiceSourceReader } from '../../services/invoiceSource';
import { contractAccessConditions } from '../../services/contractListQuery';
import { countInvoices, getInvoiceTotals } from '../../services/invoiceListQuery';
import { assembleCustomerInvoiceDocument } from '../../services/customerDocument';
import { writeRouteAudit } from '../../services/auditEvents';
import { auditBillingDocument } from '../../services/billingDocumentAudit';
import { InvoiceServiceError, type InvoiceActor } from '../../services/invoiceTypes';
import { resolveInvoiceBranding } from '../../services/quoteBranding';
import { shownSourceChanges } from '../../services/invoiceSourceChangesSchema';

export const invoiceCrudRoutes = new Hono();
const scopes = requireScope('partner', 'system');
const readPerm = requirePermission(PERMISSIONS.INVOICES_READ.resource, PERMISSIONS.INVOICES_READ.action);
const writePerm = requirePermission(PERMISSIONS.INVOICES_WRITE.resource, PERMISSIONS.INVOICES_WRITE.action);
const idParam = z.object({ id: z.string().guid() });
const lineParam = z.object({ id: z.string().guid(), lineId: z.string().guid() });
/** `changes` takes over everything that the question named (hours, price, work that comes off); `lines` only hours. */
const takeOverSourceChangesSchema = z.object({ changes: shownSourceChanges.refine((lines) => lines.length > 0, 'name a line') }).strict();
const takeOverTimeHoursSchema = z.object({
  lines: z.array(z.object({ lineId: z.string().guid(), entryQuantity: z.string().regex(/^\d{1,8}(\.\d{1,2})?$/) })).min(1).max(1000)
    .refine((lines) => new Set(lines.map((l) => l.lineId)).size === lines.length, 'a line is named twice'),
});
/** The audit entry of a take-over, for one invoice and for the bulk issue. */
export const sourceChangesAudit = (result: Awaited<ReturnType<typeof takeOverSourceChanges>>, more: Record<string, unknown> = {}) => ({
  orgId: result.orgId,
  action: 'invoice.source_lines.taken_over',
  resourceType: 'invoice',
  resourceId: result.invoiceId,
  details: { ...more, lines: result.changes.map((c) => ({
    lineId: c.lineId, kind: c.kind,
    from: { quantity: c.lineQuantity, unitPrice: c.lineUnitPrice, total: c.lineTotal },
    to: c.sourceTotal === null ? null : { quantity: c.sourceQuantity, unitPrice: c.sourceUnitPrice, total: c.sourceTotal },
  })) },
});
const dueDateSchema = z.object({
  dueDate: z.string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
    .refine((s) => {
      // The regex alone accepts non-calendar dates like 2026-13-40 — Date parses
      // those by rolling over into the next month/year, so round-trip the parsed
      // date back to a YYYY-MM-DD string and require it to match verbatim. A
      // rolled-over date silently reaches the invoiceService update and 500s at
      // the Postgres DATE column instead of failing validation here.
      const d = new Date(`${s}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
    }, 'invalid calendar date'),
});

export function invoiceActorFrom(c: { get: (k: string) => unknown }): InvoiceActor {
  const auth = c.get('auth') as AuthContext;
  const perms = c.get('permissions') as UserPermissions | undefined;
  // These routes require partner/system scope, where allowedSiteIds is undefined
  // (unrestricted) — threading it is a no-op today but keeps the actor honest if an
  // org/site-scoped token is ever admitted here.
  return { userId: auth.user.id, partnerId: auth.partnerId ?? null, accessibleOrgIds: auth.accessibleOrgIds, allowedSiteIds: auth.allowedSiteIds, partnerWide: canManagePartnerWidePolicies(auth),
    seesAllTime: auth.user.isPlatformAdmin || (!!perms && hasPermission(perms, '*', '*')) };
}
/** The contract and the quote behind an invoice are named only to a caller who may open them. */
function sourceReaderFrom(c: { get: (k: string) => unknown }): InvoiceSourceReader {
  const perms = c.get('permissions') as UserPermissions | undefined;
  const may = (p: { resource: string; action: string }) => !!perms && hasPermission(perms, p.resource, p.action);
  const actor = invoiceActorFrom(c);
  return {
    contractReadable: may(PERMISSIONS.CONTRACTS_READ) ? contractAccessConditions({}, actor) : undefined,
    canReadQuotes: may(PERMISSIONS.QUOTES_READ),
    allowedSiteIds: actor.allowedSiteIds,
  };
}
export function handleServiceError(
  c: { json: (b: unknown, s: number, h?: Record<string, string>) => Response },
  err: unknown,
): Response {
  if (err instanceof InvoiceServiceError) {
    return c.json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, err.status);
  }
  // #12249: a held send (daily cap, or a suspended sending domain) is a clear
  // 4xx, not a 500. issueInvoice commits in its own transaction, so an issued
  // invoice stays issued either way; the send can be retried after retryAt.
  if (isEmailSendHeldError(err)) {
    const held = heldSendHttpResponse(err);
    return c.json(held.body, held.status, held.headers);
  }
  throw err;
}

invoiceCrudRoutes.get('/', scopes, readPerm, zValidator('query', listInvoicesQuerySchema), async (c) => {
  try {
    const { includeTotal, ...query } = c.req.valid('query');
    const actor = invoiceActorFrom(c);
    const data = await listInvoices(query, actor);
    return c.json(includeTotal ? { data, total: await countInvoices(query, actor) } : { data });
  }
  catch (err) { return handleServiceError(c, err); }
});
// Before /:id. Totals of the whole book in the organization in view: same scope,
// permission and row access as the list, but none of the list's filters.
invoiceCrudRoutes.get('/totals', scopes, readPerm, zValidator('query', billingListTotalsQuerySchema), async (c) => {
  try { return c.json({ data: await getInvoiceTotals(c.req.valid('query'), invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.post('/', scopes, writePerm, zValidator('json', createManualInvoiceSchema), async (c) => {
  try {
    const invoice = await createManualInvoice(c.req.valid('json'), invoiceActorFrom(c));
    auditBillingDocument(c, 'invoice', 'create', invoice);
    return c.json({ data: invoice });
  } catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.get('/:id', scopes, readPerm, zValidator('param', idParam), async (c) => {
  try {
    const detail = await getInvoice(c.req.valid('param').id, invoiceActorFrom(c));
    // Branding (partner name/logo, accent, seller, footer) lets the in-app Preview
    // render the customer-facing document without a second round-trip — the same
    // partner/portal source the invoice PDF resolves, so the two brand identically.
    // Theme / page size go through the ONE invoice presentation resolver
    // (#6227): the invoice's issue-time snapshot, or the partner's live values
    // for a draft — the same answer the public customer view gives.
    const branding = await resolveInvoiceBranding(detail.invoice);
    const source = await readInvoiceSource(detail.invoice, sourceReaderFrom(c));
    return c.json({ data: { ...detail, branding, source } });
  } catch (err) { return handleServiceError(c, err); }
});
// GET /:id/customer-view — the staff Preview's read of the CUSTOMER document
// (#9402): exactly what the portal and the public link render, from the one
// assembler. Same middleware and the same org + site ownership check as GET /:id,
// so access is exactly "can read this invoice". Side-effect free: no markViewed,
// no token minted or returned, no audit row (it reads what GET /:id already can).
// Drafts are served (staff mode), previewing what issuing will freeze.
invoiceCrudRoutes.get('/:id/customer-view', scopes, readPerm, zValidator('param', idParam), async (c) => {
  try {
    const inv = await getOwnedInvoiceOr404(c.req.valid('param').id);
    requireInvoiceAccess(invoiceActorFrom(c), inv);
    return c.json({ data: await assembleCustomerInvoiceDocument(inv, 'staff') });
  } catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.patch('/:id', scopes, writePerm, zValidator('param', idParam), zValidator('json', updateInvoiceSchema), async (c) => {
  try { return c.json({ data: await updateInvoice(c.req.valid('param').id, c.req.valid('json'), invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.delete('/:id', scopes, writePerm, zValidator('param', idParam), async (c) => {
  try {
    const deleted = await deleteDraftInvoice(c.req.valid('param').id, invoiceActorFrom(c));
    auditBillingDocument(c, 'invoice', 'delete', deleted);
    return c.json({ data: { ok: true } });
  }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.post('/:id/lines', scopes, writePerm, zValidator('param', idParam), zValidator('json', manualLineSchema), async (c) => {
  try { return c.json({ data: await addManualLine(c.req.valid('param').id, c.req.valid('json'), invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.post('/:id/lines/catalog', scopes, writePerm, zValidator('param', idParam), zValidator('json', catalogLineSchema), async (c) => {
  try { const b = c.req.valid('json'); return c.json({ data: await addCatalogLine(c.req.valid('param').id, b.catalogItemId, b.quantity, invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.post('/:id/lines/bundle', scopes, writePerm, zValidator('param', idParam), zValidator('json', bundleLineSchema), async (c) => {
  try { const b = c.req.valid('json'); return c.json({ data: await addBundleLine(c.req.valid('param').id, b.bundleId, b.quantity, invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
// Draft-only atomic change-currency op (#3774) — the ONLY mutation path for a
// document's stamped currency. CURRENCY_LOCKED (409) when monetary lines exist
// and clearLines wasn't passed; clearLines deletes lines + restamps atomically.
invoiceCrudRoutes.post('/:id/currency', scopes, writePerm, zValidator('param', idParam), zValidator('json', changeCurrencySchema), async (c) => {
  try { return c.json({ data: await changeInvoiceCurrency(c.req.valid('param').id, c.req.valid('json'), invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.patch('/:id/due-date', scopes, writePerm, zValidator('param', idParam), zValidator('json', dueDateSchema), async (c) => {
  try {
    const { invoice, audit } = await updateIssuedDueDate(c.req.valid('param').id, c.req.valid('json').dueDate, invoiceActorFrom(c));
    writeRouteAudit(c, {
      orgId: audit.orgId,
      action: 'invoice.due_date.updated',
      resourceType: 'invoice',
      resourceId: audit.invoiceId,
      details: { oldDueDate: audit.oldDueDate, newDueDate: audit.newDueDate },
    });
    return c.json({ data: invoice });
  } catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.patch('/:id/lines/:lineId', scopes, writePerm, zValidator('param', lineParam), zValidator('json', updateLineSchema), async (c) => {
  try { const p = c.req.valid('param'); return c.json({ data: await updateLine(p.id, p.lineId, c.req.valid('json'), invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
// #8606: draft-only "Refresh from time entries". Re-reads each time-entry
// line's source entry; never changes quantities, prices or totals. Returns the
// per-line outcome (refreshed / unchanged / skipped + reason / quantityDrifted).
invoiceCrudRoutes.post('/:id/refresh-time-lines', scopes, writePerm, zValidator('param', idParam), async (c) => {
  try {
    const result = await refreshDraftTimeLines(c.req.valid('param').id, invoiceActorFrom(c));
    writeRouteAudit(c, {
      orgId: result.orgId,
      action: 'invoice.time_lines.refreshed',
      resourceType: 'invoice',
      resourceId: result.invoiceId,
      details: { ...result.summary },
    });
    return c.json({ data: result });
  } catch (err) { return handleServiceError(c, err); }
});
// #15335: before a draft is issued, the lines whose time entry was corrected
// since. Taking the hours over is the caller's choice, line by line.
// `changes` names every difference, `lines` only the hours, for a page that knows no other.
invoiceCrudRoutes.get('/:id/time-changes', scopes, readPerm, zValidator('param', idParam), async (c) => {
  try { return c.json({ data: await getInvoiceSourceChanges(c.req.valid('param').id, invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.post('/:id/time-changes', scopes, writePerm, zValidator('param', idParam), zValidator('json', z.union([takeOverSourceChangesSchema, takeOverTimeHoursSchema])), async (c) => {
  try {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    if ('changes' in body) {
      const result = await takeOverSourceChanges(id, body.changes, invoiceActorFrom(c));
      writeRouteAudit(c, sourceChangesAudit(result));
      return c.json({ data: result });
    }
    const result = await takeOverTimeHours(id, body.lines, invoiceActorFrom(c));
    writeRouteAudit(c, {
      orgId: result.orgId,
      action: 'invoice.time_lines.hours_taken_over',
      resourceType: 'invoice',
      resourceId: result.invoiceId,
      details: { lines: result.lines.map(({ lineId, timeEntryId, lineQuantity, entryQuantity }) => ({ lineId, timeEntryId, from: lineQuantity, to: entryQuantity })) },
    });
    return c.json({ data: result });
  } catch (err) { return handleServiceError(c, err); }
});
invoiceCrudRoutes.delete('/:id/lines/:lineId', scopes, writePerm, zValidator('param', lineParam), async (c) => {
  try { const p = c.req.valid('param'); return c.json({ data: await removeLine(p.id, p.lineId, invoiceActorFrom(c)) }); }
  catch (err) { return handleServiceError(c, err); }
});
