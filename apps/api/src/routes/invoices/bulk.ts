import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { requireScope, requirePermission, dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { BULK_ID_LIMIT, bulkInvoiceIdsSchema, bulkVoidInvoicesSchema } from '@breeze/shared';
import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { runBulkIsolated } from '../../lib/bulkOps';
import {
  deleteDraftInvoice, draftsWithSourceLines, getInvoiceSourceChanges, getInvoiceTimeChanges, issueInvoice, takeOverSourceChanges, takeOverTimeHours, voidInvoice,
} from '../../services/invoiceService';
import { sameSourceChanges, sameTimeChanges, type InvoiceSourceChange, type InvoiceTimeChange, type ShownSourceChange } from '../../services/invoiceTimeLineRefresh';
import { invoiceActorFrom, handleServiceError, sourceChangesAudit } from './invoices';
import { shownSourceChanges } from '../../services/invoiceSourceChangesSchema';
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

/** A line as the question showed it: the hours and the amount on the invoice, and those of the timesheet. */
const hours = z.string().regex(/^\d{1,8}(\.\d{1,2})?$/);
const amount = z.string().regex(/^-?\d{1,12}(\.\d{1,4})?$/);
const shownLines = z.array(z.object({ lineId: z.string().guid(), lineQuantity: hours, lineTotal: amount, entryQuantity: hours, entryTotal: amount })).max(1000).default([]);
/** What the person answered for a draft whose hours were corrected: lines that take the hours of the timesheet, lines that keep theirs. */
const bulkIssueSchema = bulkInvoiceIdsSchema.extend({
  timeChanges: z.array(
    z.object({
      invoiceId: z.string().guid(), take: shownLines, keep: shownLines,
      // Everything that differs, not only the hours. Empty lists say: nothing differed when I asked. Wins over `take` and `keep`.
      changes: z.object({ take: shownSourceChanges, keep: shownSourceChanges })
        .refine(({ take, keep }) => new Set([...take, ...keep].map((l) => l.lineId)).size === take.length + keep.length, 'a line is named twice').optional(),
    })
      .refine(({ take, keep }) => new Set([...take, ...keep].map((l) => l.lineId)).size === take.length + keep.length, 'a line is named twice'),
  ).max(BULK_ID_LIMIT).default([])
    .refine((answers) => new Set(answers.map((a) => a.invoiceId)).size === answers.length, 'an invoice is named twice'),
}).refine(({ ids, timeChanges }) => timeChanges.every((a) => ids.includes(a.invoiceId)), { path: ['timeChanges'], message: 'an answer for an invoice that is not in ids' });

// Before the ticked drafts are issued (#15335): those whose time entries were
// corrected since, each with its lines, in one request. A GET, so the limit is the bulk's own.
invoiceBulkRoutes.get('/bulk-time-changes', scopes, readPerm,
  zValidator('query', z.object({ ids: z.string().transform((ids) => ids.split(',')).pipe(bulkInvoiceIdsSchema.shape.ids) })), async (c) => {
    try {
      await assertBulkBillingEnabled(c);
      const actor = invoiceActorFrom(c);
      // `data` names the hours, for a page that knows no other difference; `changes` every one.
      const data: Array<{ invoiceId: string; lines: InvoiceTimeChange[] }> = [];
      const changes: Array<{ invoiceId: string; changes: InvoiceSourceChange[] }> = [];
      for (const invoiceId of await draftsWithSourceLines(c.req.valid('query').ids, actor)) {
        // With billing off for its organization a draft is not issued either: it is left out of the question, and the others are asked about.
        const found = await getInvoiceSourceChanges(invoiceId, actor).catch((err: unknown) => {
          if (err instanceof InvoiceServiceError && err.code === 'BILLING_DISABLED') return { lines: [], changes: [] };
          throw err;
        });
        if (found.lines.length > 0) data.push({ invoiceId, lines: found.lines });
        if (found.changes.length > 0) changes.push({ invoiceId, changes: found.changes });
      }
      return c.json({ data, changes });
    } catch (err) { return handleServiceError(c, err); }
  });

// A draft whose hours differ from the timesheet is issued only with an answer to
// exactly those hours and amounts; issueInvoice compares them under its locks.
// Without one it is skipped and named in `leftOutForHours`.
invoiceBulkRoutes.post('/bulk-issue', scopes, sendPerm, zValidator('json', bulkIssueSchema), async (c) => {
  try {
    await assertBulkBillingEnabled(c);
    const ctx = dbAccessContextFromAuth(c.get('auth') as AuthContext);
    const actor = invoiceActorFrom(c);
    const { ids, timeChanges } = c.req.valid('json');
    // Hours are taken over with the permission of the invoice's own question.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (timeChanges.some((a) => (a.changes ?? a).take.length > 0)
      && !(perms && hasPermission(perms, PERMISSIONS.INVOICES_WRITE.resource, PERMISSIONS.INVOICES_WRITE.action))) {
      throw new HTTPException(403, { message: 'Insufficient permissions' });
    }
    const answers = new Map(timeChanges.map((a) => [a.invoiceId, a]));
    const leftOutForHours = new Set<string>();
    const hoursTaken = new Set<string>();
    const issuedIds = new Set<string>();
    const issueWithChanges = async (id: string, { take, keep }: { take: ShownSourceChange[]; keep: ShownSourceChange[] }) => {
      if (take.length > 0) {
        // As below: first look whether the whole answer still fits, then take over in a transaction of its own.
        if (!sameSourceChanges((await getInvoiceSourceChanges(id, actor)).changes, [...take, ...keep])) {
          throw new InvoiceServiceError('The time or parts on this draft are not what was shown.', 409, 'TIME_ENTRY_CHANGED');
        }
        await runOutsideDbContext(() => withDbAccessContext(ctx, async () => {
          writeRouteAudit(c, sourceChangesAudit(await takeOverSourceChanges(id, take, actor), { bulk: true }));
        }));
        hoursTaken.add(id);
      }
      return issueInvoice(id, actor, { sourceChanges: { kept: keep, taken: take } });
    };
    const issueOne = async (id: string) => {
      const everything = answers.get(id)?.changes;
      if (everything) {
        const issued = await issueWithChanges(id, everything);
        issuedIds.add(id);
        return issued;
      }
      const { take, keep } = answers.get(id) ?? { take: [], keep: [] };
      if (take.length > 0) {
        // So that no hours are taken over into a draft that is then left out. The check that counts is the issue's own.
        if (!sameTimeChanges(await getInvoiceTimeChanges(id, actor), [...take, ...keep])) {
          throw new InvoiceServiceError('The hours of a time entry were corrected since this draft was made.', 409, 'TIME_ENTRY_CHANGED');
        }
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
      const issued = await issueInvoice(id, actor, { timeChanges: { kept: keep, taken: take } });
      issuedIds.add(id);
      return issued;
    };
    const result = await runBulkIsolated(ctx, ids, (id) => issueOne(id).catch((err: unknown) => {
      if (err instanceof InvoiceServiceError && err.code === 'TIME_ENTRY_CHANGED') leftOutForHours.add(id);
      throw err;
    }), async (_id, issued) => auditBillingDocument(c, 'invoice', 'issue', issued, { bulk: true }));
    return c.json({ data: {
      ...result, leftOutForHours: [...leftOutForHours],
      // Every one that was asked for and not issued, whatever the reason.
      notIssued: [...new Set(ids)].filter((id) => !issuedIds.has(id)),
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
