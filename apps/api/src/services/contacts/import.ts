/**
 * Contact import pipeline: preview -> commit (issue #3258, epic #3249).
 *
 * Mirrors `services/orgImport/index.ts`. Preview annotates every row against a
 * snapshot; commit RE-DERIVES every annotation against fresh state and refuses
 * any row whose annotation moved, with identity pinning on the matched contact.
 * Preview is advisory; the database is authority.
 *
 * ── Why each row gets its own transaction ───────────────────────────────────
 * Per-row failure isolation is the contract ("per-row failure is recorded and
 * the remaining rows proceed"), and inside ONE Postgres transaction it is
 * unachievable: a failed statement aborts the transaction and every later
 * statement raises 25P02. Route handlers already run inside the request's
 * `withDbAccessContext` transaction, so each row's writes escape it via
 * `runOutsideDbContext` and open their own — the same escape, for the same
 * reason, that the org importer uses.
 *
 * ── What authorises a write ─────────────────────────────────────────────────
 * Because those writes ride in a SYSTEM context, RLS is not the guard: the
 * snapshot is. Nor is preview the safer path: `loadSnapshot` wraps BOTH its
 * queries in `runOutsideDbContext(() => withSystemDbAccessContext(...))` on the
 * preview path exactly as on commit, so there is no RLS backstop under either
 * one and the app-layer bounds below are the WHOLE boundary. The snapshot is
 * loaded filtered to the caller's partner AND to the caller's own organization
 * allowlist, because a partner user can be restricted to a SUBSET of their
 * partner's organizations (partnerOrgAccess 'selected') — a partner filter
 * alone would let them read, or write, contacts in every tenant their MSP
 * owns. A row whose `organizationId` is absent from the
 * snapshot is refused as `org-not-found`, the same annotation an unknown name
 * gets, so the response is never an existence oracle. Name resolution is
 * bounded to the same snapshot.
 *
 * The SITE axis is bounded the same way, and needs it even more: RLS never
 * covered sites on any path, system context or not. `ctx.allowedSiteIds`
 * refuses a row pinned to an unreachable site (as a `conflict`, since the ORG
 * axis is fine) and keeps contacts living in unreachable sites out of the
 * match maps entirely, so they are never matched and never echoed back.
 *
 * That bound is a CONFINEMENT, not a fail-closed one, and the difference is
 * accepted (see the note above `loadSnapshot`'s contact indexing): a
 * site-confined caller can still mint an ORG-LEVEL near-duplicate of a contact
 * living on a site they cannot see. Deduplicating it would require disclosing
 * the hidden contact, which is the thing the confinement exists to prevent.
 */

