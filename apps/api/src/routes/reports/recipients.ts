import { Hono } from 'hono';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { zValidator } from '../../lib/validation';
import { db } from '../../db';
import {
  contacts,
  reportScheduleRecipients,
  reportSeries,
  reports,
} from '../../db/schema';
import {
  authMiddleware,
  requireMfa,
  requirePermission,
  requireScope,
} from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { resolveSeriesRuleContactIds } from '../../services/reportSeries/recipients';
import { parseSeriesRecipientRule, seriesManagedRefusal } from '../../services/reportSeries/types';
import { callerMaySetEmailRecipients, RECIPIENTS_NEED_EXPORT_AND_MFA } from './recipientGate';
import {
  callerCoversReportScope,
  lockReportForRecipientChange,
  restampAfterRecipientChange,
  restampForRecipientChange,
  type RecipientRestampOutcome,
} from './recipientRestamp';
import { createContact } from '../../services/contacts/crud';
import {
  contactCreateAuditEvent,
  writeContactAudit,
} from '../../services/contacts/audit';
import { getReportWithOrgCheck } from './helpers';
import {
  addReportRecipientSchema,
  convertReportRecipientSchema,
  INTERNAL_REPORT_TYPES,
  PARTNER_ONLY_DELIVERY_REPORT_TYPES,
} from './schemas';

export const recipientsRoutes = new Hono();

/**
 * #4248 W03 — a system-managed definition (the weekly AI narrative, the Fleet
 * Design) is never executed by the report worker (`WORKER_EXCLUDED_REPORT_TYPES`,
 * kept in lockstep with `INTERNAL_REPORT_TYPES` by
 * `reportScheduleWorker.contract.test.ts`), so a manual recipient on it would
 * never receive anything: the narrative's own delivery is
 * `report_run_deliveries`, gated per recipient on live export authority.
 * Refuse on BOTH writers — `/recipients/convert` inserts into
 * `report_schedule_recipients` independently of `/recipients`.
 */
function systemManagedRefusal(report: { type?: string | null }) {
  const type = report.type ?? '';
  return INTERNAL_REPORT_TYPES.has(type)
    ? { error: 'report_type_system_managed' as const, type }
    : null;
}

/**
 * #3198 W01 — schedule recipients are ORG contacts (`report_schedule_recipients`
 * carries a composite `(report_id, org_id) → reports(id, org_id)` FK and a
 * contacts FK on the same org), so a partner-owned definition cannot hold one.
 * Refused on every writer with 409 `partner_owned_report`; the GET stays
 * readable and answers an empty list.
 */
function writeRefusal(report: { type?: string | null; partnerId?: string | null }) {
  return systemManagedRefusal(report)
    ?? partnerOwnedRefusal(report)
    ?? partnerOnlyDeliveryRefusal(report);
}

/**
 * #3198 W02 (spec §3.5, ruling P14) — a business report delivers only to
 * `config.emailRecipients`. By TYPE, so an org-owned business definition is
 * refused too (a partner-owned one already stopped at `partner_owned_report`).
 * DELETE deliberately does not call this: removing a stray contact is harmless.
 */
function partnerOnlyDeliveryRefusal(report: { type?: string | null }) {
  const type = report.type ?? '';
  return PARTNER_ONLY_DELIVERY_REPORT_TYPES.has(type)
    ? { error: 'report_type_partner_only_delivery' as const, type }
    : null;
}

/** Same body as helpers' PARTNER_OWNED_REPORT; kept local so this module's
 *  only helpers dependency stays the owner-aware definition loader. */
const PARTNER_OWNED_REPORT = { error: 'partner_owned_report' } as const;

function partnerOwnedRefusal(report: { partnerId?: string | null }) {
  return report.partnerId ? PARTNER_OWNED_REPORT : null;
}

/**
 * Loads the definition through the owner-aware gate and narrows it to an
 * org-owned one. A partner-owned row (#3198 W01) has `org_id NULL`, so it
 * comes back with `orgId: null` and every writer refuses it.
 */
