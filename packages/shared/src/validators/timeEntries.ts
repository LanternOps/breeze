import { z } from 'zod';
import { optionalQueryBoolean } from './queryParams';
import {
  timeEntryLengthProblem, timeEntryStartProblem, type TimeEntryLimitProblem,
} from '../constants/timeEntryLimits';

// 'awaiting_approval' (#4617): held from billing until the customer approves.
// Readable (list filter, responses) but never client-writable: only the
// server-side approval gate sets or clears it.
export const billingStatusSchema = z.enum(['not_billed', 'billed', 'no_charge', 'contract', 'awaiting_approval']);
export type BillingStatus = z.infer<typeof billingStatusSchema>;
// `billed` is an invoice lifecycle fact, not a routine time/part disposition.
// Invoice issue writes it internally after locking the invoice and every source;
// public create/update inputs retain the technician-owned dispositions only.
// `awaiting_approval` is excluded for the same reason (the approval gate owns it).
const routineBillingStatusSchema = z.enum(['not_billed', 'no_charge', 'contract']);

/**
 * A real date, or a plain message that names the field.
 *
 * `z.coerce.date()` runs `new Date(val)`, and `new Date(null)`,
 * `new Date(false)` and `new Date(0)` are all a "valid" 1970-01-01: a sentinel
 * for "not set" would silently make a time entry more than 50 years long. Only
 * strings, finite numbers other than 0 and Date instances reach coercion. A
 * single custom issue, not a union, so it survives error formatters that unwrap
 * `invalid_union` issues into their per-branch messages (see
 * `apps/api/src/lib/validation.ts` `collectIssues`).
 */
function realDate(fieldName: string, notADate: string) {
  return z.any().transform((val, ctx) => {
    if (val === 0 || !(typeof val === 'string' || (typeof val === 'number' && Number.isFinite(val)) || val instanceof Date)) {
      ctx.addIssue({ code: 'custom', message: notADate });
      return z.NEVER;
    }
    const parsed = z.coerce.date().safeParse(val);
    if (!parsed.success) {
      ctx.addIssue({ code: 'custom', message: `${fieldName} must be a valid date` });
      return z.NEVER;
    }
    return parsed.data;
  });
}

/** Says "<field> is required" when the value is missing, where bare
 *  `z.coerce.date()` answers "Expected date, received Date" (paper cut G2-4, #6497). */
const requiredDate = (fieldName: string) => realDate(fieldName, `${fieldName} is required`);
/** A date that may be left out. What is sent must be a date: `null` does not clear it. */
const optionalDate = (fieldName: string) => realDate(fieldName, `${fieldName} must be a valid date`);

function addLimitIssue(ctx: z.RefinementCtx, problem: TimeEntryLimitProblem | null, path: string[] = []): void {
  if (problem) ctx.addIssue({ code: 'custom', message: problem.message, path, params: { code: problem.code } });
}
const checkStart = (startedAt: Date, ctx: z.RefinementCtx) => addLimitIssue(ctx, timeEntryStartProblem(startedAt));

/** Start and end of a new time entry, with `checkNewTimeEntryRange` on the object. */
export const newTimeEntryStartSchema = requiredDate('startedAt').superRefine(checkStart);
export const newTimeEntryEndSchema = requiredDate('endedAt');

/** The end is after the start and at most 24 hours later. */
export function checkNewTimeEntryRange(v: { startedAt: Date; endedAt: Date }, ctx: z.RefinementCtx): void {
  if (v.endedAt.getTime() <= v.startedAt.getTime()) {
    ctx.addIssue({ code: 'custom', message: 'endedAt must be after startedAt', path: ['endedAt'] });
    return;
  }
  addLimitIssue(ctx, timeEntryLengthProblem(v.startedAt, v.endedAt), ['endedAt']);
}

// Currency is never accepted from the client on entries or parts: the server
// stamps `currency_code` once (ticket org currency at creation / first attach,
// partner currency when a standalone entry first carries a rate) and never
// restamps it (multi-currency spec §7). Editing hourlyRate/unitPrice does not
// change the snapshot; billed rows reject monetary edits (ENTRY_BILLED / PART_BILLED).
// #4186: the only provenance values a client may assert. 'timer' is the /start
// default; 'location' marks an arrival-prompt start (and its offline replay on
// POST /). Every other source stays server-stamped.
export const clientTimeEntrySourceSchema = z.enum(['timer', 'location']);