import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { assertContactLinkSystemAllowed, isReservedContactLinkSystem } from './externalLinkSystems';
import { m365Connections } from '../../db/schema/m365';
import { callerVerificationSubjectBindings } from '../../db/schema/callerVerification';
import { withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { attestBinding, upsertDirectorySyncBinding } from '../callerVerification/subjects';
import { reachableContact } from '../callerVerification/access';
import type { BindingRow, CallerVerificationActor } from '../callerVerification/types';
import { contacts, contactExternalLinks } from '../../db/schema/contacts';
import { organizations, sites } from '../../db/schema/orgs';
import { notHiddenOrgType } from '../unassignedPool/visibility';
import { isPgForeignKeyViolationCode, isPgUniqueViolation, pgErrorCode, pgErrorNode, retryOnTransientLockError } from '../../utils/pgErrors';
import { recordDestinationChangeWithExecutor } from '../callerVerification/destinations';
import { BILLING_ROLE, lockOrganizationForProjection, projectBillingContact } from './compat';
import {
  ContactValidationError,
  normalizeContactEmail,
  updateContact,
  type UpdateContactInput,
} from './crud';
import {
  ContactReceivesScheduledReportsError,
  ContactRecipientsChangedError,
  guardContactSeriesRecipientGrowth,
} from './reportRecipientAddress';
import type { UserPermissions } from '../permissions';
import { syncLegacyContactRoles } from './responsibilities';
import {
  CONTACT_ROLES,
  DEFAULT_CONTACT_IMPORT_SYSTEM,
  type AnnotatedContactRow,
  type CommitContactRowInput,
  type ContactImportActor,
  type ContactImportContext,
  type ContactImportErrorCode,
  type ContactImportErrorEntry,
  type ContactImportMode,
  type ContactImportRow,
  type ContactImportSummary,
  type ContactRowAnnotation,
} from './types';

export { MAX_IMPORT_ROWS, DEFAULT_CONTACT_IMPORT_SYSTEM } from './types';
export type * from './types';

/** Whitespace- and case-insensitive key for every name-based lookup. */
export function normalizeContactName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

// NUL separator: Postgres text cannot contain NUL, so composite keys built
// from user data can never collide across their parts.
const SEP = '\u0000';
const key = (...parts: Array<string | null>) => parts.join(SEP);

const ROLE_SET = new Set<string>(CONTACT_ROLES);

interface SnapshotOrg { id: string; name: string }
interface SnapshotSite { id: string; orgId: string; name: string }
interface SnapshotContact {
  id: string;
  orgId: string;
  siteId: string | null;
  name: string | null;
  email: string | null;
  isPrimary: boolean;
}

interface Snapshot {
  orgById: Map<string, SnapshotOrg>;
  /** normalised name -> orgs under the caller's partner. */
  orgsByName: Map<string, SnapshotOrg[]>;
  /** `orgId + normalised site name` -> sites. */
  sitesByName: Map<string, SnapshotSite[]>;
  contactById: Map<string, SnapshotContact>;
  /** `orgId + lower(email)` -> contacts. Several is legal: shared mailboxes. */
  contactsByEmail: Map<string, SnapshotContact[]>;
  /** `orgId + normalised name` -> contacts. */
  contactsByName: Map<string, SnapshotContact[]>;
  /** `orgId + system + externalId` -> contactId. */
  contactByLink: Map<string, string>;
  /**
   * The caller's site-axis reach, carried on the snapshot so `resolveRow` —
   * which sees nothing else about the caller — cannot forget to apply it.
   */
  canReachSite: SiteReach;
}

function pushInto<T>(map: Map<string, T[]>, k: string, value: T): void {
  const list = map.get(k);
  if (list) list.push(value);
  else map.set(k, [value]);
}

/** Removes by IDENTITY: the hint maps hold the same objects `contactById` does. */
function removeFrom<T>(map: Map<string, T[]>, k: string, value: T): void {
  const list = map.get(k);
  if (!list) return;
  const at = list.indexOf(value);
  if (at >= 0) list.splice(at, 1);
  if (list.length === 0) map.delete(k);
}

function indexSnapshotContact(snapshot: Snapshot, contact: SnapshotContact): void {
  // Same reachability rule the initial load applies, so a contact moved onto a
  // site the caller cannot reach leaves the maps rather than staying matchable.
  if (!snapshot.canReachSite(contact.siteId)) return;
  snapshot.contactById.set(contact.id, contact);
  if (contact.email) {
    pushInto(snapshot.contactsByEmail, key(contact.orgId, contact.email.toLowerCase()), contact);
  }
  if (contact.name) {
    pushInto(snapshot.contactsByName, key(contact.orgId, normalizeContactName(contact.name)), contact);
  }
}

function unindexSnapshotContact(snapshot: Snapshot, contact: SnapshotContact): void {
  snapshot.contactById.delete(contact.id);
  if (contact.email) {
    removeFrom(snapshot.contactsByEmail, key(contact.orgId, contact.email.toLowerCase()), contact);
  }
  if (contact.name) {
    removeFrom(snapshot.contactsByName, key(contact.orgId, normalizeContactName(contact.name)), contact);
  }
}

/**
 * Fold one committed row back into the in-memory snapshot.
 *
 * The snapshot is loaded ONCE before the commit loop, but every row commits in
 * its own transaction (see the header), so without this later rows are
 * classified against pre-batch state. Concretely: row 1 moves Jane onto
 * `new@`, and row 2 carrying `new@` — a `create` at preview, because nobody
 * held that address then — mints a duplicate beside her instead of being
 * refused as `annotation-changed`. Two rows sharing an address in one file hit
 * the same hole.
 *
 * `previous` is the entry a matched row is replacing; it has to be un-indexed
 * before the new one goes in, or the contact stays matchable under an email or
 * a name it no longer holds.
 */
function applySnapshotWrite(
  snapshot: Snapshot,
  r: NormalizedRow,
  stored: SnapshotContact,
  previous?: SnapshotContact,
): void {
  if (previous) unindexSnapshotContact(snapshot, previous);
  indexSnapshotContact(snapshot, stored);
  if (r.externalId) {
    snapshot.contactByLink.set(key(stored.orgId, r.system, r.externalId), stored.id);
  }
}

/** Predicate form of the caller's site-axis allowlist; see `ContactImportContext`. */
export type SiteReach = (siteId: string | null) => boolean;

function siteReachOf(ctx: ContactImportContext): SiteReach {
  const allowed = ctx.allowedSiteIds ?? null;
  if (allowed === null) return () => true;
  const reachable = new Set(allowed);
  // A null site is an ORG-LEVEL contact and is always in reach — the site
  // allowlist confines a caller within an org, it does not narrow org reach.
  return (siteId) => siteId === null || reachable.has(siteId);
}

/**
 * Load the snapshot in two phases: the partner's organizations first, then the
 * sites/contacts/links of only the organizations these rows actually name. A
 * 1000-row batch can reference at most 1000 organizations, so the second phase
 * stays bounded instead of dragging in every contact the partner owns.
 *
 * Bounded per ORGANIZATION, not per contact: the second phase loads EVERY
 * contact, site and link of each referenced organization, so its cost is
 * (organizations named by the batch) x (that organization's contacts) rather
 * than (rows). Accepted at the 1000-row cap the routes enforce — a batch can
 * name at most 1000 organizations, and an organization's contact list is
 * people-sized. If contacts-per-org ever stops being people-sized, or the cap
 * is raised, narrow this to the emails/names/external ids the batch actually
 * mentions rather than the whole organization.
 */
async function loadSnapshot(rows: ContactImportRow[], ctx: ContactImportContext): Promise<Snapshot> {
  const snapshot: Snapshot = {
    orgById: new Map(),
    orgsByName: new Map(),
    sitesByName: new Map(),
    contactById: new Map(),
    contactsByEmail: new Map(),
    contactsByName: new Map(),
    contactByLink: new Map(),
    canReachSite: siteReachOf(ctx),
  };

  // null/undefined reach means system scope, which is unrestricted. An EMPTY
  // array is a caller who can reach nothing, and must resolve to zero
  // organizations rather than degrade into "no filter".
  const reach = ctx.accessibleOrgIds ?? null;
  if (reach !== null && reach.length === 0) return snapshot;

  const orgRows = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    db.select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(and(
        eq(organizations.partnerId, ctx.partnerId),
        isNull(organizations.deletedAt),
        // Breeze-managed orgs (the holding area, Quick Support) take no
        // contacts: a row naming one resolves to org-not-found.
        notHiddenOrgType(),
        ...(reach ? [inArray(organizations.id, reach)] : []),
      ))
  )) as SnapshotOrg[];

  for (const org of orgRows) {
    snapshot.orgById.set(org.id, org);
    pushInto(snapshot.orgsByName, normalizeContactName(org.name), org);
  }

  // Only organizations this batch can actually resolve to.
  const referenced = new Set<string>();
  for (const row of rows) {
    if (row.organizationId && snapshot.orgById.has(row.organizationId)) {
      referenced.add(row.organizationId);
      continue;
    }
    if (!row.organizationId && row.organization) {
      const matches = snapshot.orgsByName.get(normalizeContactName(row.organization)) ?? [];
      if (matches.length === 1) referenced.add(matches[0]!.id);
    }
  }
  const orgIds = [...referenced];
  if (orgIds.length === 0) return snapshot;

  const { siteRows, contactRows, linkRows } = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const loadedSites = await db
      .select({ id: sites.id, orgId: sites.orgId, name: sites.name })
      .from(sites)
      .where(inArray(sites.orgId, orgIds)) as SnapshotSite[];
    const loadedContacts = await db
      .select({
        id: contacts.id,
        orgId: contacts.orgId,
        siteId: contacts.siteId,
        name: contacts.name,
        email: contacts.email,
        isPrimary: contacts.isPrimary,
      })
      .from(contacts)
      .where(inArray(contacts.orgId, orgIds)) as SnapshotContact[];
    const loadedLinks = await db
      .select({
        contactId: contactExternalLinks.contactId,
        orgId: contactExternalLinks.orgId,
        system: contactExternalLinks.system,
        externalId: contactExternalLinks.externalId,
      })
      .from(contactExternalLinks)
      .where(inArray(contactExternalLinks.orgId, orgIds)) as Array<{
        contactId: string; orgId: string; system: string; externalId: string;
      }>;
    return { siteRows: loadedSites, contactRows: loadedContacts, linkRows: loadedLinks };
  }));

  // EVERY site is indexed by name, deliberately, even ones the caller cannot
  // reach: a row naming a barred site has to resolve far enough for `resolveRow`
  // to refuse it with a site-access reason. Reporting `No site named "Depot"`
  // instead would misattribute the refusal to a typo.
  for (const site of siteRows) {
    pushInto(snapshot.sitesByName, key(site.orgId, normalizeContactName(site.name)), site);
  }

  // Contacts, by contrast, are indexed only when the caller can reach their
  // site. A barred-site contact is therefore never matched and never has its
  // name or email echoed back in a preview row — invisible in exactly the way
  // an out-of-reach ORGANIZATION's contacts are, so neither answer is an
  // existence oracle.
  //
  // The cost, and the RULING on it: a row that would have matched a hidden
  // contact reads as `create` and is CREATED. That is fail-closed only when the
  // row carries an externalId — `contact_external_links_uniq` then rejects the
  // link with 23505 and the row is reported `write-failed` with nothing
  // committed. For a plain name/email row there is no such constraint
  // (`contacts_org_email_idx` is a non-unique index, db/schema/contacts.ts:89),
  // so the INSERT succeeds and a site-confined importer lands an ORG-LEVEL
  // near-duplicate of a person they cannot see. ACCEPTED (#3258 review): the
  // alternative is to tell the caller that a contact they may not see exists,
  // which is the disclosure this whole bound exists to prevent. Tracked as a
  // follow-up on the PR; the duplicate is visible to anyone who CAN see both.
  for (const contact of contactRows) {
    if (!snapshot.canReachSite(contact.siteId)) continue;
    snapshot.contactById.set(contact.id, contact);
    if (contact.email) {
      pushInto(snapshot.contactsByEmail, key(contact.orgId, contact.email.toLowerCase()), contact);
    }
    if (contact.name) {
      pushInto(snapshot.contactsByName, key(contact.orgId, normalizeContactName(contact.name)), contact);
    }
  }
  for (const link of linkRows) {
    if (!snapshot.contactById.has(link.contactId)) continue;
    snapshot.contactByLink.set(key(link.orgId, link.system, link.externalId), link.contactId);
  }
  return snapshot;
}