async function loadOrgOwnedDefinition(
  reportId: string,
  auth: Parameters<typeof getReportWithOrgCheck>[1],
  // Ruling P8b: a type whose read permissions the caller lacks is hidden (404).
  permissions: Parameters<typeof getReportWithOrgCheck>[2],
  // #6699 decision B: only the read route passes 'read_history'; every
  // recipient mutation keeps the default, which refuses an out-of-service
  // owner (404, like any definition the caller cannot act on).
  action: Parameters<typeof getReportWithOrgCheck>[3] = 'read',
) {
  const report = await getReportWithOrgCheck(reportId, auth, permissions, action);
  if (!report) return { report: null, orgId: null, partnerOwned: false } as const;
  if (report.partnerId || !report.orgId) {
    return { report, orgId: null, partnerOwned: true } as const;
  }
  return { report, orgId: report.orgId, partnerOwned: false } as const;
}

type ReportAuth = Parameters<typeof getReportWithOrgCheck>[1];
type ReportPermissions = Parameters<typeof getReportWithOrgCheck>[2];

/**
 * One recipient operation's outcome, in the route's own status and body, so the
 * Hono handlers below and the `manage_report_recipients` AI tool (full-control
 * W18 PR B, #6789) answer identically. Exported in place (W07-D2, plan
 * Decision 8) so the path-pinned contracts on this file stay valid. `orgId` on a
 * write is the definition's org, for the tool's audit row; the route never
 * sends it.
 */
export type RecipientOutcome<T> =
  | { ok: true; status: 200 | 201; value: T; orgId?: string; ruleContactIds?: string[] | null }
  | { ok: false; status: 400 | 403 | 404 | 409; body: Record<string, unknown> };

const refuse = (status: 400 | 403 | 404 | 409, body: Record<string, unknown>) => ({ ok: false as const, status, body });
const REPORT_NOT_FOUND = { error: 'Report not found' } as const;

/**
 * Thrown inside a recipient-adding transaction when the re-stamp, decided
 * under the report's row lock, refuses the caller: the recipient write rolls
 * back with it, and the caller answers outside the transaction.
 */
class RecipientRestampRefused extends Error {
  constructor(readonly outcome: RecipientRestampOutcome) {
    super(`recipient re-stamp refused: ${outcome}`);
    this.name = 'RecipientRestampRefused';
  }
}

/** Throws when the locked re-stamp refuses the caller (see RecipientRestampRefused). */
async function restampOrRefuse(
  tx: Parameters<typeof restampForRecipientChange>[0],
  report: Parameters<typeof restampForRecipientChange>[1],
  auth: ReportAuth,
  permissions: ReportPermissions,
): Promise<void> {
  const outcome = await restampForRecipientChange(tx, report, auth, permissions as UserPermissions | undefined);
  if (outcome === 'caller_cannot_cover' || outcome === 'caller_fails_rule' || outcome === 'not_found') {
    throw new RecipientRestampRefused(outcome);
  }
}

/**
 * The answer for a refused re-stamp. A report the caller cannot cover under
 * the lock is answered as not found, as PUT answers it.
 */
function restampRefusal(err: RecipientRestampRefused) {
  return err.outcome === 'caller_fails_rule'
    ? refuse(403, RECIPIENTS_NEED_EXPORT_AND_MFA)
    : refuse(404, REPORT_NOT_FOUND);
}

export type ReportRecipientRow = { id: string; contactId: string; name: string | null; email: string | null; mode: string };

