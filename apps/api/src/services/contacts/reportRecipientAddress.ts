/**
 * A scheduled report stores its contact recipients by contact id, and the
 * schedule worker reads each contact's address when it runs. Changing the
 * address of a contact who receives a scheduled report therefore changes who
 * receives that report: it is a recipient change, held to the rule every other
 * recipient writer applies (the report export permission plus an MFA-verified
 * session), and it makes the caller the user each such report runs as.
 *
 * `guardContactAddressChange` is the one check every writer of a contact's
 * address passes through (the contact service's update, and the legacy site
 * and billing contact writers), called before that writer's first write.
 * A writer that passes no `authority` (an import, a sync, the assistant's
 * billing tool) is refused for such a contact, so nothing changes where a
 * scheduled report goes without a person who may export.
 *
 * A series rule names contacts by their primary flag, roles and site, so a
 * contact create, edit or import that changes those can add a recipient too:
 * making the rule name a contact it did not name before (a new org primary
 * contact, an org-level role, an un-pin from a site).
 * `guardContactSeriesRecipientGrowth` holds such a write to the same rule.
 * For a series child the caller's own access has to cover the child's stored
 * scope, as for a standalone report; the child is never re-stamped.
 *
 * What counts as receiving: an 'add' recipient row on a report, or a report
 * series child whose series rule names the contact (org-level primary,
 * org-level role) and that does not exclude it. One-time and archived reports
 * count too: either can be put back on a schedule by an edit that does not
 * touch recipients, and the contact's address would then go with it.
 */
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { contactRoles } from '../../db/schema/contactRoles';
import { contacts } from '../../db/schema/contacts';
import { reports, reportScheduleRecipients, reportSeries } from '../../db/schema/reports';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../permissions';
import { isValidRecipientEmail, seriesRuleNamesContact, seriesRuleNamesProjectedContact } from '../reportSeries/recipients';
import { parseSeriesRecipientRule } from '../reportSeries/types';
import type { ContactExecutor } from './compat';

/** The caller of a contact write, for the recipient rule. Absent: the writer has no person behind it. */
export interface ReportRecipientAuthority {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
}

export const CONTACT_RECEIVES_SCHEDULED_REPORTS = 'contact_receives_scheduled_reports';
export const CONTACT_RECEIVES_SCHEDULED_REPORTS_MESSAGE =
  'This contact receives scheduled reports, so changing its email address changes who receives them. '
  + 'That needs the report export permission and an MFA-verified session, from the contact\'s own edit form. '
  + 'Ask someone who may export reports to change it, or remove the contact from those reports first.';
/** The caller passes the rule, but a report the contact receives reaches beyond the caller's own access. */
export const CONTACT_RECEIVES_REPORTS_OUTSIDE_ACCESS_MESSAGE =
  'This contact receives a scheduled report that reaches beyond your own access, so you cannot change its email address. '
  + 'Ask someone whose access covers every report this contact receives, or remove the contact from those reports first.';

/** A create or edit would make the contact a recipient of a series report it does not receive today. */
export const CONTACT_BECOMES_SCHEDULED_REPORT_RECIPIENT_MESSAGE =
  'This change makes the contact a recipient of a scheduled report (its primary flag, role or site decides who that report goes to). '
  + 'That needs the report export permission and an MFA-verified session. '
  + 'Ask someone who may export reports to make this change.';
export const CONTACT_BECOMES_RECIPIENT_OUTSIDE_ACCESS_MESSAGE =
  'This change makes the contact a recipient of a scheduled report that reaches beyond your own access. '
  + 'Ask someone whose access covers that report to make this change.';

export type ContactReceivesScheduledReportsReason =
  | 'needs_recipient_rule'
  | 'outside_caller_access'
  | 'adds_recipient'
  | 'adds_recipient_outside_caller_access';