interface NormalizedRow {
  index: number;
  row: ContactImportRow;
  name: string | null;
  normalizedName: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  title: string | null;
  roles: string[] | null;
  system: string;
  externalId: string | null;
}

function clean(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeRows(rows: ContactImportRow[]): NormalizedRow[] {
  return rows.map((row, index) => {
    const name = clean(row.name);
    return {
      index,
      row,
      name,
      normalizedName: name === null ? null : normalizeContactName(name),
      email: normalizeContactEmail(row.email),
      phone: clean(row.phone),
      mobile: clean(row.mobile),
      title: clean(row.title),
      roles: row.roles === undefined ? null : row.roles.map((r) => r.trim()).filter(Boolean),
      system: clean(row.externalSystem) ?? DEFAULT_CONTACT_IMPORT_SYSTEM,
      externalId: clean(row.externalId),
    };
  });
}

interface Resolution {
  annotation: ContactRowAnnotation;
  organizationId: string | null;
  organizationName?: string;
  siteId: string | null;
  contactId: string | null;
  matched?: SnapshotContact;
  conflictReason?: string;
  /** Non-fatal disclosure carried onto the preview row; see AnnotatedContactRow. */
  warning?: string;
}

/**
 * Which organization a row lands in. Shared by the duplicate pre-pass and by
 * `resolveRow` so the two can never disagree about a row's tenant.
 *
 * An id outside the snapshot is indistinguishable from a name that matches
 * nothing — deliberately, so neither answer reveals that another partner's
 * organization exists.
 */
function resolveRowOrg(
  row: ContactImportRow,
  snapshot: Snapshot,
): { org: SnapshotOrg } | { annotation: ContactRowAnnotation; conflictReason: string } {
  if (row.organizationId) {
    const org = snapshot.orgById.get(row.organizationId);
    if (!org) {
      return { annotation: 'org-not-found', conflictReason: 'No such organization under this partner' };
    }
    return { org };
  }
  const named = clean(row.organization);
  if (!named) return { annotation: 'conflict', conflictReason: 'Row names no organization' };

  const candidates = snapshot.orgsByName.get(normalizeContactName(named)) ?? [];
  if (candidates.length === 0) {
    return { annotation: 'org-not-found', conflictReason: `No organization named "${named}"` };
  }
  if (candidates.length > 1) {
    return { annotation: 'conflict', conflictReason: `Multiple organizations are named "${named}"` };
  }
  return { org: candidates[0]! };
}

/**
 * Derive one row's annotation against the snapshot. Called at preview AND
 * again at commit against a freshly loaded snapshot, so a row whose state moved
 * in between is caught by `checkExpectation` rather than silently re-targeted.
 */
function resolveRow(
  normalized: NormalizedRow,
  snapshot: Snapshot,
  duplicateLinkKeys: Set<string>,
): Resolution {
  const { row } = normalized;

  // 1. Organization.
  const orgResult = resolveRowOrg(row, snapshot);
  if (!('org' in orgResult)) {
    return {
      annotation: orgResult.annotation,
      organizationId: null,
      siteId: null,
      contactId: null,
      conflictReason: orgResult.conflictReason,
    };
  }
  const org = orgResult.org;
  const base = { organizationId: org.id, organizationName: org.name };

  // 2. The row must be able to produce a legal contacts row.
  const rowConflict = (conflictReason: string): Resolution =>
    ({ ...base, annotation: 'conflict', siteId: null, contactId: null, conflictReason });

  if (normalized.name === null && normalized.email === null
    && normalized.phone === null && normalized.mobile === null) {
    return rowConflict('Row has no name, email, phone, or mobile');
  }
  const badRole = normalized.roles?.find((role) => !ROLE_SET.has(role));
  if (badRole) return rowConflict(`Unknown contact role "${badRole}"`);
  // #8313 W4b: `ticket-import:*` marks the contacts a ticket import created;
  // a file naming it could match or adopt them, so it is refused before the
  // link lookup below.
  if (isReservedContactLinkSystem(normalized.system)) {
    return rowConflict(`External system "${normalized.system.slice(0, 64)}" is reserved for ticket imports`);
  }

  // 3. Optional site pin. An unresolvable pin is a conflict, never a silent
  //    demotion to an org-level contact — that would file the contact under the
  //    wrong scope and silently change which jsonb column projects it.
  let siteId: string | null = null;
  const siteName = clean(row.site);
  if (siteName) {
    const candidates = snapshot.sitesByName.get(key(org.id, normalizeContactName(siteName))) ?? [];
    if (candidates.length === 0) return rowConflict(`No site named "${siteName}" in ${org.name}`);
    if (candidates.length > 1) {
      return rowConflict(`Multiple sites in ${org.name} are named "${siteName}"`);
    }
    siteId = candidates[0]!.id;
    // Site-axis confinement. Deliberately a `conflict` and not `org-not-found`:
    // the ORGANIZATION resolved fine and the caller can see it, so reporting an
    // org-axis refusal would send them hunting the wrong boundary.
    if (!snapshot.canReachSite(siteId)) {
      return rowConflict(`Site "${siteName}" in ${org.name} is outside your site access`);
    }
  }

  const resolved = { ...base, siteId };

  // 4. Identity. The durable link wins; email and name are hints only.
  if (normalized.externalId) {
    if (duplicateLinkKeys.has(key(org.id, normalized.system, normalized.externalId))) {
      return { ...resolved, annotation: 'conflict', contactId: null,
        conflictReason: `External id "${normalized.externalId}" appears on more than one row in this file` };
    }
    const linked = snapshot.contactByLink.get(key(org.id, normalized.system, normalized.externalId));
    const contact = linked ? snapshot.contactById.get(linked) : undefined;
    if (contact) {
      return { ...resolved, annotation: 'link-match', contactId: contact.id, matched: contact };
    }
    // No link yet: fall through, so a first import still SEES the person who is
    // already there rather than minting a duplicate beside them.
  }

  // A shared mailbox is one address belonging to several real people, so an
  // ambiguous hint cannot identify one of them. That is only FATAL for a row
  // with no durable identity of its own: a row carrying an externalId gets a
  // link row on create, so the source has vouched for a distinct person and
  // every later import resolves it by link. Refusing those would make the
  // fourth person on a shared mailbox permanently unimportable — the very
  // shape contacts_org_email_idx is non-unique to allow.
  //
  // Overriding an ambiguity is a judgement call, so it is DISCLOSED rather than
  // silent: the row still resolves to `create`, but carries a `warning` the
  // preview UI shows, because a deliberate near-duplicate that renders as an
  // ordinary fresh contact is indistinguishable from an import mistake.
  const identified = normalized.externalId !== null;
  const ambiguous = (reason: string, warning: string): Resolution => (identified
    ? { ...resolved, annotation: 'create', contactId: null, warning }
    : { ...resolved, annotation: 'conflict', contactId: null, conflictReason: reason });

  if (normalized.email) {
    const candidates = snapshot.contactsByEmail.get(key(org.id, normalized.email)) ?? [];
    if (candidates.length === 1) {
      return { ...resolved, annotation: 'email-match', contactId: candidates[0]!.id, matched: candidates[0] };
    }
    if (candidates.length > 1) {
      return ambiguous(
        `${candidates.length} contacts in ${org.name} already use ${normalized.email}`
          + ' — give the row an externalId to say which person it is',
        `${candidates.length} existing contacts in ${org.name} share ${normalized.email};`
          + ' creating another, because this row carries its own externalId',
      );
    }
  }

  if (normalized.normalizedName) {
    const candidates = snapshot.contactsByName.get(key(org.id, normalized.normalizedName)) ?? [];
    if (candidates.length === 1) {
      return { ...resolved, annotation: 'name-match', contactId: candidates[0]!.id, matched: candidates[0] };
    }
    if (candidates.length > 1) {
      return ambiguous(
        `${candidates.length} contacts in ${org.name} are named "${normalized.name}"`
          + ' — give the row an externalId to say which person it is',
        `${candidates.length} existing contacts in ${org.name} are named "${normalized.name}";`
          + ' creating another, because this row carries its own externalId',
      );
    }
  }

  return { ...resolved, annotation: 'create', contactId: null };
}

/**
 * `(organizationId, system, externalId)` triples used by more than one row in
 * this batch.
 *
 * ORG-SCOPED, matching `contact_external_links_uniq`. A partner-wide key would
 * refuse the shipped identity model outright: one person can work for two of an
 * MSP's customers, so the SAME source contact id legitimately appears under two
 * organizations in one file (db/schema/contacts.ts documents exactly this).
 * Rows whose organization does not resolve are skipped — they are already
 * refused on the org axis, and they have no tenant to be a duplicate within.
 */
function findDuplicateLinkKeys(normalized: NormalizedRow[], snapshot: Snapshot): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of normalized) {
    if (!row.externalId) continue;
    const orgResult = resolveRowOrg(row.row, snapshot);
    if (!('org' in orgResult)) continue;
    const k = key(orgResult.org.id, row.system, row.externalId);
    if (seen.has(k)) duplicates.add(k);
    else seen.add(k);
  }
  return duplicates;
}