export async function listReportRecipients(
  reportId: string,
  auth: ReportAuth,
  permissions: ReportPermissions,
): Promise<RecipientOutcome<ReportRecipientRow[]>> {
  const { report, orgId } = await loadOrgOwnedDefinition(reportId, auth, permissions, 'read_history');
  if (!report) return refuse(404, REPORT_NOT_FOUND);
  if (!orgId) return { ok: true, status: 200, value: [] };

  const rows = await db.select({
    id: reportScheduleRecipients.id,
    contactId: contacts.id,
    name: contacts.name,
    email: contacts.email,
    mode: reportScheduleRecipients.mode,
  }).from(reportScheduleRecipients)
    .innerJoin(
      contacts,
      and(
        eq(contacts.id, reportScheduleRecipients.contactId),
        eq(contacts.orgId, reportScheduleRecipients.orgId),
      ),
    )
    .where(and(
      eq(reportScheduleRecipients.reportId, report.id),
      eq(reportScheduleRecipients.orgId, orgId),
    ))
    .orderBy(asc(contacts.name), asc(contacts.email));

  // Raw rule match for a series child, before overrides. null when the caller
  // cannot read the series (an org token: RLS hides report_series from it) or
  // the report is not a series child. Route-only: the AI tool's output is unchanged.
  let ruleContactIds: string[] | null = null;
  if (report.seriesId && auth.scope !== 'organization') {
    const [series] = await db.select({ recipientRule: reportSeries.recipientRule })
      .from(reportSeries)
      .where(eq(reportSeries.id, report.seriesId))
      .limit(1);
    if (series) {
      ruleContactIds = await resolveSeriesRuleContactIds({
        orgId,
        rule: parseSeriesRecipientRule(series.recipientRule),
      });
    }
  }

  return { ok: true, status: 200, value: rows as ReportRecipientRow[], ruleContactIds };
}

/**
 * Every 'add' adds a delivery, so it needs `reports:export` + MFA: the gate
 * the typed-address writers and the series-child override already use.
 * `requireDeliveryGate` (the AI tool) also gates a series 'remove' override.
 */
export async function addReportRecipient(
  reportId: string,
  auth: ReportAuth,
  permissions: ReportPermissions,
  input: { contactId: string; mode?: 'add' | 'remove' },
  opts: { requireDeliveryGate?: boolean } = {},
): Promise<RecipientOutcome<unknown>> {
  const { report, orgId } = await loadOrgOwnedDefinition(reportId, auth, permissions);
  if (!report) return refuse(404, REPORT_NOT_FOUND);
  const refusal = writeRefusal(report);
  if (refusal || !orgId) return refuse(409, refusal ?? PARTNER_OWNED_REPORT);

  const { contactId, mode } = input;
  const seriesChild = typeof report.seriesId === 'string';
  // 'remove' means "exclude this rule match" — without a series rule it
  // would be silently ignored while the contact kept receiving the report.
  // Re-checked under the row lock below.
  if (mode === 'remove' && !seriesChild) {
    return refuse(400, { error: 'recipient_mode_requires_series' });
  }
  // INDEX recipient delivery gate: an 'add' adds a delivery, on a standalone
  // report as much as on a series child.
  if (
    (opts.requireDeliveryGate || (mode ?? 'add') === 'add')
    && !callerMaySetEmailRecipients(auth, permissions as UserPermissions | undefined)
  ) {
    return refuse(403, RECIPIENTS_NEED_EXPORT_AND_MFA);
  }

  const [contact] = await db.select({ id: contacts.id })
    .from(contacts)
    .where(and(
      eq(contacts.id, contactId),
      eq(contacts.orgId, orgId),
    ))
    .limit(1);
  if (!contact) return refuse(404, { error: 'Contact not found' });

  // The branch is chosen from the report row as it stands under its lock, not
  // from the copy loaded above: a report detached from its series (or adopted
  // into one) in between gets the write its current shape needs. The row is
  // locked before any recipient write, as PUT locks it before its write.
  //
  // A standalone report: the new recipient makes the caller (who passed the
  // gate above) the report's execution user, in the same transaction as the
  // insert. When the re-stamp under that lock refuses the caller (the report's
  // scope is now wider than the caller's), the insert rolls back with it.
  try {
    return await db.transaction(async (tx): Promise<RecipientOutcome<unknown>> => {
      const locked = await lockReportForRecipientChange(tx, report.id);
      if (!locked) return refuse(404, REPORT_NOT_FOUND);

      if (typeof locked.seriesId === 'string') {
        const overrideMode = mode ?? 'add';
        // A series child keeps its series owner's stamp, but an 'add' still
        // needs the caller's live scope to cover what the child reports on,
        // judged on the row under this lock as the standalone branch's
        // re-stamp is. A 'remove' only narrows delivery.
        if (overrideMode === 'add' && !(await callerCoversReportScope(tx, { id: report.id, orgId }, auth))) {
          return refuse(404, REPORT_NOT_FOUND);
        }
        const [override] = await tx.insert(reportScheduleRecipients).values({
          reportId: report.id,
          orgId,
          contactId,
          mode: overrideMode,
        }).onConflictDoUpdate({
          target: [reportScheduleRecipients.reportId, reportScheduleRecipients.contactId],
          set: { mode: overrideMode },
        }).returning();
        return { ok: true, status: 201, value: override ?? null, orgId };
      }

      if (mode === 'remove') return refuse(400, { error: 'recipient_mode_requires_series' });
      const [inserted] = await tx.insert(reportScheduleRecipients).values({
        reportId: report.id,
        orgId,
        contactId,
      }).onConflictDoNothing().returning();
      if (inserted) await restampOrRefuse(tx, report, auth, permissions);
      return { ok: true, status: inserted ? 201 : 200, value: inserted ?? null, orgId };
    });
  } catch (err) {
    if (err instanceof RecipientRestampRefused) return restampRefusal(err);
    throw err;
  }
}

