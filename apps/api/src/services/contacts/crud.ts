/**
 * Contact CRUD (issue #3258, epic #3249 Phase 3).
 *
 * The routes in `routes/orgContacts.ts` are thin wrappers over these four
 * functions, and the `add_contact` AI tool reuses `createContact` directly —
 * so validation and the legacy-jsonb re-projection live HERE, not at the route.
 * Anything that bypasses this module bypasses both.
 *
 * ── The projection invariants ───────────────────────────────────────────────
 * Two permanent compatibility projections live in legacy jsonb columns (see
 * services/contacts/compat.ts for why they cannot be dropped), and compat.ts
 * is the ONLY writer of either:
 *
 *   - `sites.contact` projects the SITE's `is_primary` contact. Every write here
 *     that creates, edits, deletes or re-assigns a site primary re-projects it.
 *   - `organizations.billing_contact` — the invoice/quote recipient — projects
 *     the org's BILLING contact: the org-level contact holding the `billing`
 *     role. NOT the org's primary contact. Every write here that touches an
 *     org-level contact holding that role (before or after the write), or that
 *     demotes one from primary, re-projects it.
 *
 * Route handlers already run inside the request's `withDbAccessContext`
 * transaction, so the row write and the projection commit together or not at
 * all.
 */

import { and, arrayContains, asc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { ContactCreatedVia } from '@breeze/shared';
import { contacts, type Contact } from '../../db/schema/contacts';
import { sites } from '../../db/schema/orgs';
import { pgErrorCode } from '../../utils/pgErrors';
import {
  BILLING_ROLE,
  currentBillingContactId,
  lockOrganizationForProjection,
  projectBillingContact,
  replaceSiteContact,
  type ContactExecutor,
} from './compat';
import { CONTACT_ROLES, LOGIN_SELF_PROVISIONED_ADDRESS, type ContactRole } from './types';
import { syncLegacyContactRoles } from './responsibilities';
import { recordDestinationChangeWithExecutor } from '../callerVerification/destinations';
import type { DestinationSource } from '../callerVerification/types';
import {
  guardContactAddressChange,
  guardContactSeriesRecipientGrowth,
  type ReportRecipientAuthority,
} from './reportRecipientAddress';

export type { ContactExecutor } from './compat';

export interface ContactActor {
  userId: string | null;
  /**
   * Caller-verification destination provenance (#6354). Which kind of
   * principal produced this email/mobile value. Defaults to 'technician'
   * (a human typed it); automated writers (import, inbound email, AI tools)
   * MUST say so — only human-sourced destinations can ever establish.
   */
  destinationSource?: DestinationSource;
  /**
   * The person behind the write, for the scheduled-report recipient rule
   * (`reportRecipientAddress.ts`). Without it, the address of a contact who
   * receives a scheduled report cannot be changed.
   */
  reportRecipientAuthority?: ReportRecipientAuthority;
  /**
   * Set ONLY by sign-in provisioning that links a portal login to the contact
   * at the login's own verified address with no staff member behind it (a
   * first sign-in or self-registration, or the organization's identity
   * provider provisioning the person). The `portal` role that link adds is
   * then not held to the scheduled-report recipient rule; nothing else is
   * exempt (see `guardContactSeriesRecipientGrowth`). An absent authority
   * never means allowed.
   */
  seriesRecipientGrowth?: typeof LOGIN_SELF_PROVISIONED_ADDRESS;
}

export interface ContactListFilters {
  /** A string pins to that site; `null` selects org-level contacts only. */
  siteId?: string | null;
  role?: string;
  /**
   * The caller's site-axis allowlist (`AuthContext.allowedSiteIds`). Omit for
   * an unrestricted caller; an array confines the result to
   * `site_id IS NULL OR site_id = ANY(...)`, and an EMPTY array therefore
   * leaves ONLY the org-level contacts.
   *
   * Load-bearing, not belt-and-braces: RLS on `contacts` is the ORG axis only,
   * so a sub-org-restricted user reads every sibling site's contacts without
   * this. Org-level contacts stay visible on purpose — the site allowlist
   * confines a caller WITHIN an org, it does not narrow their org reach.
   */
  allowedSiteIds?: string[];
}

export interface CreateContactInput {
  orgId: string;
  siteId?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  mobile?: string | null;
  title?: string | null;
  roles?: string[];
  isPrimary?: boolean;
  notes?: string | null;
  /** Where the contact came from. Required: the DB default ('unknown') exists only for old processes mid-deploy. */
  createdVia: ContactCreatedVia;
}

export type UpdateContactInput = Partial<Omit<CreateContactInput, 'orgId' | 'createdVia'>>;

export type ContactValidationCode = 'no-identifier' | 'invalid-role' | 'site-not-in-org';

/** A 400-shaped refusal: the caller's input cannot produce a legal row. */
export class ContactValidationError extends Error {
  constructor(message: string, public readonly code: ContactValidationCode) {
    super(message);
    this.name = 'ContactValidationError';
  }
}

/** The projection every read returns. Mirrors the table minus `createdBy`. */
const contactColumns = () => ({
  id: contacts.id,
  orgId: contacts.orgId,
  siteId: contacts.siteId,
  name: contacts.name,
  email: contacts.email,
  phone: contacts.phone,
  mobile: contacts.mobile,
  title: contacts.title,
  roles: contacts.roles,
  isPrimary: contacts.isPrimary,
  notes: contacts.notes,
  // W03 (#4176): how the contact was created and whether staff confirmed it
  // as a ticket requester; the contacts card flags unconfirmed ones.
  createdVia: contacts.createdVia,
  requesterConfirmedBy: contacts.requesterConfirmedBy,
  requesterConfirmedAt: contacts.requesterConfirmedAt,
  // #3843: the rich columns the CIPP contact import already fills
  // (2027-03-03-120300-cipp-import-domains-org-fields.sql). They were stored
  // and never projected, so the contacts card could not show what the sync
  // had already brought in.
  department: contacts.department,
  company: contacts.company,
  addressLine1: contacts.addressLine1,
  addressCity: contacts.addressCity,
  addressState: contacts.addressState,
  addressCountry: contacts.addressCountry,
  addressPostalCode: contacts.addressPostalCode,
  employeeId: contacts.employeeId,
  employeeType: contacts.employeeType,
  hireDate: contacts.hireDate,
  officeLocation: contacts.officeLocation,
  about: contacts.about,
  preferredLanguage: contacts.preferredLanguage,
  photoUrl: contacts.photoUrl,
  active: contacts.active,
  licensed: contacts.licensed,
  privileged: contacts.privileged,
  createdAt: contacts.createdAt,
  updatedAt: contacts.updatedAt,
});

export type ContactRecord = Pick<
  Contact,
  | 'id' | 'orgId' | 'siteId' | 'name' | 'email' | 'phone' | 'mobile'
  | 'title' | 'roles' | 'isPrimary' | 'notes' | 'createdAt' | 'updatedAt'
  | 'createdVia' | 'requesterConfirmedBy' | 'requesterConfirmedAt'
  // #3843: the rich columns, projected so the UI can show them.
  | 'department' | 'company' | 'addressLine1' | 'addressCity'
  | 'addressState' | 'addressCountry' | 'addressPostalCode'
  | 'employeeId' | 'employeeType'
  | 'hireDate' | 'officeLocation' | 'about' | 'preferredLanguage' | 'photoUrl'
  | 'active' | 'licensed' | 'privileged'
>;

function clean(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Emails are stored lower-cased. `contacts_org_email_idx` is on
 * `(org_id, lower(email))` and the importer's email hint matches on the same
 * expression, so storing the source's casing would leave the two disagreeing
 * about which spelling is "the" address.
 */
export function normalizeContactEmail(value: string | null | undefined): string | null {
  const cleaned = clean(value);
  return cleaned === null ? null : cleaned.toLowerCase();
}

const ROLE_SET = new Set<string>(CONTACT_ROLES);

export function assertValidRoles(roles: string[] | undefined): ContactRole[] | undefined {
  if (roles === undefined) return undefined;
  for (const role of roles) {
    if (!ROLE_SET.has(role)) {
      throw new ContactValidationError(
        `Unknown contact role "${role}" — expected one of ${CONTACT_ROLES.join(', ')}`,
        'invalid-role',
      );
    }
  }
  return roles as ContactRole[];
}

type Identifiers = Pick<ContactRecord, 'name' | 'email' | 'phone' | 'mobile'>;

const NO_IDENTIFIER_MESSAGE = 'A contact needs at least one of name, email, phone, or mobile';

/** Mirrors `contacts_identifiable_chk`, so the DB constraint is never the first to complain. */
function assertIdentifiable(fields: Identifiers): void {
  if (fields.name === null && fields.email === null && fields.phone === null && fields.mobile === null) {
    throw new ContactValidationError(NO_IDENTIFIER_MESSAGE, 'no-identifier');
  }
}

/**
 * Take the row locks a re-projection is about to need, parent-first.
 *
 * ── The deadlock this closes (#3911 class) ──────────────────────────────────
 * This module writes the `contacts` row and THEN re-projects into
 * `organizations.billing_contact` / `sites.contact`, while
 * `compat.mergeBillingContact` (the billing-settings path) locks
 * `organizations` FIRST and writes the contact row second. Two concurrent
 * writers on one organization therefore end up holding each other's next lock —
 * A holds the contact row and wants the org row, B holds the org row and wants
 * the contact row — which Postgres breaks with 40P01. Acquiring the parent
 * first gives both writers the same order, so they queue instead of deadlock.
 *
 * FOR NO KEY UPDATE, not FOR UPDATE: the weakest mode that still conflicts with
 * itself and with the plain UPDATE compat issues (which takes NO KEY UPDATE
 * anyway), so an FK's KEY SHARE lock — taken by any unrelated child insert that
 * merely REFERENCES the org — stays compatible.
 *
 * Sites are locked after the organization and in id order, so two callers
 * moving a primary between the same two sites cannot deadlock on each other.
 */
async function lockProjectionScopes(
  exec: ContactExecutor,
  orgId: string,
  siteIds: Array<string | null>,
): Promise<void> {
  await lockOrganizationForProjection(exec, orgId);

  const pinned = [...new Set(siteIds.filter((id): id is string => id !== null))].sort();
  if (pinned.length === 0) return;
  await exec
    .select({ id: sites.id })
    .from(sites)
    .where(inArray(sites.id, pinned))
    .orderBy(asc(sites.id))
    .for('no key update');
}

/**
 * The composite FK `(site_id, org_id)` already makes a cross-org pin
 * unrepresentable, but a 23503 is a 500 to the caller. Check first so a bad
 * `siteId` is an honest 400.
 */
async function assertSiteInOrg(exec: ContactExecutor, orgId: string, siteId: string): Promise<void> {
  const [row] = await exec
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
    .limit(1);
  if (!row) {
    throw new ContactValidationError('Site does not belong to this organization', 'site-not-in-org');
  }
}

/** `WHERE` for the single primary contact of one scope (org-level or one site). */
function primaryScopeWhere(orgId: string, siteId: string | null): SQL {
  return siteId === null
    ? and(eq(contacts.orgId, orgId), isNull(contacts.siteId), eq(contacts.isPrimary, true))!
    : and(eq(contacts.orgId, orgId), eq(contacts.siteId, siteId), eq(contacts.isPrimary, true))!;
}

/**
 * Clear any existing primary in a scope so the new one cannot collide with
 * `contacts_org_primary_uniq` / `contacts_site_primary_uniq`.
 *
 * Auto-demotion rather than a 409: "make this the primary" is one intent, and
 * the unique indexes permit exactly one holder per scope, so requiring the
 * client to demote the incumbent first would make the flow racy and force it to
 * know who the incumbent is.
 */
async function demoteScopePrimary(
  exec: ContactExecutor,
  orgId: string,
  siteId: string | null,
  exceptContactId?: string,
): Promise<{ demotedBillingContact: boolean }> {
  const scope = primaryScopeWhere(orgId, siteId);
  const demoted = await exec
    .update(contacts)
    .set({ isPrimary: false, updatedAt: new Date() })
    .where(exceptContactId ? and(scope, ne(contacts.id, exceptContactId))! : scope)
    .returning({ siteId: contacts.siteId, roles: contacts.roles });
  // Primacy is the first tiebreak among billing contacts (compat.ts
  // `billingContactOrder`), so demoting one can change which of them is THE
  // billing contact even though nobody's billing role moved.
  return {
    demotedBillingContact: (demoted as Array<{ siteId: string | null; roles: string[] | null }>)
      .some((row) => holdsOrgBillingRole(row)),
  };
}

/**
 * Whether a contact row feeds `organizations.billing_contact`: org-level and
 * holding the `billing` role. A write that touches such a row — before or
 * after the write — re-projects the org's billing contact.
 */
function holdsOrgBillingRole(row: { siteId: string | null; roles: string[] | null }): boolean {
  return row.siteId === null && (row.roles ?? []).includes(BILLING_ROLE);
}

/**
 * The projection scopes one patch touches for a given stored row: the SITE
 * scopes it vacates or claims a primary in (`sites.contact`), and whether the
 * organization level is in play at all (the row is, or becomes, org-level).
 * Also the exact set of parents `lockProjectionScopes` has to take, so the
 * lock set and the re-projection set cannot drift apart.
 *
 * Every write to an org-level contact takes the org lock, not only the ones
 * that look billing-related from an unlocked read: a concurrent writer can
 * grant or remove the `billing` role between that read and this write, and the
 * only way to classify the row authoritatively is to re-read it under the same
 * org lock every billing-projection writer takes. Contact edits are
 * human-paced, so serialising them per organization costs nothing that
 * matters.
 *
 * Split out because `updateContact` computes it TWICE: once from the unlocked
 * `getContact` read, to know which parents to lock, and again from the row
 * re-read UNDER those locks — which is the only reading that may be acted on.
 */
function projectionScopesFor(
  row: Pick<ContactRecord, 'isPrimary' | 'siteId'>,
  patch: UpdateContactInput,
): { nextSiteId: string | null; nextIsPrimary: boolean; siteScopes: Set<string>; orgLevel: boolean } {
  const nextSiteId = patch.siteId === undefined ? row.siteId : (patch.siteId ?? null);
  const nextIsPrimary = patch.isPrimary === undefined ? row.isPrimary : patch.isPrimary;
  const siteScopes = new Set<string>();
  if (row.isPrimary && row.siteId !== null) siteScopes.add(row.siteId);
  if (nextIsPrimary && nextSiteId !== null) siteScopes.add(nextSiteId);
  return { nextSiteId, nextIsPrimary, siteScopes, orgLevel: row.siteId === null || nextSiteId === null };
}

/**
 * Re-derive a site's `sites.contact` from whatever contact now holds
 * `is_primary` there (or clear it when nothing does).
 *
 * Deliberately routed through compat's `replaceSiteContact` — the function
 * reserved for exactly this caller — so the jsonb keeps a single writer. It
 * also re-asserts the row side, which is a redundant no-op UPDATE here;
 * correctness of the invariant is worth one statement.
 *
 * The organization's `billing_contact` is NOT derived from a primary: see
 * compat.ts `projectBillingContact`.
 */
async function reprojectSiteContact(
  exec: ContactExecutor,
  orgId: string,
  siteId: string,
  actorId: string | null,
): Promise<void> {
  const [primary] = await exec
    .select({
      name: contacts.name,
      email: contacts.email,
      phone: contacts.phone,
      mobile: contacts.mobile,
    })
    .from(contacts)
    .where(primaryScopeWhere(orgId, siteId))
    .limit(1);

  // A mobile-only primary has nothing the three-key blob can model. Write null
  // rather than `{name:null,email:null,phone:null}` so the column keeps meaning
  // "no contact" instead of "an empty one".
  const blob = primary && (primary.name !== null || primary.email !== null || primary.phone !== null)
    ? { name: primary.name, email: primary.email, phone: primary.phone }
    : null;

  await replaceSiteContact(exec, orgId, siteId, blob, 'staff', actorId);
}

function contactListWhere(orgId: string, filters: ContactListFilters): SQL {
  const conditions: SQL[] = [eq(contacts.orgId, orgId)];
  if (filters.siteId === null) {
    conditions.push(isNull(contacts.siteId));
  } else if (typeof filters.siteId === 'string') {
    conditions.push(eq(contacts.siteId, filters.siteId));
  }
  if (filters.role) {
    // roles is text[]: membership is array containment, not equality.
    conditions.push(arrayContains(contacts.roles, [filters.role]));
  }
  if (filters.allowedSiteIds) {
    // The empty case is spelled out rather than left to `inArray([])`: a caller
    // who can reach no site still sees the ORG-LEVEL contacts, so the clause
    // has to collapse to `site_id IS NULL` and not to a false constant.
    conditions.push(
      filters.allowedSiteIds.length === 0
        ? isNull(contacts.siteId)
        : or(isNull(contacts.siteId), inArray(contacts.siteId, filters.allowedSiteIds))!,
    );
  }
  return and(...conditions)!;
}

/**
 * `page` is REQUIRED. There is no unpaginated read of this table: the only
 * caller is `GET /organizations/:id/contacts`, which always supplies
 * `getPagination`'s output, and an optional window would be an easy way to
 * reintroduce the unbounded list this endpoint used to be.
 *
 * The whole chain is built in ONE statement on purpose. The guard in
 * `db/offsetPaginationOrdering.test.ts` splits each source file on `;` and
 * pairs an offset call only with an ordering call in the SAME statement, so
 * splitting this builder across a `const query = ...` and a `return ...` reads
 * to that guard as an offset query with no ordering at all — precisely the
 * non-determinism it exists to catch, and not a distinction worth an allowlist
 * entry. (That guard scans raw source, comments included, so this note itself
 * deliberately avoids spelling those two method calls with a leading dot.)
 */
export async function listContacts(
  exec: ContactExecutor,
  orgId: string,
  filters: ContactListFilters,
  page: { limit: number; offset: number },
): Promise<ContactRecord[]> {
  return exec
    .select(contactColumns())
    .from(contacts)
    .where(contactListWhere(orgId, filters))
    // `id` last so the order is total: two contacts can share a name and a
    // creation timestamp, and a non-total order makes paging drop/repeat rows.
    .orderBy(asc(contacts.name), asc(contacts.createdAt), asc(contacts.id))
    .limit(page.limit)
    .offset(page.offset) as Promise<ContactRecord[]>;
}

/** Total matching `listContacts` with the same filters, for the page envelope. */
export async function countContacts(
  exec: ContactExecutor,
  orgId: string,
  filters: ContactListFilters = {},
): Promise<number> {
  const [row] = await exec
    .select({ count: sql<number>`count(*)` })
    .from(contacts)
    .where(contactListWhere(orgId, filters));
  return Number((row as { count: number | string } | undefined)?.count ?? 0);
}

export async function getContact(
  exec: ContactExecutor,
  contactId: string,
  orgId: string,
): Promise<ContactRecord | null> {
  const [row] = await exec
    .select(contactColumns())
    .from(contacts)
    .where(and(eq(contacts.id, contactId), eq(contacts.orgId, orgId)))
    .limit(1);
  return (row as ContactRecord | undefined) ?? null;
}

/**
 * The organization AND site a contact belongs to, for the `/contacts/:id`
 * routes, which carry neither in their path. Returns null when no such contact
 * is visible — under RLS that already collapses "not yours" into "not there",
 * and the routes re-assert the caller's org reach on top.
 *
 * The site comes back with the org because the site axis is app-layer only:
 * the route cannot decide whether a site-confined caller may touch this contact
 * without knowing which site it is pinned to, and a second query for that would
 * be a second chance to forget the check.
 */
export async function findContactScope(
  exec: ContactExecutor,
  contactId: string,
): Promise<{ orgId: string; siteId: string | null } | null> {
  const [row] = await exec
    .select({ orgId: contacts.orgId, siteId: contacts.siteId })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  return (row as { orgId: string; siteId: string | null } | undefined) ?? null;
}

/**
 * How an email address resolved to ONE of the org's contacts (#3258 W03).
 *
 * `no-match` is kept separate from `none` because the two callers disagree
 * about what it means: inbound email ONBOARDS the sender (it creates the
 * contact), while a staff requester edit just leaves the ticket unlinked.
 * Collapsing them would force one of the two to guess.
 */
export type ContactAddressMatch =
  | { kind: 'contact'; contactId: string }
  | { kind: 'no-match' }
  | { kind: 'none'; reason: 'unusable-address' | 'shared-mailbox' | 'vanished' };

/**
 * Resolve an email address to exactly one contact of `orgId`, or say why it
 * could not (#3258 W03). The shared core behind BOTH requester paths: inbound
 * email (`inboundEmail/resolveOrg.resolveEmailRequester`) and the staff
 * requester edit (`ticketService.updateTicketFields`).
 *
 * Several contacts on one address is a real, supported state — a shared
 * `support@` / `ap@` mailbox — so `contacts_org_email_idx` is deliberately
 * NON-unique and there is no honest way to pick one. Picking by display name
 * would key attribution off a header the sender controls; picking oldest or
 * newest is a coin flip wearing a rule. `limit(2)` is therefore all the
 * arithmetic this needs: one row means one contact, two rows mean "at least
 * two".
 *
 * The single match is pinned with FOR KEY SHARE before it is returned, because
 * every caller is about to write a `tickets.requester_contact_id` FK against
 * it and that write takes the same lock on the same parent anyway (#3911) —
 * taking it here keeps the acquisition order identical on every path. A
 * concurrent DELETE that already committed between the probe and the lock
 * yields zero rows, which is the `vanished` outcome: returning the id anyway
 * would hand the caller a dangling FK.
 *
 * Takes NO advisory lock. Serialising is only needed where a miss CREATES a
 * row (the inbound path does that, and takes the lock itself before calling
 * here); a pure lookup has nothing to race with.
 */
export async function matchContactByEmail(
  exec: ContactExecutor,
  orgId: string,
  email: string | null | undefined,
): Promise<ContactAddressMatch> {
  const normalized = normalizeContactEmail(email);
  if (!normalized) return { kind: 'none', reason: 'unusable-address' };

  const found = await exec
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.orgId, orgId), sql`lower(${contacts.email}) = ${normalized}`))
    .limit(2);

  if (found.length === 0) return { kind: 'no-match' };
  if (found.length > 1) return { kind: 'none', reason: 'shared-mailbox' };

  const contactId = (found[0] as { id: string }).id;
  const pinned = await exec
    .select({ id: contacts.id })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .for('key share')
    .limit(1);
  if (pinned.length === 0) return { kind: 'none', reason: 'vanished' };
  return { kind: 'contact', contactId };
}