export async function previewContactImport(
  rows: ContactImportRow[],
  ctx: ContactImportContext,
): Promise<AnnotatedContactRow[]> {
  const snapshot = await loadSnapshot(rows, ctx);
  const normalized = normalizeRows(rows);
  const duplicates = findDuplicateLinkKeys(normalized, snapshot);

  return normalized.map((r) => {
    const resolution = resolveRow(r, snapshot, duplicates);
    return {
      ...r.row,
      index: r.index,
      annotation: resolution.annotation,
      organizationId: resolution.organizationId,
      ...(resolution.organizationName ? { organizationName: resolution.organizationName } : {}),
      siteId: resolution.siteId,
      contactId: resolution.contactId,
      ...(resolution.matched
        ? { matchedContactName: resolution.matched.name, matchedContactEmail: resolution.matched.email }
        : {}),
      ...(resolution.conflictReason ? { conflictReason: resolution.conflictReason } : {}),
      ...(resolution.warning ? { warning: resolution.warning } : {}),
    };
  });
}

interface ExpectationProblem {
  error: string;
  code: ContactImportErrorCode;
}

/**
 * Validate a commit row's re-derived annotation against the client's
 * acknowledgement. Mirrors `orgImport`'s `checkExpectation`: the annotation
 * guard runs first, then identity pinning, then the "never auto-apply a fuzzy
 * match" refusal.
 */