const REASON_MESSAGES: Record<ContactReceivesScheduledReportsReason, string> = {
  needs_recipient_rule: CONTACT_RECEIVES_SCHEDULED_REPORTS_MESSAGE,
  outside_caller_access: CONTACT_RECEIVES_REPORTS_OUTSIDE_ACCESS_MESSAGE,
  adds_recipient: CONTACT_BECOMES_SCHEDULED_REPORT_RECIPIENT_MESSAGE,
  adds_recipient_outside_caller_access: CONTACT_BECOMES_RECIPIENT_OUTSIDE_ACCESS_MESSAGE,
};

/** 403: the caller may not change where a scheduled report goes. */
export class ContactReceivesScheduledReportsError extends HTTPException {
  readonly code = CONTACT_RECEIVES_SCHEDULED_REPORTS;
  constructor(reason: ContactReceivesScheduledReportsReason = 'needs_recipient_rule') {
    super(403, { message: REASON_MESSAGES[reason] });
    this.name = 'ContactReceivesScheduledReportsError';
  }
}

/** 409: the contact started receiving another scheduled report while this change was being saved. */
export class ContactRecipientsChangedError extends HTTPException {
  readonly code = 'contact_report_recipients_changed';
  constructor() {
    super(409, { message: 'The scheduled reports this contact receives changed while saving. Try again.' });
    this.name = 'ContactRecipientsChangedError';
  }
}

/** The one role a sign-in that provisions its own address adds (see `guardContactSeriesRecipientGrowth`). */
const SELF_PROVISIONED_ROLE = 'portal';

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = typeof a === 'string' ? a.trim().toLowerCase() : '';
  const right = typeof b === 'string' ? b.trim().toLowerCase() : '';
  return left === right;
}

type ReceivingReport = { id: string; seriesId: string | null };

/**
 * A series rule is partner configuration that an organization token cannot
 * read. Only the rules of series whose children this caller already sees in
 * this organization are read, and only to decide these checks.
 */
async function readSeriesRules(
  exec: ContactExecutor,
  children: ReceivingReport[],
): Promise<Array<{ id: string; recipientRule: unknown }>> {
  const seriesIds = [...new Set(children.map((child) => child.seriesId!))];
  if (seriesIds.length === 0) return [];
  const read = (executor: Pick<ContactExecutor, 'select'>) => executor
    .select({ id: reportSeries.id, recipientRule: reportSeries.recipientRule })
    .from(reportSeries)
    .where(inArray(reportSeries.id, seriesIds));
  // A writer already running in system scope (a contact import row) reads
  // on its own executor: a separate system read would hold one more pool
  // permit while this one waits.
  if (getCurrentDbAccessContext()?.scope === 'system') return read(exec);
  return runOutsideDbContext(() => withSystemDbAccessContext(() => read(db)));
}

async function receivingScheduledReports(
  exec: ContactExecutor,
  orgId: string,
  contactId: string,
): Promise<ReceivingReport[]> {
  const live = eq(reports.orgId, orgId);

  const explicit = await exec
    .select({ id: reports.id, seriesId: reports.seriesId })
    .from(reportScheduleRecipients)
    .innerJoin(reports, and(
      eq(reports.id, reportScheduleRecipients.reportId),
      eq(reports.orgId, reportScheduleRecipients.orgId),
    ))
    .where(and(
      eq(reportScheduleRecipients.orgId, orgId),
      eq(reportScheduleRecipients.contactId, contactId),
      eq(reportScheduleRecipients.mode, 'add'),
      live,
    ));

  const children = await exec
    .select({ id: reports.id, seriesId: reports.seriesId })
    .from(reports)
    .where(and(live, isNotNull(reports.seriesId)));
  const found = new Map<string, ReceivingReport>(explicit.map((row) => [row.id, row]));
  const candidates = children.filter((child) => !found.has(child.id));
  if (candidates.length === 0) return [...found.values()];

  const excluded = new Set((await exec
    .select({ reportId: reportScheduleRecipients.reportId })
    .from(reportScheduleRecipients)
    .where(and(
      eq(reportScheduleRecipients.orgId, orgId),
      eq(reportScheduleRecipients.contactId, contactId),
      eq(reportScheduleRecipients.mode, 'remove'),
      inArray(reportScheduleRecipients.reportId, candidates.map((child) => child.id)),
    ))).map((row) => row.reportId));
  const open = candidates.filter((child) => !excluded.has(child.id));
  if (open.length === 0) return [...found.values()];

  const rules = await readSeriesRules(exec, open);
  const named = new Map<string, boolean>();
  for (const series of rules) {
    named.set(series.id, await seriesRuleNamesContact({
      orgId, contactId, rule: parseSeriesRecipientRule(series.recipientRule), tx: exec,
    }));
  }
  for (const child of open) {
    if (named.get(child.seriesId!)) found.set(child.id, child);
  }
  return [...found.values()];
}