export async function createContact(
  exec: ContactExecutor,
  input: CreateContactInput,
  actor: ContactActor,
): Promise<ContactRecord> {
  const siteId = input.siteId ?? null;
  const fields: Identifiers = {
    name: clean(input.name),
    email: normalizeContactEmail(input.email),
    phone: clean(input.phone),
    mobile: clean(input.mobile),
  };
  assertIdentifiable(fields);
  const roles = assertValidRoles(input.roles);
  if (siteId !== null) await assertSiteInOrg(exec, input.orgId, siteId);

  const isPrimary = input.isPrimary === true;
  // A new org-level contact carrying the billing role can become THE billing
  // contact, so it re-projects organizations.billing_contact.
  const billing = holdsOrgBillingRole({ siteId, roles: roles ?? [] });
  // Parent-first, before the demotion UPDATE and the INSERT — see
  // lockProjectionScopes. A create that claims no primary slot and carries no
  // org-level billing role re-projects nothing and takes no lock, so ordinary
  // contact creation never serialises on the org row.
  let demotedBillingContact = false;
  if (isPrimary || billing) {
    await lockProjectionScopes(exec, input.orgId, isPrimary && siteId !== null ? [siteId] : []);
  }

  // A report series rule mails the org's primary contact and org-level role
  // holders: a new contact it names is a new recipient of its reports, so it
  // is checked before the first write. After the parent locks, as in
  // updateContact, so both take the organization before any report row.
  await guardContactSeriesRecipientGrowth(exec, {
    orgId: input.orgId,
    contactId: null,
    planned: { siteId, isPrimary, roles: roles ?? [], email: fields.email },
    authority: actor.reportRecipientAuthority,
    selfProvisionedAddress: actor.seriesRecipientGrowth === LOGIN_SELF_PROVISIONED_ADDRESS,
  });

  if (isPrimary) ({ demotedBillingContact } = await demoteScopePrimary(exec, input.orgId, siteId));

  const [created] = await exec
    .insert(contacts)
    .values({
      orgId: input.orgId,
      siteId,
      ...fields,
      title: clean(input.title),
      ...(roles ? { roles } : {}),
      isPrimary,
      notes: clean(input.notes),
      createdBy: actor.userId,
      createdVia: input.createdVia,
    })
    .returning(contactColumns());

  if (created) {
    const createdContact = created as ContactRecord;
    await syncLegacyContactRoles(exec, {
      contactId: createdContact.id,
      orgId: input.orgId,
      siteId: createdContact.siteId,
      roles: createdContact.roles,
    });
    for (const kind of ['email', 'mobile'] as const) {
      await recordDestinationChangeWithExecutor(exec, {
        orgId: input.orgId, contactId: createdContact.id, kind,
        value: createdContact[kind], source: actor.destinationSource ?? 'technician', userId: actor.userId,
      });
    }
  }

  if (isPrimary && siteId !== null) await reprojectSiteContact(exec, input.orgId, siteId, actor.userId);
  if (billing || demotedBillingContact) await projectBillingContact(exec, input.orgId);
  return created as ContactRecord;
}