function checkExpectation(
  row: CommitContactRowInput,
  derived: ContactRowAnnotation,
  matchedContactId: string | null,
  matchedName: string | null | undefined,
): ExpectationProblem | null {
  // Handled by the caller, which reports the conflict reason instead.
  if (derived === 'conflict' || derived === 'org-not-found') return null;

  if (row.expectedAnnotation && row.expectedAnnotation !== derived) {
    return {
      code: 'annotation-changed',
      error: `Annotation changed since preview: expected "${row.expectedAnnotation}", now "${derived}" — re-run preview`,
    };
  }
  // Identity pinning: an acknowledgement made against contact X must not be
  // transferred to whoever took over that address or name since preview.
  if (row.expectedContactId && matchedContactId && matchedContactId !== row.expectedContactId) {
    return {
      code: 'match-changed',
      error: 'Match changed since preview: the row now resolves to a different contact — re-run preview',
    };
  }
  if (row.expectedContactId && !matchedContactId) {
    return {
      code: 'match-changed',
      error: 'Match changed since preview: the previously matched contact no longer matches — re-run preview',
    };
  }
  if (derived === 'email-match' || derived === 'name-match') {
    const by = derived === 'email-match' ? 'email address' : 'name';
    if (row.expectedAnnotation !== derived) {
      return {
        code: 'match-unconfirmed',
        error: `Row matches existing contact "${matchedName ?? 'unnamed'}" by ${by}`
          + ` — confirm by committing with expectedAnnotation "${derived}"`
          + ' and expectedContactId set to the matched contact',
      };
    }
    // A fuzzy acknowledgement is only meaningful when it names the contact it
    // was given for. `commitContactImportRowSchema` requires the pin at the
    // wire, so this is unreachable from the routes — it is here because the
    // service is also reached directly, and an unpinned acknowledgement is
    // exactly the transfer the pinning above exists to refuse.
    if (!row.expectedContactId) {
      return {
        code: 'match-unconfirmed',
        error: `Row matches existing contact "${matchedName ?? 'unnamed'}" by ${by}`
          + ' — the acknowledgement must also carry expectedContactId naming that contact',
      };
    }
  }
  return null;
}

/**
 * Attach the original thrown error WITHOUT making it serializable: routes hand
 * the summary straight to `c.json(...)`, and a stack trace (or a pg error
 * carrying query text) must never reach a response body. Read `entry.cause`
 * in-process; never serialize it.
 */
function withCause(entry: ContactImportErrorEntry, cause: unknown): ContactImportErrorEntry {
  Object.defineProperty(entry, 'cause', { value: cause, enumerable: false, writable: false });
  return entry;
}

/**
 * Stable, non-leaking copy for a failed row.
 *
 * A postgres.js error's `.message` carries the failing statement's detail —
 * column values, constraint text, sometimes the query itself — so it is
 * customer PII and schema disclosure in one string and must never reach the
 * response body. Known SQLSTATEs get useful fixed copy; anything else, pg or
 * not, collapses to the generic line. The raw message is logged, and the
 * original error rides along non-enumerably on `entry.cause`.
 */
