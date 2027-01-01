import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { requireScope, requirePermission, dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { BULK_ID_LIMIT, bulkInvoiceIdsSchema, bulkVoidInvoicesSchema } from '@breeze/shared';
import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { runBulkIsolated } from '../../lib/bulkOps';
import { deleteDraftInvoice, getInvoiceTimeChanges, issueInvoice, takeOverTimeHours, voidInvoice } from '../../services/invoiceService';
import { draftsWithTimeLines } from '../../services/invoiceListQuery';
import type { InvoiceTimeChange } from '../../services/invoiceTimeLineRefresh';
import { invoiceActorFrom, handleServiceError } from './invoices';
import { assertBillingEnabledForPartner } from '../../services/billingEnabled';
import { InvoiceServiceError, type InvoiceServiceErrorCode } from '../../services/invoiceTypes';
import { auditBillingDocument } from '../../services/billingDocumentAudit';
import { writeRouteAudit } from '../../services/auditEvents';

export const invoiceBulkRoutes = new Hono();
const scopes = requireScope('partner', 'system');
const readPerm = requirePermission(PERMISSIONS.INVOICES_READ.resource, PERMISSIONS.INVOICES_READ.action);
const writePerm = requirePermission(PERMISSIONS.INVOICES_WRITE.resource, PERMISSIONS.INVOICES_WRITE.action);
// Per-item errors would be tallied as 'skipped'; the master switch answers 404 for the whole call.
const assertBulkBillingEnabled = (c: { get: (k: string) => unknown }) =>
  assertBillingEnabledForPartner((c.get('auth') as AuthContext).partnerId,
    (m, s, code) => new InvoiceServiceError(m, s, code as InvoiceServiceErrorCode));
const sendPerm = requirePermission(PERMISSIONS.INVOICES_SEND.resource, PERMISSIONS.INVOICES_SEND.action);

invoiceBulkRoutes.post('/bulk-delete', scopes, writePerm, zValidator('json', bulkInvoiceIdsSchema), async (c) => {
  try {
    await assertBulkBillingEnabled(c);
    const ctx = dbAccessContextFromAuth(c.get('auth') as AuthContext);
    const actor = invoiceActorFrom(c);
    const { ids } = c.req.valid('json');
    // Each item is audited after its own transaction commits; skipped/failed ids are not.
    return c.json({ data: await runBulkIsolated(ctx, ids, (id) => deleteDraftInvoice(id, actor),
      async (_id, deleted) => auditBillingDocument(c, 'invoice', 'delete', deleted, { bulk: true })) });
  } catch (err) { return handleServiceError(c, err); }
});

/** A line as the question showed it: the hours on the invoice, and those on the timesheet. */
const hours = z.string().regex(/^\d{1,8}(\.\d{1,2})?$/);
const shownLines = z.array(z.object({ lineId: z.string().guid(), lineQuantity: hours, entryQuantity: hours })).max(1000).default([]);
/** What the person answered for a draft whose hours were corrected: lines that take the hours of the timesheet, lines that keep theirs. */
const bulkIssueSchema = bulkInvoiceIdsSchema.extend({
  timeChanges: z.array(
    z.object({ invoiceId: z.string().guid(), take: shownLines, keep: shownLines })
      .refine(({ take, keep }) => new Set([...take, ...keep].map((l) => l.lineId)).size === take.length + keep.length, 'a line is named twice'),
  ).max(BULK_ID_LIMIT).default([])
    .refine((answers) => new Set(answers.map((a) => a.invoiceId)).size === answers.length, 'an invoice is named twice'),
}).refine(({ ids, timeChanges }) => timeChanges.every((a) => ids.includes(a.invoiceId)), { path: ['timeChanges'], message: 'an answer for an invoice that is not in ids' });
type ShownLine = z.infer<typeof shownLines>[number];

/**
 * Are the differences exactly the ones that were shown, with the same hours on
 * both sides? One that is gone counts too: the draft may bill other hours now
 * than those the person chose to keep.
 */
const sameAsShown = (changes: readonly InvoiceTimeChange[], shown: readonly ShownLine[]): boolean =>
  changes.length === shown.length && changes.every((change) => shown.some((line) => line.lineId === change.lineId
    && Number(line.lineQuantity) === Number(change.lineQuantity) && Number(line.entryQuantity) === Number(change.entryQuantity)));

// Before the ticked drafts are issued (#15335): those whose time entries were
// corrected since, each with its lines, in one request. A GET, so the limit is the bulk's own.
invoiceBulkRoutes.get('/bulk-time-changes', scopes, readPerm,
  zValidator('query', z.object({ ids: z.string().transform((ids) => ids.split(',')).pipe(bulkInvoiceIdsSchema.shape.ids) })), async (c) => {
    try {
      await assertBulkBillingEnabled(c);
      const actor = invoiceActorFrom(c);
      const data: Array<{ invoiceId: string; lines: InvoiceTimeChange[] }> = [];
      for (const invoiceId of await draftsWithTimeLines(c.req.valid('query').ids, actor)) {
        const lines = await getInvoiceTimeChanges(invoiceId, actor);
        if (lines.length > 0) data.push({ invoiceId, lines });
      }
      return c.json({ data });
    } catch (err) { return handleServiceError(c, err); }
  });

// A draft whose hours differ from the timesheet is issued only with an answer to
// exactly those hours. Without one it is skipped and named in `leftOutForHours`.
invoiceBulkRoutes.post('/bulk-issue', scopes, sendPerm, zValidator('json', bulkIssueSchema), async (c) => {
  try {
    await assertBulkBillingEnabled(c);
    const ctx = dbAccessContextFromAuth(c.get('auth') as AuthContext);
    const actor = invoiceActorFrom(c);
    const { ids, timeChanges } = c.req.valid('json');
    // Hours are taken over with the permission of the invoice's own question.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (timeChanges.some((a) => a.take.length > 0)
      && !(perms && hasPermission(perms, PERMISSIONS.INVOICES_WRITE.resource, PERMISSIONS.INVOICES_WRITE.action))) {
      throw new HTTPException(403, { message: 'Insufficient permissions' });
    }
    const answers = new Map(timeChanges.map((a) => [a.invoiceId, a]));
    const leftOutForHours = new Set<string>();
    const hoursTaken = new Set<string>();
    const issuedIds = new Set<string>();
    const hoursChangedWhileIssuing: string[] = [];
    const issueOne = async (id: string) => {
      const { take, keep } = answers.get(id) ?? { take: [], keep: [] };
      if (!sameAsShown(await getInvoiceTimeChanges(id, actor), [...take, ...keep])) {
        throw new InvoiceServiceError('The hours of a time entry were corrected since this draft was made.', 409, 'TIME_ENTRY_CHANGED');
      }
      if (take.length > 0) {
        // In a transaction of its own, committed before the issue: issueInvoice locks
        // the same rows on another connection. The audit entry belongs to that
        // transaction, so it stands also when the issue is then refused.
        await runOutsideDbContext(() => withDbAccessContext(ctx, async () => {
          const taken = await takeOverTimeHours(id, take, actor);
          writeRouteAudit(c, {
            orgId: taken.orgId, action: 'invoice.time_lines.hours_taken_over', resourceType: 'invoice', resourceId: taken.invoiceId,
            details: { bulk: true, lines: taken.lines.map(({ lineId, timeEntryId, lineQuantity, entryQuantity }) => ({ lineId, timeEntryId, from: lineQuantity, to: entryQuantity })) },
          });
        }));
        hoursTaken.add(id);
      }
      const issued = await issueInvoice(id, actor);
      issuedIds.add(id);
      if (!sameAsShown(issued.timeEntryChanges ?? [], keep)) hoursChangedWhileIssuing.push(id);
      return issued;
    };
    const result = await runBulkIsolated(ctx, ids, (id) => issueOne(id).catch((err: unknown) => {
      if (err instanceof InvoiceServiceError && err.code === 'TIME_ENTRY_CHANGED') leftOutForHours.add(id);
      throw err;
    }), async (_id, issued) => auditBillingDocument(c, 'invoice', 'issue', issued, { bulk: true }));
    return c.json({ data: {
      ...result, leftOutForHours: [...leftOutForHours], hoursChangedWhileIssuing,
      // These drafts bill other hours now, and are still drafts.
      hoursTakenNotIssued: [...hoursTaken].filter((id) => !issuedIds.has(id)),
    } });
  } catch (err) { return handleServiceError(c, err); }
});

invoiceBulkRoutes.post('/bulk-void', scopes, sendPerm, zValidator('json', bulkVoidInvoicesSchema), async (c) => {
  try {
    await assertBulkBillingEnabled(c);
    const ctx = dbAccessContextFromAuth(c.get('auth') as AuthContext);
    const actor = invoiceActorFrom(c);
    const { ids, reason } = c.req.valid('json');
    return c.json({ data: await runBulkIsolated(ctx, ids, (id) => voidInvoice(id, reason, { reissue: false }, actor),
      async (_id, voided) => auditBillingDocument(c, 'invoice', 'void', voided.invoice, { bulk: true })) });
  } catch (err) { return handleServiceError(c, err); }
});