const siteRequiresOrgOrTicket = {
  check: (v: { siteId?: string; orgId?: string; ticketId?: string }) => !v.siteId || !!v.orgId || !!v.ticketId,
  params: { message: 'siteId requires orgId or ticketId', path: ['siteId'] }
};

export const createTimeEntrySchema = z.object({
  workTypeId: z.string().uuid().nullable().optional(),
  ticketId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  source: z.literal('location').optional(),
  startedAt: newTimeEntryStartSchema,
  endedAt: newTimeEntryEndSchema,
  description: z.string().max(10_000).optional(),
  isBillable: z.boolean().optional(),
  hourlyRate: z.number().nonnegative().multipleOf(0.01).nullable().optional(),
  minimumMinutes: z.number().int().min(0).max(2147483647).nullable().optional(),
  billingStatus: routineBillingStatusSchema.optional()
}).superRefine(checkNewTimeEntryRange).refine(siteRequiresOrgOrTicket.check, siteRequiresOrgOrTicket.params);

// The length is not checked here. It depends on the entry: a timer that ran for
// more than 24 hours is stopped with this body too (services/timeEntryService.ts).
export const updateTimeEntrySchema = z.object({
  resetBilling: z.boolean().optional(),
  workTypeId: z.string().uuid().nullable().optional(),
  ticketId: z.string().guid().nullable().optional(),
  startedAt: optionalDate('startedAt').superRefine(checkStart).optional(),
  endedAt: optionalDate('endedAt').optional(),
  description: z.string().max(10_000).nullable().optional(),
  isBillable: z.boolean().optional(),
  hourlyRate: z.number().nonnegative().multipleOf(0.01).nullable().optional(),
  minimumMinutes: z.number().int().min(0).max(2147483647).nullable().optional(),
  billingStatus: routineBillingStatusSchema.optional()
}).refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

export const startTimerSchema = z.object({
  workTypeId: z.string().uuid().nullable().optional(),
  ticketId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  source: clientTimeEntrySourceSchema.optional(),
  description: z.string().max(10_000).optional(),
  // #4617: "log as non-billable" when a hard approval policy refuses a billable start.
  isBillable: z.boolean().optional()
}).refine(siteRequiresOrgOrTicket.check, siteRequiresOrgOrTicket.params);

export const stopTimerSchema = z.object({
  description: z.string().max(10_000).optional(),
  isBillable: z.boolean().optional()
});