const WRITE_FAILURE_COPY: Record<string, string> = {
  '23505': 'This contact conflicts with one that already exists',
  '23514': 'The contact is missing a name, email, phone, and mobile',
  '22001': 'A value on this row is too long for the field it targets',
};
// Keyed off isPgForeignKeyViolationCode, not a '23503' table entry: Postgres 18
// reports a RESTRICT refusal as 23001 (#11624).
const FOREIGN_KEY_WRITE_FAILURE = 'The organization or site this contact refers to no longer exists';
const GENERIC_WRITE_FAILURE = 'Could not write this contact — check the server log for details';

/**
 * A 23505 on `contact_external_links_uniq` is a different operator problem from
 * a contact-level duplicate: the CONTACT was fine, the source's external id is
 * already spoken for in this organization — by a contact the caller may not
 * even be able to see (a barred site; see `loadSnapshot`). "This contact
 * conflicts with one that already exists" sends them looking at the wrong row.
 */
const EXTERNAL_LINK_UNIQ = 'contact_external_links_uniq';

export function writeFailureMessage(err: unknown): string {
  if (isPgUniqueViolation(err, EXTERNAL_LINK_UNIQ)) {
    return 'This external id is already linked to another contact';
  }
  const code = pgErrorCode(err);
  if (isPgForeignKeyViolationCode(code)) return FOREIGN_KEY_WRITE_FAILURE;
  return (code && WRITE_FAILURE_COPY[code]) ?? GENERIC_WRITE_FAILURE;
}

/**
 * The patch a matched row applies. Only fields the row actually carries, so an
 * absent CSV column never clears stored data — see the merge-semantics ruling
 * in ./types.ts for why a blank cell is "no data" and never "clear this".
 *
 * `siteId` is included ONLY when the row named a site: an absent `site` means
 * "not specified" and must leave the contact where it is, never move it to org
 * level. When it IS named, `resolveRow` has already resolved it against the
 * organization (an unknown name never reaches here — it is a conflict).
 */
function matchedRowPatch(r: NormalizedRow, resolvedSiteId: string | null): UpdateContactInput {
  const patch: UpdateContactInput = {};
  if (r.name !== null) patch.name = r.name;
  if (r.email !== null) patch.email = r.email;
  if (r.phone !== null) patch.phone = r.phone;
  if (r.mobile !== null) patch.mobile = r.mobile;
  if (r.title !== null) patch.title = r.title;
  if (r.roles && r.roles.length > 0) patch.roles = r.roles;
  if (clean(r.row.site) !== null) patch.siteId = resolvedSiteId;
  return patch;
}