export async function removeReportRecipient(
  reportId: string,
  auth: ReportAuth,
  permissions: ReportPermissions,
  contactId: string,
): Promise<RecipientOutcome<{ deleted: true }>> {
  const { report, orgId, partnerOwned } = await loadOrgOwnedDefinition(reportId, auth, permissions);
  if (!report) return refuse(404, REPORT_NOT_FOUND);
  if (partnerOwned || !orgId) return refuse(409, PARTNER_OWNED_REPORT);

  // Multi-org report series W02: deleting a 'remove' override on a series
  // child restores a rule match — a delivery-adding write, so it needs the
  // same export + MFA gate as an 'add'. Deleting an 'add' row stays ungated.
  // Without the gate the DELETE is restricted to 'add' rows, so a caller who
  // fails it can never widen delivery through this route.
  const mayRestoreRuleMatch = typeof report.seriesId !== 'string'
    || callerMaySetEmailRecipients(auth, permissions as UserPermissions | undefined);
  const rows = await db.transaction(async (tx) => {
    await lockReportForRecipientChange(tx, report.id);
    const deleted = await tx.delete(reportScheduleRecipients)
      .where(and(
        eq(reportScheduleRecipients.reportId, report.id),
        eq(reportScheduleRecipients.orgId, orgId),
        eq(reportScheduleRecipients.contactId, contactId),
        ...(mayRestoreRuleMatch ? [] : [eq(reportScheduleRecipients.mode, 'add')]),
      ))
      .returning({ id: reportScheduleRecipients.id });
    // A narrowing: the shared rule re-stamps only a caller who passes the
    // recipient gate, and never a series child.
    if (deleted.length > 0) {
      await restampAfterRecipientChange(tx, report, auth, permissions as UserPermissions | undefined);
    }
    return deleted;
  });

  if (rows.length === 0) {
    if (!mayRestoreRuleMatch) {
      const [removeOverride] = await db.select({ id: reportScheduleRecipients.id })
        .from(reportScheduleRecipients)
        .where(and(
          eq(reportScheduleRecipients.reportId, report.id),
          eq(reportScheduleRecipients.orgId, orgId),
          eq(reportScheduleRecipients.contactId, contactId),
          eq(reportScheduleRecipients.mode, 'remove'),
        ))
        .limit(1);
      if (removeOverride) return refuse(403, RECIPIENTS_NEED_EXPORT_AND_MFA);
    }
    return refuse(404, { error: 'Recipient not found' });
  }
  return { ok: true, status: 200, value: { deleted: true }, orgId };
}