/** Returns null when the contact does not exist under this organization. */
export async function updateContact(
  exec: ContactExecutor,
  contactId: string,
  orgId: string,
  patch: UpdateContactInput,
  actor: ContactActor,
): Promise<ContactRecord | null> {
  const existing = await getContact(exec, contactId, orgId);
  if (!existing) return null;

  const roles = assertValidRoles(patch.roles);
  const initialScopes = projectionScopesFor(existing, patch);
  let { nextSiteId, nextIsPrimary, siteScopes } = initialScopes;
  const fields: Identifiers = {
    name: patch.name === undefined ? existing.name : clean(patch.name),
    email: patch.email === undefined ? existing.email : normalizeContactEmail(patch.email),
    phone: patch.phone === undefined ? existing.phone : clean(patch.phone),
    mobile: patch.mobile === undefined ? existing.mobile : clean(patch.mobile),
  };
  assertIdentifiable(fields);
  if (nextSiteId !== null && nextSiteId !== existing.siteId) {
    await assertSiteInOrg(exec, orgId, nextSiteId);
  }

  // Everything above derives from `existing`, which `getContact` read WITHOUT a
  // lock. `current` is that same reading once it has been confirmed under one.
  let current: Pick<ContactRecord, 'isPrimary' | 'siteId' | 'roles' | 'email'> = existing;

  // The organization (whenever the row is or becomes org-level — its billing
  // role decides organizations.billing_contact) plus every site that can lose
  // or gain a primary: EXACTLY the set of parents the re-projection may write.
  // An edit of the primary flag, roles or site is also read under the
  // organization lock even for a site-pinned row: the series-recipient check
  // below decides on the row's pin, which a concurrent edit (an un-pin takes
  // the same lock) may have changed since the unlocked read.
  const membershipMayChange = patch.isPrimary !== undefined || patch.roles !== undefined || patch.siteId !== undefined;
  if (initialScopes.orgLevel || siteScopes.size > 0 || membershipMayChange) {
    await lockProjectionScopes(exec, orgId, [...siteScopes]);

    // Re-read the target under those locks, and only then act. Without this,
    // the demotion and the re-projection ran on the strength of the unlocked
    // read: a concurrent DELETE landing in that window left the patch UPDATE
    // below matching nothing — the route maps the resulting null to a 404 —
    // while the incumbent primary had ALREADY been demoted and the legacy
    // jsonb re-projected, and the enclosing request transaction committed
    // both — a call that reported failure still changed the projection.
    //
    // `roles` is read here too: whether this row feeds the org's billing
    // contact is decided by the LOCKED row, never by the unlocked one — a
    // concurrent writer may have granted or removed the billing role since.
    const [locked] = await exec
      .select({ isPrimary: contacts.isPrimary, siteId: contacts.siteId, roles: contacts.roles, email: contacts.email })
      .from(contacts)
      .where(and(eq(contacts.id, contactId), eq(contacts.orgId, orgId)))
      .limit(1)
      .for('no key update');
    if (!locked) return null;

    current = locked;
    if (locked.isPrimary !== existing.isPrimary || locked.siteId !== existing.siteId) {
      // The narrow window the re-read exists to close, in its other shape: a
      // concurrent patch moved or (de)promoted this row between the two reads,
      // so the scope set derived from `existing` names the wrong parents.
      // Recompute from the locked row and take any lock the new set adds.
      //
      // A SECOND lockProjectionScopes call is acceptable here: the org lock is
      // re-entrant within one transaction (a lock already held is a no-op), and
      // it re-takes the organization before any additional site, so the
      // parent-first order that closes the #3911 deadlock still holds. The
      // alternative — locking every scope the patch could conceivably touch up
      // front — would serialise unrelated writers on sites nothing writes.
      const relocked = projectionScopesFor(locked, patch);
      const unlockedScopes = [...relocked.siteScopes].filter((scope) => !siteScopes.has(scope));
      if (unlockedScopes.length > 0) await lockProjectionScopes(exec, orgId, unlockedScopes);
      ({ nextSiteId, nextIsPrimary } = relocked);
      siteScopes = relocked.siteScopes;
    }
  }

  // The primary flag, roles and site are what a series report rule names a
  // contact by: a change to any of them can add this contact to a report.
  // Checked against the locked row, and first: this check writes nothing,
  // while the address check below re-stamps reports, so a refusal here must
  // come before it.
  const rolesMayChange = patch.roles !== undefined || patch.siteId !== undefined;
  if (patch.isPrimary !== undefined || rolesMayChange) {
    await guardContactSeriesRecipientGrowth(exec, {
      orgId,
      contactId,
      planned: {
        siteId: nextSiteId,
        isPrimary: nextIsPrimary,
        // What syncLegacyContactRoles below is handed: the guard works out from
        // the stored assignments which of these it adds at Organization scope.
        roles: rolesMayChange ? (roles ?? current.roles ?? []) : null,
        previousSiteId: current.siteId,
        email: patch.email === undefined ? current.email : fields.email,
      },
      authority: actor.reportRecipientAuthority,
      selfProvisionedAddress: actor.seriesRecipientGrowth === LOGIN_SELF_PROVISIONED_ADDRESS,
    });
  }

  // The address is where any scheduled report this contact receives goes:
  // checked (and those reports re-stamped) before the first write below.
  if (patch.email !== undefined) {
    await guardContactAddressChange(exec, {
      orgId, contactId, nextEmail: fields.email, authority: actor.reportRecipientAuthority,
    });
  }
  // Demote the incumbent whenever this row is claiming a primary slot it does
  // not already hold — a scope move counts, even with is_primary unchanged.
  // A column written before it carried `contactId` finds its contact by email,
  // so an email change on the current recipient would otherwise hand the role
  // to another billing contact. Ask who the recipient is while the stored
  // email still matches, and keep it through the re-projection below.
  const recipientBefore = patch.email !== undefined && holdsOrgBillingRole(current)
    ? await currentBillingContactId(exec, orgId)
    : null;

  let demotedBillingContact = false;
  if (nextIsPrimary && !(current.isPrimary && current.siteId === nextSiteId)) {
    ({ demotedBillingContact } = await demoteScopePrimary(exec, orgId, nextSiteId, contactId));
  }

  // SET only what the patch actually names. Writing all four identifiers (and
  // site/primary) back on every PATCH made two concurrent disjoint patches
  // overwrite each other: a caller changing only the phone re-wrote the name
  // and email it had read moments earlier. `fields` above is still computed —
  // it is the MERGED row the identifier check has to be made against — but only
  // the named columns are written. An explicit null stays a real clear.
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.name !== undefined) set.name = fields.name;
  if (patch.email !== undefined) set.email = fields.email;
  if (patch.phone !== undefined) set.phone = fields.phone;
  if (patch.mobile !== undefined) set.mobile = fields.mobile;
  if (patch.siteId !== undefined) set.siteId = nextSiteId;
  if (patch.title !== undefined) set.title = clean(patch.title);
  if (roles) set.roles = roles;
  if (patch.isPrimary !== undefined) set.isPrimary = patch.isPrimary;
  if (patch.notes !== undefined) set.notes = clean(patch.notes);

  let updated: ContactRecord | undefined;
  try {
    [updated] = await exec
      .update(contacts)
      .set(set)
      .where(and(eq(contacts.id, contactId), eq(contacts.orgId, orgId)))
      .returning(contactColumns()) as ContactRecord[];
  } catch (err) {
    // 23514 on `contacts` can only be `contacts_identifiable_chk` — it is the
    // table's only CHECK. The in-process pre-check above reads the STORED row,
    // so a concurrent patch that cleared the other identifier between that read
    // and this write lands here instead; it is the same refusal and must be the
    // caller's 400, not an uncaught 500.
    if (pgErrorCode(err) === '23514') {
      throw new ContactValidationError(NO_IDENTIFIER_MESSAGE, 'no-identifier');
    }
    throw err;
  }

  // Nothing matched: the row went away between the read and the write. Only
  // reachable when no scope was locked above (a patch that projects nothing);
  // re-projecting after it would write a jsonb change with no row change
  // behind it, on a call the route answers 404.
  if (!updated) return null;

  // Legacy compatibility adapter (spec §7.4/§8.3): either half of the legacy
  // shape (`siteId` + `roles`) is applied to `contact_roles` in this same
  // transaction. A re-pin re-scopes the legacy-derived assignments to the new
  // Site and an un-pin widens them back to Organization; it must run before the billing re-projection below, which reads them.
  if (patch.roles !== undefined || patch.siteId !== undefined) {
    await syncLegacyContactRoles(exec, {
      contactId,
      orgId,
      siteId: updated.siteId,
      previousSiteId: current.siteId,
      roles: updated.roles,
    });
  }

  // Provenance is keyed on the normalized value, so an unrelated-field patch
  // (or the same address re-saved) never renews a destination's age.
  for (const kind of ['email', 'mobile'] as const) {
    await recordDestinationChangeWithExecutor(exec, {
      orgId, contactId, kind, value: updated[kind], source: actor.destinationSource ?? 'technician', userId: actor.userId,
    });
  }

  for (const siteId of siteScopes) await reprojectSiteContact(exec, orgId, siteId, actor.userId);
  // Before OR after: gaining the role, losing it, moving on or off the org
  // level, or a field edit while holding it all change what invoices use.
  if (holdsOrgBillingRole(current) || holdsOrgBillingRole(updated) || demotedBillingContact) {
    await projectBillingContact(exec, orgId, { keepContactId: recipientBefore === contactId ? contactId : null });
  }

  return updated;
}