export async function commitContactImport(
  rows: CommitContactRowInput[],
  ctx: ContactImportContext,
  actor: ContactImportActor,
  options: { mode?: ContactImportMode } = {},
): Promise<ContactImportSummary> {
  // Defaults to 'skip', matching the org importer's `commitOrgImportSchema`.
  const mode = options.mode ?? 'skip';
  // Re-derived against state loaded NOW, not against whatever preview saw.
  const snapshot = await loadSnapshot(rows, ctx);
  const normalized = normalizeRows(rows);
  const duplicates = findDuplicateLinkKeys(normalized, snapshot);

  const summary: ContactImportSummary = { imported: [], updated: [], skipped: [], errors: [] };

  for (const r of normalized) {
    const row = r.row as CommitContactRowInput;
    const resolution = resolveRow(r, snapshot, duplicates);
    const organization = clean(row.organization) ?? resolution.organizationName;

    if (resolution.annotation === 'conflict' || resolution.annotation === 'org-not-found') {
      summary.errors.push({
        index: r.index,
        ...(organization ? { organization } : {}),
        error: resolution.conflictReason ?? 'Row is in conflict',
        code: resolution.annotation === 'org-not-found' ? 'org-not-found' : 'row-conflict',
      });
      continue;
    }

    const problem = checkExpectation(row, resolution.annotation, resolution.contactId, resolution.matched?.name);
    if (problem) {
      summary.errors.push({
        index: r.index,
        ...(organization ? { organization } : {}),
        error: problem.error,
        code: problem.code,
      });
      continue;
    }

    const orgId = resolution.organizationId!;

    if (resolution.annotation === 'link-match' && mode === 'skip') {
      // The durable link already says this row IS that contact, and skip mode
      // leaves it exactly as it stands, so re-importing the same file writes
      // nothing at all. `update` mode falls through and applies the row.
      summary.skipped.push({
        index: r.index, organizationId: orgId, contactId: resolution.contactId!, reason: 'already_linked',
      });
      continue;
    }

    try {
      // Each branch opens its OWN top-level transaction from outside any held
      // context, which is shape 2 of what `retryOnTransientLockError` supports:
      // a deadlock victim has fully rolled back, so the retry starts clean. The
      // rows here touch org and site parents in the same order crud.ts does
      // (#3911), so losing that race should cost a retry, not the row.
      if (resolution.annotation === 'create') {
        const { stored, ...result } = await retryOnTransientLockError(
          'contact-import row',
          () => createImportedContact(r, orgId, resolution.siteId, actor),
        );
        // Fold back BEFORE reporting: a throw here must leave the row in
        // `errors` only, never in `imported` AND `errors` both.
        applySnapshotWrite(snapshot, r, stored);
        summary.imported.push({ index: r.index, organizationId: orgId, ...result });
      } else {
        const { stored, ...result } = await retryOnTransientLockError(
          'contact-import row',
          () => applyMatchedContact(r, orgId, resolution, actor),
        );
        applySnapshotWrite(snapshot, r, stored, resolution.matched);
        summary.updated.push({ index: r.index, organizationId: orgId, ...result });
      }
    } catch (err) {
      // A ContactValidationError is the CRUD service refusing the row on a rule
      // only it can see (site not in org, merged row left with no identifier).
      // It is app-authored copy with no query text or column values in it, so
      // unlike a driver message it is safe to hand back verbatim — and far more
      // actionable than "check the server log".
      // So are the scheduled-report recipient refusals: the importing user
      // does not pass that rule, or the contact started receiving another
      // report meanwhile, and the row says why it was left as it is.
      const validation = err instanceof ContactValidationError
        ? err
        : err instanceof ContactReceivesScheduledReportsError
          ? { code: 'contact-receives-scheduled-reports' as const, message: err.message }
          : err instanceof ContactRecipientsChangedError
            ? { code: 'contact-report-recipients-changed' as const, message: err.message }
            : null;
      const node = pgErrorNode(err);
      const constraint = typeof node?.constraint_name === 'string' ? node.constraint_name
        : typeof node?.constraint === 'string' ? node.constraint : undefined;
      console.error('[contact-import] row failed', {
        partnerId: ctx.partnerId,
        index: r.index,
        // The SQLSTATE (or the service's own code) is what triage branches on;
        // without it every row failure looks alike in the log.
        code: validation?.code ?? pgErrorCode(err),
        ...(constraint ? { constraint } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
      summary.errors.push(withCause({
        index: r.index,
        ...(organization ? { organization } : {}),
        error: validation ? validation.message : writeFailureMessage(err),
        code: validation ? validation.code : 'write-failed',
      }, err));
    }
  }

  return summary;
}

/**
 * What one committed row produced: the three fields the summary reports, plus
 * the row as it now stands so `applySnapshotWrite` can re-index it.
 */
interface RowWriteOutcome {
  contactId: string;
  name: string | null;
  createdLink: boolean;
  stored: SnapshotContact;
}

/** One row's own transaction — see the module header on failure isolation. */
async function createImportedContact(
  r: NormalizedRow,
  orgId: string,
  siteId: string | null,
  actor: ContactImportActor,
): Promise<RowWriteOutcome> {
  // An org-level row carrying the billing role can become the org's billing
  // contact — the invoice recipient in organizations.billing_contact — so it is
  // created under the org lock and re-projected, exactly like crud.createContact.
  // Rows are always created non-primary, so nothing else here can move it.
  const feedsBillingProjection = siteId === null && (r.roles ?? []).includes(BILLING_ROLE);
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // Organization first, then the report rows the recipient check locks: the
    // order every billing writer takes (crud.createContact, the billing form).
    if (feedsBillingProjection) await lockOrganizationForProjection(db, orgId);
    // An org-level row whose role a series report rule names is a new
    // recipient of that report: the importing user must pass the recipient rule.
    await guardContactSeriesRecipientGrowth(db, {
      orgId,
      contactId: null,
      planned: { siteId, isPrimary: false, roles: r.roles ?? [], email: r.email },
      authority: actor.reportRecipientAuthority,
    });
    const [created] = await db.insert(contacts).values({
      orgId,
      siteId,
      name: r.name,
      email: r.email,
      phone: r.phone,
      mobile: r.mobile,
      title: r.title,
      ...(r.roles && r.roles.length > 0 ? { roles: r.roles } : {}),
      isPrimary: false,
      createdBy: actor.userId,
      createdVia: 'import',
    }).returning({ id: contacts.id });

    const contactId = (created as { id: string }).id;
    await syncLegacyContactRoles(db, {
      contactId,
      orgId,
      siteId,
      roles: r.roles ?? [],
    });
    for (const kind of ['email', 'mobile'] as const) {
      await recordDestinationChangeWithExecutor(db, { orgId, contactId, kind, value: r[kind], source: 'import', userId: null });
    }
    const createdLink = await attachLink(r, orgId, contactId, actor);
    if (feedsBillingProjection) await projectBillingContact(db, orgId);
    return {
      contactId,
      name: r.name,
      createdLink,
      stored: { id: contactId, orgId, siteId, name: r.name, email: r.email, isPrimary: false },
    };
  }));
}

/**
 * Apply a matched row: an acknowledged email/name match, or — in `update` mode
 * — a link-match.
 *
 * Routed through the CRUD service's `updateContact` rather than issuing its own
 * UPDATE: that function already owns primary demotion and the both-scope
 * re-projection of the legacy jsonb, and a matched row CAN move a contact
 * between scopes. Re-implementing the write here is how the site pin came to be
 * silently dropped in the first place.
 */
async function applyMatchedContact(
  r: NormalizedRow,
  orgId: string,
  resolution: Resolution,
  actor: ContactImportActor,
): Promise<RowWriteOutcome> {
  const matched = resolution.matched!;
  const patch = matchedRowPatch(r, resolution.siteId);
  // A link-match was IDENTIFIED by its `contact_external_links` row, so that
  // row already exists: re-inserting it violates contact_external_links_uniq
  // (23505) and would fail an otherwise-good update. Only a fuzzy match has an
  // acknowledgement left to persist.
  const alreadyLinked = resolution.annotation === 'link-match';
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const updated = await updateContact(db, matched.id, orgId, patch, {
      userId: actor.userId,
      destinationSource: 'import',
      reportRecipientAuthority: actor.reportRecipientAuthority,
    });
    // Only reachable if the contact was deleted between the snapshot and now.
    if (!updated) throw new Error('Matched contact no longer exists');

    // Persist the acknowledgement as a durable link so the next import
    // link-matches instead of asking for the same confirmation again.
    const createdLink = alreadyLinked ? false : await attachLink(r, orgId, matched.id, actor);

    return {
      contactId: matched.id,
      name: updated.name,
      createdLink,
      // Derived from the patch, not from `updated`: the patch is the authority
      // on what this row changed, and reading it back off the returned record
      // would couple the snapshot to whichever columns updateContact chooses
      // to SET.
      stored: {
        id: matched.id,
        orgId,
        siteId: patch.siteId === undefined ? matched.siteId : (patch.siteId ?? null),
        name: patch.name === undefined ? matched.name : (patch.name ?? null),
        email: patch.email === undefined ? matched.email : (patch.email ?? null),
        isPrimary: matched.isPrimary,
      },
    };
  }));
}