/**
 * Read-only, and takes no lock: whether moving this contact's address to
 * `nextEmail` changes where a scheduled report goes. For a writer with no
 * person behind it that is a refusal, so it can refuse before its own first
 * write; `guardContactAddressChange` decides again under its locks.
 */
export async function addressChangeReachesScheduledReports(
  exec: ContactExecutor,
  input: { orgId: string; contactId: string; nextEmail: string | null | undefined },
): Promise<boolean> {
  const [current] = await exec
    .select({ email: contacts.email })
    .from(contacts)
    .where(and(eq(contacts.id, input.contactId), eq(contacts.orgId, input.orgId)))
    .limit(1);
  if (!current || sameAddress(current.email, input.nextEmail)) return false;
  return (await receivingScheduledReports(exec, input.orgId, input.contactId)).length > 0;
}

async function callerPassesRecipientRule(authority: ReportRecipientAuthority | undefined): Promise<boolean> {
  if (!authority) return false;
  const { callerMaySetEmailRecipients } = await import('../../routes/reports/recipientGate');
  return callerMaySetEmailRecipients(authority.auth, authority.permissions);
}

/** The contact as a planned create or edit leaves it: what a series rule matches on. */
export interface PlannedContactState {
  siteId: string | null;
  isPrimary: boolean;
  /**
   * The legacy role list the write hands to `syncLegacyContactRoles`; null
   * when the write leaves the roles and the site pin alone. The guard derives
   * from the contact's stored assignments which of these that sync adds at
   * Organization scope, the scope a series rule reads.
   */
  roles: readonly string[] | null;
  /** The contact's site pin before the write (absent or null for a create); only an un-pin reads it. */
  previousSiteId?: string | null;
  email: string | null | undefined;
}

/**
 * The roles `syncLegacyContactRoles` will add at Organization scope for this
 * write, read from the contact's stored assignments (`contact_roles`), not
 * from the legacy `contacts.roles` list, which can disagree with them. Mirrors
 * that sync: on an org-level contact a role it holds at no scope is added at
 * Organization scope, and an un-pin moves the roles held at the previous site
 * there. A role already held at Organization scope is not added (whether a
 * rule names the contact through it is already known), and a pinned contact
 * gets none. A new contact gets its whole list.
 */
async function rolesAddedAtOrganization(
  exec: ContactExecutor,
  orgId: string,
  contactId: string | null,
  planned: PlannedContactState,
): Promise<string[]> {
  if (planned.siteId !== null || planned.roles === null) return [];
  const desired = [...new Set(planned.roles)];
  if (contactId === null || desired.length === 0) return desired;
  const held = await exec
    .select({ role: contactRoles.role, siteId: contactRoles.siteId, deviceGroupId: contactRoles.deviceGroupId })
    .from(contactRoles)
    .where(and(eq(contactRoles.contactId, contactId), eq(contactRoles.orgId, orgId)));
  const heldAnywhere = new Set(held.map((row) => row.role));
  const atOrganization = new Set(held.filter((row) => row.siteId === null && row.deviceGroupId === null).map((row) => row.role));
  const previous = planned.previousSiteId ?? null;
  return desired.filter((role) => !heldAnywhere.has(role) || (
    previous !== null
    && !atOrganization.has(role)
    && held.some((row) => row.role === role && row.deviceGroupId === null && row.siteId === previous)
  ));
}