/** The tool's convert refusal (Decision 5): convert moves an existing delivery, it never adds one. */
export const RECIPIENT_NOT_A_LEGACY_ADDRESS = {
  error: 'recipient_not_in_report_email_recipients',
  message: "Only an address already in the report's email recipients can be converted; add a contact recipient instead.",
} as const;

export type ConvertedRecipient = {
  orgId: string;
  contact: { id: string; name: string | null; email: string | null };
  createdContact: Awaited<ReturnType<typeof createContact>> | null;
};

/**
 * Move one legacy `config.emailRecipients` address onto a contact recipient
 * (creating the contact when none has that email). The caller writes the
 * contact-create audit event from `createdContact` (the route through its Hono
 * context, the tool through `auditToolWrite`).
 *
 * Every caller (the route and the AI tool) must hold `reports:export` + MFA,
 * and the address must already be in the locked report's
 * `config.emailRecipients` — checked under the row lock, before anything is
 * written — so convert can only move an existing delivery, never add one.
 */
export async function convertReportRecipient(
  reportId: string,
  auth: ReportAuth,
  permissions: ReportPermissions,
  input: { email: string; name?: string },
  actorUserId: string,
): Promise<RecipientOutcome<ConvertedRecipient>> {
  const { report, orgId } = await loadOrgOwnedDefinition(reportId, auth, permissions);
  if (!report) return refuse(404, REPORT_NOT_FOUND);
  const refusal = writeRefusal(report);
  if (refusal || !orgId) return refuse(409, refusal ?? PARTNER_OWNED_REPORT);
  // Multi-org report series W02: convert rewrites config.emailRecipients,
  // which on a child IS the series internal CC.
  if (report.seriesId) return refuse(409, seriesManagedRefusal(report.seriesId));
  if (!callerMaySetEmailRecipients(auth, permissions as UserPermissions | undefined)) {
    return refuse(403, RECIPIENTS_NEED_EXPORT_AND_MFA);
  }

  const email = input.email.trim().toLowerCase();

  const result = await db.transaction(async (tx) => {
    const [lockedReport] = await tx.select({ config: reports.config, seriesId: reports.seriesId })
      .from(reports)
      .where(and(
        eq(reports.id, report.id),
        eq(reports.orgId, orgId),
      ))
      .limit(1)
      .for('update');
    if (!lockedReport) return null;
    // Adopted as a series child after the unlocked load above.
    if (lockedReport.seriesId) return { kind: 'series_managed' as const, seriesId: lockedReport.seriesId };

    const reportConfig = lockedReport.config as Record<string, unknown>;
    const rawEmailRecipients = reportConfig.emailRecipients;
    if (
      !(Array.isArray(rawEmailRecipients)
        && rawEmailRecipients.some((value: unknown) => typeof value === 'string' && value.trim().toLowerCase() === email))
    ) {
      return { kind: 'not_legacy' as const };
    }

    let [contact] = await tx.select({
      id: contacts.id,
      name: contacts.name,
      email: contacts.email,
    }).from(contacts)
      .where(and(
        eq(contacts.orgId, orgId),
        sql`lower(${contacts.email}) = ${email}`,
      ))
      .limit(1);

    let createdContact = null;
    if (!contact) {
      createdContact = await createContact(tx, {
        orgId,
        name: input.name ?? null,
        email,
        createdVia: 'staff',
      }, { userId: actorUserId });
      contact = {
        id: createdContact.id,
        name: createdContact.name,
        email: createdContact.email,
      };
    }

    await tx.insert(reportScheduleRecipients).values({
      reportId: report.id,
      orgId,
      contactId: contact!.id,
    }).onConflictDoNothing();

    const legacy = Array.isArray(rawEmailRecipients)
      ? rawEmailRecipients.filter(
          (value: unknown) =>
            typeof value !== 'string'
            || value.trim().toLowerCase() !== email,
        )
      : [];

    await tx.update(reports).set({
      config: {
        ...reportConfig,
        emailRecipients: legacy,
      },
      updatedAt: new Date(),
    }).where(and(
      eq(reports.id, report.id),
      eq(reports.orgId, orgId),
      isNull(reports.seriesId),
    ));
    // Refused under the lock (the report's scope is now wider than the
    // caller's): the contact, recipient row and config change roll back.
    await restampOrRefuse(tx, report, auth, permissions);

    return { kind: 'converted' as const, contact: contact!, createdContact };
  }).catch((err: unknown) => {
    // Outside the transaction: it has already rolled back.
    if (err instanceof RecipientRestampRefused) return { kind: 'restamp_refused' as const, err };
    throw err;
  });

  if (!result) return refuse(404, REPORT_NOT_FOUND);
  if (result.kind === 'restamp_refused') return restampRefusal(result.err);
  if (result.kind === 'series_managed') return refuse(409, seriesManagedRefusal(result.seriesId));
  if (result.kind === 'not_legacy') return refuse(409, RECIPIENT_NOT_A_LEGACY_ADDRESS);
  return { ok: true, status: 201, value: { orgId, contact: result.contact, createdContact: result.createdContact } };
}