async function attachLink(
  r: NormalizedRow,
  orgId: string,
  contactId: string,
  actor: ContactImportActor,
): Promise<boolean> {
  if (!r.externalId) return false;
  // Never reached for a reserved system (resolveRow refuses the row); kept as
  // the write-side guard in case a caller skips the preview.
  assertContactLinkSystemAllowed(r.system);
  await db.insert(contactExternalLinks).values({
    contactId,
    orgId,
    system: r.system,
    externalId: r.externalId,
    createdBy: actor.userId,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Caller verification (#6354 W01): trusted directory import.
// ---------------------------------------------------------------------------

const DIRECTORY_READY_STATUSES = ['active', 'degraded'];

export function callerVerificationActorFromAuth(auth: AuthContext): CallerVerificationActor {
  return {
    userId: auth.user.id,
    partnerId: auth.partnerId,
    scope: auth.scope === 'organization' ? 'organization' : 'partner',
    accessibleOrgIds: auth.accessibleOrgIds,
    allowedSiteIds: auth.allowedSiteIds ?? null,
    displayName: auth.user.name ?? auth.user.email,
  };
}

/**
 * Bind a contact to a directory identity using a SERVER-SIDE Graph read as
 * the evidence. The uploaded CSV/API `commitContactImport` path never calls
 * this: an external id in a spreadsheet is a label, not proof.
 *
 * Three short DB phases bracket the Graph call so no request transaction is
 * held across it (self-managed route, #1105):
 *   1. reach + connection/tenant check;
 *   2. Graph `m365.user.get` (no DB context);
 *   3. re-check tenant under a share lock, then claim the binding.
 *
 * `directory_sync` mode also refreshes the contact's email from the directory
 * (import provenance). `technician_attested` stamps an attestation and does
 * NOT touch the contact's destination. A returned row with `revokedAt` set
 * means the claim collided; the caller reports 409 without discarding the
 * committed revocations.
 */
export async function importDirectoryContact(
  auth: AuthContext,
  input: { orgId: string; contactId: string; directoryObjectId: string; expectedTenantId: string },
  mode: 'directory_sync' | 'technician_attested' = 'directory_sync',
  /** The caller's permission set, for the scheduled-report recipient rule on the address refresh. */
  permissions?: UserPermissions,
): Promise<BindingRow> {
  const actor = callerVerificationActorFromAuth(auth);
  const connection = await withAuthDbAccessContext(auth, async () => {
    await reachableContact(actor, input.orgId, input.contactId);
    const [c] = await db.select().from(m365Connections)
      .where(and(eq(m365Connections.orgId, input.orgId), eq(m365Connections.profile, 'customer-graph-read')))
      .limit(1);
    if (!c?.tenantId || c.tenantId !== input.expectedTenantId || !DIRECTORY_READY_STATUSES.includes(c.status)) {
      throw new Error('Directory connection or tenant is not ready');
    }
    return c;
  });

  // Loaded lazily, and that is load-bearing: readActionService's static import
  // closure reaches services/aiTools.ts -> aiToolsAgentLogs -> commandQueue ->
  // routes/agentWs.ts (the closure workerRegistry.ts documents for
  // m365SyncWorker). This module is imported by routes/orgContacts.ts and so by
  // routes/orgs.ts, so a STATIC import would drag the entire AI tool registry
  // and the agent WebSocket router into every organizations route's module
  // graph — for one Graph read on the manual-binding path only.
  const { executeM365ReadAction } = await import('../m365ControlPlane/readActionService');
  const result = await executeM365ReadAction(auth, { type: 'm365.user.get', userIdOrUpn: input.directoryObjectId }, input.orgId);
  if (!result.ok) throw new Error(result.message);
  if (result.kind !== 'resource') throw new Error('Expected a directory user');
  const user = result.resource as { id: string; userPrincipalName?: string; mail?: string; displayName?: string };
  if (typeof user.id !== 'string' || user.id.toLowerCase() !== input.directoryObjectId.toLowerCase()) {
    throw new Error('Directory object mismatch');
  }

  return withAuthDbAccessContext(auth, async () => {
    const [current] = await db.select().from(m365Connections).where(eq(m365Connections.id, connection.id)).limit(1).for('share');
    if (!current || current.tenantId !== connection.tenantId || !DIRECTORY_READY_STATUSES.includes(current.status)) {
      throw new Error('Directory tenant changed');
    }
    await reachableContact(actor, input.orgId, input.contactId);
    const claim = {
      orgId: input.orgId, contactId: input.contactId, entraTenantId: connection.tenantId!, entraOid: user.id,
      upn: user.userPrincipalName ?? null,
    };
    if (mode === 'technician_attested') return attestBinding(actor, claim);
    // Identity namespace lock BEFORE the contact lock updateContact takes.
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`caller-identity:${input.orgId}`}))`);
    const directoryEmail = user.mail ?? user.userPrincipalName;
    if (directoryEmail) {
      await updateContact(db, input.contactId, input.orgId, { email: directoryEmail }, {
        userId: auth.user.id,
        destinationSource: 'import',
        reportRecipientAuthority: { auth, permissions },
      });
    }
    await upsertDirectorySyncBinding(claim);
    const rows = await db.select().from(callerVerificationSubjectBindings)
      .where(and(
        eq(callerVerificationSubjectBindings.orgId, input.orgId),
        eq(callerVerificationSubjectBindings.contactId, input.contactId),
        eq(callerVerificationSubjectBindings.entraOid, user.id),
      ))
      .orderBy(desc(callerVerificationSubjectBindings.createdAt))
      .limit(1);
    return rows[0]!;
  });
}