/**
 * Called by a contact writer before its first write, in the writer's
 * transaction, when the write creates a contact or changes its primary flag,
 * roles or site. A series child mails whichever contacts its series rule
 * names when it runs (the organization's primary contact, org-level holders
 * of a role), so a write that makes the rule name an address-bearing contact
 * it did not name before adds that address to the report: the same change as
 * adding a recipient. It needs the recipient rule (the report export
 * permission and an MFA-verified session) and a caller whose own access
 * covers each series child the contact would start receiving (read under
 * that child's row lock). A writer with no person behind it (no `authority`)
 * is refused such a change. Series children keep their series owner's stamp.
 *
 * `contactId` is null for a create. A contact with no address, or one left
 * site-level, receives nothing from a series rule, so it passes unread.
 */
export async function guardContactSeriesRecipientGrowth(
  exec: ContactExecutor,
  input: {
    orgId: string;
    contactId: string | null;
    planned: PlannedContactState;
    authority?: ReportRecipientAuthority;
    /**
     * The write links a portal login to the contact at that login's own,
     * verified address with no staff member behind it (a first sign-in or
     * self-registration, or the organization's identity provider provisioning
     * the person). The `portal` role such a link adds is then not held to the
     * recipient rule (there is no caller to hold to it, and the address is the
     * enrolled person's own). Only that role: a primary-contact change or any
     * other role is still refused.
     */
    selfProvisionedAddress?: boolean;
  },
): Promise<void> {
  const { orgId, contactId, planned } = input;
  if (planned.siteId !== null) return;
  // A report cannot reach a contact with no deliverable address (the series
  // worker drops one that is not an email address); giving it one later is
  // an address change, which `guardContactAddressChange` decides.
  if (!isValidRecipientEmail(planned.email)) return;
  let addedRoles = await rolesAddedAtOrganization(exec, orgId, contactId, planned);
  if (input.selfProvisionedAddress === true) addedRoles = addedRoles.filter((role) => role !== SELF_PROVISIONED_ROLE);
  if (!planned.isPrimary && addedRoles.length === 0) return;

  const children: ReceivingReport[] = await exec
    .select({ id: reports.id, seriesId: reports.seriesId })
    .from(reports)
    .where(and(eq(reports.orgId, orgId), isNotNull(reports.seriesId)));
  if (children.length === 0) return;

  // A child with an 'add' row already sends to the contact, and one with a
  // 'remove' row never does: neither changes with the contact's own fields.
  let open = children;
  if (contactId !== null) {
    const overridden = new Set((await exec
      .select({ reportId: reportScheduleRecipients.reportId })
      .from(reportScheduleRecipients)
      .where(and(
        eq(reportScheduleRecipients.orgId, orgId),
        eq(reportScheduleRecipients.contactId, contactId),
        inArray(reportScheduleRecipients.reportId, children.map((child) => child.id)),
      ))).map((row) => row.reportId));
    open = children.filter((child) => !overridden.has(child.id));
    if (open.length === 0) return;
  }

  // Only the roles this write adds at Organization scope can make the role
  // arm newly name the contact: a role it already holds there names it
  // afterwards exactly when it did before.
  const projected = { isPrimary: planned.isPrimary, siteId: planned.siteId, orgLevelRoles: addedRoles };
  const growing = new Set<string>();
  for (const series of await readSeriesRules(exec, open)) {
    const rule = parseSeriesRecipientRule(series.recipientRule);
    if (!seriesRuleNamesProjectedContact(rule, projected)) continue;
    if (contactId !== null && await seriesRuleNamesContact({ orgId, contactId, rule, tx: exec })) continue;
    growing.add(series.id);
  }
  const grown = open
    .filter((child) => growing.has(child.seriesId!))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (grown.length === 0) return;

  if (!(await callerPassesRecipientRule(input.authority))) {
    throw new ContactReceivesScheduledReportsError('adds_recipient');
  }
  const { callerCoversReportScope } = await import('../../routes/reports/recipientRestamp');
  for (const child of grown) {
    if (!(await callerCoversReportScope(exec, { id: child.id, orgId }, input.authority!.auth))) {
      throw new ContactReceivesScheduledReportsError('adds_recipient_outside_caller_access');
    }
  }
}