recipientsRoutes.use('*', authMiddleware);

const read = requirePermission(
  PERMISSIONS.REPORTS_READ.resource,
  PERMISSIONS.REPORTS_READ.action,
);
const write = requirePermission(
  PERMISSIONS.REPORTS_WRITE.resource,
  PERMISSIONS.REPORTS_WRITE.action,
);

recipientsRoutes.get(
  '/:id/recipients',
  requireScope('organization', 'partner', 'system'),
  read,
  async (c) => {
    const out = await listReportRecipients(
      c.req.param('id')!,
      c.get('auth'),
      c.get('permissions') as UserPermissions | undefined,
    );
    return out.ok
      ? c.json({ data: out.value, ruleContactIds: out.ruleContactIds ?? null }, out.status)
      : c.json(out.body, out.status);
  },
);

recipientsRoutes.post(
  '/:id/recipients',
  requireScope('organization', 'partner', 'system'),
  write,
  zValidator('json', addReportRecipientSchema),
  async (c) => {
    const out = await addReportRecipient(
      c.req.param('id')!,
      c.get('auth'),
      c.get('permissions') as UserPermissions | undefined,
      c.req.valid('json'),
    );
    return out.ok ? c.json({ data: out.value }, out.status) : c.json(out.body, out.status);
  },
);

recipientsRoutes.delete(
  '/:id/recipients/:contactId',
  requireScope('organization', 'partner', 'system'),
  write,
  async (c) => {
    const out = await removeReportRecipient(
      c.req.param('id')!,
      c.get('auth'),
      c.get('permissions') as UserPermissions | undefined,
      c.req.param('contactId')!,
    );
    return out.ok ? c.json({ data: out.value }, out.status) : c.json(out.body, out.status);
  },
);

recipientsRoutes.post(
  '/:id/recipients/convert',
  requireScope('organization', 'partner', 'system'),
  write,
  requireMfa(),
  zValidator('json', convertReportRecipientSchema),
  async (c) => {
    const out = await convertReportRecipient(
      c.req.param('id')!,
      c.get('auth'),
      c.get('permissions') as UserPermissions | undefined,
      c.req.valid('json'),
      c.get('auth').user.id,
    );
    if (!out.ok) return c.json(out.body, out.status);

    const { orgId, contact, createdContact } = out.value;
    if (createdContact) {
      const createEvent = contactCreateAuditEvent(createdContact);
      writeContactAudit(c, {
        orgId,
        action: createEvent.action,
        contactId: createEvent.resourceId,
        contactName: createEvent.resourceName,
        details: createEvent.details,
      });
    }

    return c.json({ data: contact }, 201);
  },
);