/** Returns null when the contact does not exist under this organization. */
export async function deleteContact(
  exec: ContactExecutor,
  contactId: string,
  orgId: string,
  actor: ContactActor,
): Promise<ContactRecord | null> {
  const existing = await getContact(exec, contactId, orgId);
  if (!existing) return null;

  // Parent-first before the DELETE, for the same reason updateContact does it:
  // the org whenever the contact is org-level (it may be the billing contact),
  // and its site when it is that site's primary.
  const sitePrimary = existing.isPrimary && existing.siteId !== null ? existing.siteId : null;
  if (existing.siteId === null || sitePrimary !== null) {
    await lockProjectionScopes(exec, orgId, sitePrimary === null ? [] : [sitePrimary]);
  }

  // RETURNING the row as it was deleted, so what gets re-projected is decided
  // by the row this statement actually removed, not by the unlocked read.
  const [deleted] = await exec
    .delete(contacts)
    .where(and(eq(contacts.id, contactId), eq(contacts.orgId, orgId)))
    .returning({ id: contacts.id, siteId: contacts.siteId, isPrimary: contacts.isPrimary, roles: contacts.roles });

  // `existing` came from an unlocked read, so the DELETE is the first statement
  // that can say whether this call actually removed anything. Clearing the
  // legacy jsonb after a delete that matched nothing would commit a projection
  // change on the strength of somebody else's delete, while the route answers
  // 404 — the same false-success the update path re-reads to avoid.
  if (!deleted) return null;

  const removed = deleted as { siteId: string | null; isPrimary: boolean; roles: string[] | null };
  if (removed.isPrimary && removed.siteId !== null) {
    await reprojectSiteContact(exec, orgId, removed.siteId, actor.userId);
  }
  if (holdsOrgBillingRole(removed)) await projectBillingContact(exec, orgId);
  return existing;
}