/**
 * Called by a writer of a contact's address before its first write, in the
 * writer's transaction. Returns when the address does not change, or when the
 * contact receives no scheduled report. Otherwise refuses a caller who does
 * not pass the recipient rule or whose site access does not cover a report the
 * contact receives, and re-stamps every standalone report the contact receives
 * to the caller (series children run as their series owner).
 *
 * Locks: the contact's row FOR NO KEY UPDATE for the address read, then the
 * receiving reports' rows (in id order), then the contact's row FOR UPDATE,
 * the order the recipient writers use (report row, then the recipient row's
 * key lock on the contact). Once the contact row is locked no new recipient
 * row can name it, so the set read under the locks is the set that counts.
 */
export async function guardContactAddressChange(
  exec: ContactExecutor,
  input: {
    orgId: string;
    contactId: string;
    nextEmail: string | null | undefined;
    authority?: ReportRecipientAuthority;
  },
): Promise<void> {
  const { orgId, contactId } = input;
  // Read under the row lock a writer of the contact takes, so "the address
  // does not change" is decided against the row this writer then updates: a
  // concurrent address change either commits first (and is read here) or
  // waits for this transaction. NO KEY UPDATE does not conflict with a
  // recipient writer's foreign-key lock on the contact, so the report-then-
  // contact order below is kept.
  const [current] = await exec
    .select({ email: contacts.email })
    .from(contacts)
    .where(and(eq(contacts.id, contactId), eq(contacts.orgId, orgId)))
    .limit(1)
    .for('no key update');
  if (!current || sameAddress(current.email, input.nextEmail)) return;

  const before = await receivingScheduledReports(exec, orgId, contactId);
  if (before.length > 0 && !(await callerPassesRecipientRule(input.authority))) {
    throw new ContactReceivesScheduledReportsError();
  }

  const lockedIds = before.map((report) => report.id).sort();
  if (lockedIds.length > 0) {
    await exec
      .select({ id: reports.id })
      .from(reports)
      .where(and(eq(reports.orgId, orgId), inArray(reports.id, lockedIds)))
      .orderBy(asc(reports.id))
      .for('update');
  }
  await exec
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.id, contactId), eq(contacts.orgId, orgId)))
    .limit(1)
    .for('update');

  const after = await receivingScheduledReports(exec, orgId, contactId);
  if (after.some((report) => !lockedIds.includes(report.id))) throw new ContactRecipientsChangedError();
  if (after.length === 0) return;

  const authority = input.authority!;
  const {
    applyRecipientRestamp,
    callerCoversReportScope,
    planRecipientRestamp,
  } = await import('../../routes/reports/recipientRestamp');
  // Every report is checked before any is re-stamped: a refusal is answered
  // inside the request transaction, which commits, so a re-stamp written
  // before a later report refused would outlive the refused edit.
  const restamps: Array<Extract<Awaited<ReturnType<typeof planRecipientRestamp>>, { outcome: 'restamp' }>> = [];
  for (const report of after) {
    if (report.seriesId !== null) {
      // A series child runs as its series owner and keeps that stamp, but the
      // caller's own access still has to cover what it reports on, as the
      // recipient routes require before they show or change one.
      if (!(await callerCoversReportScope(exec, { id: report.id, orgId }, authority.auth))) {
        throw new ContactReceivesScheduledReportsError('outside_caller_access');
      }
      continue;
    }
    const plan = await planRecipientRestamp(exec, { id: report.id, orgId }, authority.auth, authority.permissions);
    // The caller passes the rule but cannot take this report on (no write
    // authority over it, or its scope is wider than the caller's): refused,
    // so the address does not move under someone else's stamp.
    if (plan.outcome === 'caller_cannot_cover') throw new ContactReceivesScheduledReportsError('outside_caller_access');
    if (plan.outcome === 'caller_fails_rule') throw new ContactReceivesScheduledReportsError();
    if (plan.outcome === 'restamp') restamps.push(plan);
  }
  for (const plan of restamps) await applyRecipientRestamp(exec, plan);
}