export const listTimeEntriesQuerySchema = z.object({
  userId: z.string().guid().optional(),
  ticketId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  running: optionalQueryBoolean,
  billingStatus: billingStatusSchema.optional(),
  approved: optionalQueryBoolean,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

export const bulkApproveSchema = z.object({
  ids: z.array(z.string().guid()).min(1).max(200),
  approve: z.boolean().default(true)
}).refine((v) => new Set(v.ids).size === v.ids.length, {
  message: 'ids must be unique',
  path: ['ids']
});

export const timesheetQuerySchema = z.object({
  userId: z.string().guid().optional(),
  weekStart: z.coerce.date()
});

// No currency field by design — see the note above createTimeEntrySchema.
export const ticketPartSchema = z.object({
  description: z.string().min(1).max(2_000),
  partNumber: z.string().max(100).optional(),
  vendor: z.string().max(100).optional(),
  // Optional link to a catalog item the part was added from (#1368). Null
  // detaches it; description/price stay free-text and editable after picking.
  catalogItemId: z.string().uuid().nullable().optional(),
  quantity: z.number().positive().multipleOf(0.01),
  unitPrice: z.number().nonnegative().multipleOf(0.01).default(0),
  costBasis: z.number().nonnegative().multipleOf(0.01).nullable().optional(),
  isBillable: z.boolean().optional(),
  billingStatus: routineBillingStatusSchema.optional(),
  notes: z.string().max(10_000).optional()
});

// PATCH body: every field optional, and crucially NO default injected. v4's
// .partial() now applies child .default()s (unlike v3), so leaving unitPrice's
// create-time .default(0) would silently reset the stored unit price to 0 on any
// partial update that omits it — and would defeat the at-least-one-field guard.
// Re-declare unitPrice without its default for the update variant.
export const updateTicketPartSchema = ticketPartSchema
  .extend({ unitPrice: z.number().nonnegative().multipleOf(0.01).optional() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const billablesExportQuerySchema = z.object({
  from: z.coerce.date(),
  // A date-only `to` covers that whole UTC day — the same inclusive-end rule
  // invoice assembly applies to its period end (`${to}T23:59:59Z`,
  // invoiceService.assembleDraftFromOrg). Without it `to` coerced to UTC
  // midnight and listBillables' lte(startedAt, to) dropped the last day (sweep C2).
  // A full timestamp is taken as given.
  to: z.preprocess(
    (v) => (typeof v === 'string' && DATE_ONLY_RE.test(v) ? `${v}T23:59:59Z` : v),
    z.coerce.date()
  ),
  orgId: z.string().guid().optional()
}).refine((v) => v.to.getTime() >= v.from.getTime(), { message: 'to must be on/after from', path: ['to'] })
  // At most 366 × 24h. A full-timestamp `to` keeps the original boundary; a
  // date-only `to` (end of day, 23:59:59) therefore allows at most 366 calendar
  // days inclusive — 367 days reaches 366d 23:59:59 and is rejected.
  .refine((v) => v.to.getTime() - v.from.getTime() <= 366 * 24 * 60 * 60 * 1000, { message: 'Export window cannot exceed 366 days', path: ['to'] });

export type CreateTimeEntryInput = z.infer<typeof createTimeEntrySchema>;
export type UpdateTimeEntryInput = z.infer<typeof updateTimeEntrySchema>;
export type TicketPartInput = z.infer<typeof ticketPartSchema>;

// ── W06 (#3900): provenance vocabulary + suggestion routes ──────────────────
// `source` is READ-side only in this wave. It is never accepted on any
// create/update schema: provenance is stamped by the server (spec D5).
// `ai_suggested` (#4177, W04) is stamped only by the action-intent release
// path when a technician approves an AI time-entry proposal — like every
// other value it is never accepted from a public create/update payload.
export const TIME_ENTRY_SOURCES = ['manual', 'timer', 'location', 'remote_session', 'support_session', 'ai_suggested'] as const;
export const timeEntrySourceSchema = z.enum(TIME_ENTRY_SOURCES);
export type TimeEntrySource = z.infer<typeof timeEntrySourceSchema>;

export const timeSuggestionSignalSchema = z.object({
  kind: z.literal('remote_session'),
  id: z.string().guid()
}).strict();
export type SuggestionSignal = z.infer<typeof timeSuggestionSignalSchema>;

const signalsField = z.array(timeSuggestionSignalSchema).min(1).max(20)
  .refine((s) => new Set(s.map((x) => `${x.kind}:${x.id}`)).size === s.length, { message: 'signals must be unique' });

/**
 * `.strict()` is deliberate (a typo'd param must 400, never silently widen the
 * day). Web callers therefore MUST pass `skipOrgIdInjection` to `fetchWithAuth`
 * — it appends `?orgId=<uuid>` to every request otherwise, which this schema
 * rejects. Suggestions are user-scoped, never org-scoped, so there is no
 * `orgId` to honour.
 */
export const suggestionsQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  // IANA zone; validated with Intl in the service (400 INVALID_TZ) so the
  // shared package stays runtime-agnostic.
  tz: z.string().min(1).max(64).optional(),
  userId: z.string().guid().optional()
}).strict();

export const confirmSuggestionSchema = z.object({
  signals: signalsField,
  ticketId: z.string().guid().nullable().optional(),
  startedAt: requiredDate('startedAt'),
  // Optional: the server fills the signal envelope end. Mandatory when any
  // member signal is 'unreliable' (400 ENDED_AT_REQUIRED).
  endedAt: optionalDate('endedAt').optional(),
  description: z.string().max(10_000).optional(),
  isBillable: z.boolean().optional(),
  hourlyRate: z.number().nonnegative().multipleOf(0.01).nullable().optional()
}).strict().refine((v) => v.endedAt === undefined || v.endedAt.getTime() > v.startedAt.getTime(), {
  message: 'endedAt must be after startedAt',
  path: ['endedAt']
});
export type ConfirmSuggestionInput = z.infer<typeof confirmSuggestionSchema>;

export const suggestionSignalsSchema = z.object({ signals: signalsField }).strict();
export type SuggestionSignalsInput = z.infer<typeof suggestionSignalsSchema>;
