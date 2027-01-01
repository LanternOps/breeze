import type { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
import { organizations, contactExternalLinks } from '../db/schema';
import { requireInteractiveSession, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { PG_UUID_REGEX } from '../utils/uuid';
import { resolveImportPartnerId } from './importScope';
import {
  ContactValidationError,
  countContacts,
  createContact,
  deleteContact,
  findContactScope,
  listContacts,
  updateContact,
  type ContactActor,
  type ContactRecord,
} from '../services/contacts/crud';
import { getPagination } from '../utils/pagination';
import { commitContactImport, previewContactImport } from '../services/contacts/import';
import { contactCreateAuditEvent, writeContactAudit, writeContactImportAudits } from '../services/contacts/audit';
import { confirmContactsAsRequester, loadContactSites, type RequesterConfirmResult } from '../services/contacts/requesterConfirm';
import {
  commitContactImportRowSchema,
  contactImportRowSchema,
  createContactSchema,
  updateContactSchema,
} from '../services/contacts/schemas';
import { MAX_IMPORT_ROWS, type ContactImportContext } from '../services/contacts/types';
import {
  ContactCustomFieldError,
  attachContactCustomFields,
  loadContactCustomFieldDefinitions,
  loadContactCustomFieldValues,
  writeContactCustomFields,
} from '../services/contacts/customFields';
import {
  ContactReceivesScheduledReportsError,
  ContactRecipientsChangedError,
} from '../services/contacts/reportRecipientAddress';

/**
 * First-class organization contacts (#3258, epic #3249 Phase 3): CRUD plus the
 * dedicated preview/commit importer.
 *
 * Registered ONTO `orgRoutes` rather than mounted as its own app, matching
 * routes/orgPortalSettings.ts, orgPortalUsers.ts and orgTicketSettings.ts — it
 * inherits orgRoutes' authMiddleware that way, and mounting at the top-level
 * api app would silently skip auth.
 *
 * Handlers are thin: validation beyond the wire shape, the legacy-jsonb
 * re-projection, and the audit event shapes all live in services/contacts/*,
 * because the `add_contact` AI tool reaches the same services without passing
 * through any of these routes.
 */

const listQuerySchema = z.object({
  /** The literal 'none' selects org-level contacts; a uuid pins to that site. */
  siteId: z.union([z.literal('none'), z.string().guid()]).optional(),
  role: z.string().min(1).max(64).optional(),
  // Same params and same envelope as GET /orgs/sites, so the web client's
  // paging code is the same on both lists.
  page: z.string().optional(),
  limit: z.string().optional(),
});

const previewImportSchema = z.object({
  partnerId: z.string().guid().optional(),
  rows: z.array(contactImportRowSchema).min(1).max(MAX_IMPORT_ROWS),
});

const commitImportSchema = z.object({
  partnerId: z.string().guid().optional(),
  rows: z.array(commitContactImportRowSchema).min(1).max(MAX_IMPORT_ROWS),
  // Same option, same name and same default as the org importer
  // (routes/orgs.ts:1697): 'skip' leaves an acknowledged match untouched,
  // 'update' overwrites its fields from the row. Defaulted rather than
  // required so an existing caller keeps the non-destructive behaviour.
  mode: z.enum(['skip', 'update']).default('skip'),
});

/**
 * Resolve the organization named in the path, 404-ing on anything the caller
 * cannot reach. Duplicated from the sibling org sub-route files per the pattern
 * established there, with one deliberate difference: the reach check covers
 * ORGANIZATION scope too, because contact reads admit org-scoped tokens and
 * `canAccessOrg` is false for any org outside the token's allowlist.
 */
const confirmRequesterBulkSchema = z.object({
  contactIds: z.array(z.string().guid()).min(1).max(100),
}).strict();

function pickRequesterConfirmResult(r: RequesterConfirmResult) {
  return { confirmed: r.confirmed, alreadyConfirmed: r.alreadyConfirmed, notFound: r.notFound };
}

/** One audit event per contact this call confirmed (W03). */
function auditRequesterConfirmations(c: any, orgId: string, r: RequesterConfirmResult): void {
  for (const contact of r.confirmedContacts) {
    writeContactAudit(c, {
      orgId,
      action: 'contact.requester_confirmed',
      contactId: contact.id,
      contactName: contact.name,
      details: { contactId: contact.id, createdVia: contact.createdVia },
    });
  }
}

export async function resolveAccessibleOrg(c: any): Promise<{ id: string } | Response> {
  const auth = c.get('auth') as AuthContext;
  const id = c.req.param('id')!;
  // Shape-check before the database: `id` feeds a uuid column, where a
  // non-UUID raises 22P02 — an uncaught 500 any caller could pump.
  if (!PG_UUID_REGEX.test(id)) return c.json({ error: 'Organization not found' }, 404);
  if (auth.scope !== 'system' && !auth.canAccessOrg(id)) {
    return c.json({ error: 'Organization not found' }, 404);
  }
  const rows = await db.select({ id: organizations.id }).from(organizations)
    .where(and(eq(organizations.id, id), isNull(organizations.deletedAt))).limit(1);
  if (!rows[0]) return c.json({ error: 'Organization not found' }, 404);
  return { id };
}

/**
 * resolveAccessibleOrg for a write that adds or changes the org's contacts:
 * also refuses a Breeze-managed org (409). The list and DELETE keep
 * resolveAccessibleOrg.
 */
async function resolveWritableOrg(c: any): Promise<{ id: string } | Response> {
  const org = await resolveAccessibleOrg(c);
  if (org instanceof Response) return org;
  const refusal = await managedOrgRefusal(org.id);
  if (refusal) return c.json(refusal, 409);
  return org;
}

/**
 * Site-axis reach for ONE contact scope.
 *
 * `AuthContext.allowedSiteIds` / `canAccessSite` (middleware/auth.ts:136-201,
 * 693-721) is an app-layer sub-org restriction: RLS on `contacts` is the ORG
 * axis, exactly as it is on `sites`, so nothing in the database stops a
 * site-confined user from reading or writing a sibling site's contacts. Every
 * handler below therefore consults this explicitly, the same way
 * `GET /orgs/sites` (routes/orgs.ts:2357-2382) and `PATCH /orgs/sites/:id`
 * (:2566-2569) do.
 *
 * A `null` site — an ORG-LEVEL contact — is always reachable. That is the
 * deliberate difference from `auth.canAccessSite`, which denies a null siteId
 * because a device with no site assignment must stay hidden: here the site
 * allowlist confines a caller WITHIN an org rather than narrowing their org
 * reach, and an org-level contact belongs to the org, not to any site.
 */
export function canReachContactSite(auth: AuthContext, siteId: string | null | undefined): boolean {
  if (siteId === null || siteId === undefined) return true;
  return auth.canAccessSite?.(siteId) ?? true;
}

/**
 * Resolve the organization AND site owning the contact named in the path. The
 * `/contacts/:contactId` routes carry neither, so reach is re-asserted here;
 * "not visible", "not yours" and "pinned to a site you cannot reach" all
 * collapse to 404, so the response is never an existence oracle.
 */
async function resolveContactOrg(c: any): Promise<{ contactId: string; orgId: string; siteId: string | null } | Response> {
  const auth = c.get('auth') as AuthContext;
  const contactId = c.req.param('contactId')!;
  if (!PG_UUID_REGEX.test(contactId)) return c.json({ error: 'Contact not found' }, 404);

  const scope = await findContactScope(db, contactId);
  if (!scope) return c.json({ error: 'Contact not found' }, 404);
  if (auth.scope !== 'system' && !auth.canAccessOrg(scope.orgId)) {
    return c.json({ error: 'Contact not found' }, 404);
  }
  if (!canReachContactSite(auth, scope.siteId)) {
    return c.json({ error: 'Contact not found' }, 404);
  }
  return { contactId, ...scope };
}

/** resolveContactOrg for a write that changes the contact (not DELETE). */
async function resolveWritableContactOrg(c: any): Promise<{ contactId: string; orgId: string; siteId: string | null } | Response> {
  const resolved = await resolveContactOrg(c);
  if (resolved instanceof Response) return resolved;
  const refusal = await managedOrgRefusal(resolved.orgId);
  if (refusal) return c.json(refusal, 409);
  return resolved;
}

/**
 * The importer resolves organization names within ONE partner, so a partner is
 * required. An organization-scoped token carries one, and its single-org
 * allowlist bounds the writes, so it is admitted per spec S4.
 */
function resolveImportContext(
  auth: AuthContext,
  bodyPartnerId: string | undefined,
): ContactImportContext | { error: string; status: 400 | 403 } {
  const resolved = resolveImportPartnerId(auth, bodyPartnerId, 'contacts');
  if ('error' in resolved) return resolved;

  // The caller's own organization allowlist travels with the request: the
  // importer's snapshot READS and its row writes both run in a SYSTEM db
  // context — on the preview path exactly as on commit — so RLS is not the
  // boundary on either, and this context is the whole of it. Null is system
  // scope (unrestricted); for an organization token this is the single org,
  // which is what makes admitting that scope safe — rows naming any other
  // organization come back `org-not-found` and write nothing.
  //
  // The SITE allowlist travels for the stronger reason that RLS never enforced
  // the site axis at all, in a system context or out of one.
  return {
    partnerId: resolved.partnerId,
    accessibleOrgIds: auth.accessibleOrgIds ?? null,
    allowedSiteIds: auth.allowedSiteIds ?? null,
  };
}

function actorFrom(c: any): ContactActor {
  // A technician typed it: human-sourced destination provenance (#6354).
  return { userId: (c.get('auth') as AuthContext).user?.id ?? null, destinationSource: 'technician' };
}

/** A service refusal is the caller's fault, so it is a 4xx rather than a 500. */
function validationResponse(c: any, err: unknown): Response | null {
  // An address change on a contact who receives a scheduled report, by a
  // caller without the report recipient rule (or a race with a new recipient).
  if (err instanceof ContactReceivesScheduledReportsError || err instanceof ContactRecipientsChangedError) {
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  // A custom-field value the definition refuses: unknown key, wrong type, not a
  // choice, out of range. The caller's to fix, so never a 500.
  if (err instanceof ContactCustomFieldError) {
    return c.json({ error: err.message, code: err.code, fieldKey: err.fieldKey }, 400);
  }
  if (!(err instanceof ContactValidationError)) return null;
  return c.json({ error: err.message, code: err.code }, 400);
}

export function registerOrgContactsRoutes(orgRoutes: Hono) {
  // RULING (review round 2): the gate is ORGS_READ / ORGS_WRITE plus MFA on
  // every write, per spec S4 — deliberately NOT a `requireOrgReadUnlessOwnOrg`
  // shortcut that would admit any organization-scoped caller to their own org's
  // contacts regardless of grants. Contacts are customer PII, so an org user
  // who was never granted organizations:read gets an honest, fail-closed 403
  // rather than an implicit grant derived from their token's scope.
  //
  // RULING (review round 3), on the sites:write question these routes raise:
  // a contact write that pins a site and sets `isPrimary` re-projects
  // `sites.contact` under organizations:write ALONE, and that is intended. The
  // sibling org importer (routes/orgs.ts:1700) additionally demands
  // sites:write because it CREATES site rows (#3242) — a different act. Here
  // no site row is created, renamed, moved or deleted: contacts are org-owned
  // records, and `sites.contact` is a compatibility PROJECTION of whichever
  // contact holds the site's primary flag, maintained by the single writer in
  // services/contacts/compat.ts. Requiring sites:write to file a contact would
  // gate customer-contact management behind a site-administration grant that
  // says nothing about it. The rule this encodes: whoever can write the
  // organization can manage its contacts; sites:write is for site rows
  // themselves. The site AXIS is still enforced independently of the
  // permission — see canReachContactSite, which confines a sub-org-restricted
  // caller to the sites they can reach.
  const requireOrgRead = requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action);
  const requireOrgWrite = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);

  // ── Import ────────────────────────────────────────────────────────────────
  // Registered before `/contacts/:contactId` for readability; the methods do
  // not overlap, so ordering is not load-bearing.

  orgRoutes.post(
    '/contacts/import/preview',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    zValidator('json', previewImportSchema),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const { rows, partnerId: bodyPartnerId } = c.req.valid('json');
      const ctx = resolveImportContext(auth, bodyPartnerId);
      if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status);

      return c.json({ rows: await previewContactImport(rows, ctx) });
    },
  );

  orgRoutes.post(
    '/contacts/import',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    zValidator('json', commitImportSchema),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const { rows, partnerId: bodyPartnerId, mode } = c.req.valid('json');
      const ctx = resolveImportContext(auth, bodyPartnerId);
      if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status);

      const summary = await commitContactImport(rows, ctx, {
        ...actorFrom(c),
        // The importing user: a row that moves the address of a contact who
        // receives a scheduled report needs the report recipient rule.
        reportRecipientAuthority: { auth, permissions: c.get('permissions') as UserPermissions | undefined },
      }, { mode });

      // commitContactImport writes no audit events of its own — it has no Hono
      // context — so every route that commits an import must write them here.
      writeContactImportAudits(c, { summary, source: 'contact_import' });

      // Always 200, including a partial success: the web caller consumes this
      // through runAction, which reads a failure body as a hard failure and
      // would hide the rows that DID import.
      return c.json(summary);
    },
  );

  // ── CRUD ──────────────────────────────────────────────────────────────────

  orgRoutes.get(
    '/organizations/:id/contacts',
    requireScope('organization', 'partner', 'system'),
    requireOrgRead,
    zValidator('query', listQuerySchema),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const org = await resolveAccessibleOrg(c);
      if (org instanceof Response) return org;
      const { siteId, role, ...pagination } = c.req.valid('query');
      const { page, limit, offset } = getPagination(pagination);

      // A filter naming a barred site is a 403, matching the sibling
      // PATCH /orgs/sites/:id (routes/orgs.ts:2566-2569). Returning an empty
      // page instead would read to the client as "that site has no contacts".
      if (siteId !== undefined && siteId !== 'none' && !canReachContactSite(auth, siteId)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }

      const filters = {
        ...(siteId === undefined ? {} : { siteId: siteId === 'none' ? null : siteId }),
        ...(role ? { role } : {}),
        ...(auth.allowedSiteIds ? { allowedSiteIds: auth.allowedSiteIds } : {}),
      };
      const total = await countContacts(db, org.id, filters);
      const data = await listContacts(db, org.id, filters, { limit, offset });
      const contactIds = (data as { id: string }[]).map((row) => row.id);
      const cippLinks = contactIds.length
        ? await db
            .select({ contactId: contactExternalLinks.contactId, externalId: contactExternalLinks.externalId })
            .from(contactExternalLinks)
            .where(and(eq(contactExternalLinks.system, 'cipp'), eq(contactExternalLinks.orgId, org.id)))
        : [];
      const cippByContact = new Map(cippLinks.map((row) => [row.contactId, row.externalId]));
      // #3843: contact-scoped custom fields ride on the same page. The
      // definitions are loaded once for the whole page (they are org/partner
      // governance rows, not per-contact), and the values for exactly the
      // contacts on this page — never a per-contact query in a loop.
      const [definitions, valuesByContact] = await Promise.all([
        loadContactCustomFieldDefinitions(org.id),
        loadContactCustomFieldValues(org.id, contactIds),
      ]);
      const enriched = attachContactCustomFields(
        (data as { id: string }[]).map((row) => ({
          ...row,
          cipp: cippByContact.has(row.id) ? { externalId: cippByContact.get(row.id) } : undefined,
        })),
        definitions,
        valuesByContact,
      );
      return c.json({ data: enriched, pagination: { page, limit, total } });
    },
  );

  orgRoutes.post(
    '/organizations/:id/contacts',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    zValidator('json', createContactSchema),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const org = await resolveWritableOrg(c);
      if (org instanceof Response) return org;
      const body = c.req.valid('json');

      // Before any write: a site-confined caller must not file a contact under
      // a site they cannot reach.
      if (!canReachContactSite(auth, body.siteId)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }

      let contact: ContactRecord;
      try {
        // orgId last: the PATH names the organization, never the body.
        const { customFields, ...contactBody } = body;
        contact = await createContact(db, { ...contactBody, orgId: org.id, createdVia: 'staff' }, {
          ...actorFrom(c),
          // The creator's own authority: a new contact a report series rule
          // names (org primary, org-level role) needs the report recipient rule.
          reportRecipientAuthority: { auth, permissions: c.get('permissions') as UserPermissions | undefined },
        });
        // #3843: values land after the contact exists, in the same request
        // transaction, so a refused value rolls the contact back with it.
        if (customFields?.length) {
          await withDbTransaction(() => writeContactCustomFields(db, org.id, contact.id, customFields));
        }
      } catch (err) {
        const refusal = validationResponse(c, err);
        if (refusal) return refusal;
        throw err;
      }

      // Shared with the add_contact AI tool via contactCreateAuditEvent, so
      // the two CREATE audit payloads cannot drift (review finding).
      const createEvent = contactCreateAuditEvent(contact);
      writeContactAudit(c, {
        orgId: org.id,
        action: createEvent.action,
        contactId: createEvent.resourceId,
        contactName: createEvent.resourceName,
        details: createEvent.details,
      });
      return c.json({ data: contact }, 201);
    },
  );

  orgRoutes.patch(
    '/contacts/:contactId',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    zValidator('json', updateContactSchema),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const resolved = await resolveWritableContactOrg(c);
      if (resolved instanceof Response) return resolved;
      const body = c.req.valid('json');

      // The CURRENT site was checked in resolveContactOrg (404, no oracle); a
      // move onto a barred site is a 403, because the caller already knows this
      // contact exists and the refusal is about the target.
      if (body.siteId !== undefined && !canReachContactSite(auth, body.siteId)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }

      let contact: ContactRecord | null;
      try {
        // In a savepoint: the update demotes another primary contact and may
        // re-stamp reports before the write a constraint can refuse, and a
        // refusal answered as a 4xx must leave none of it behind.
        const { customFields, ...contactBody } = body;
        contact = await withDbTransaction(() => updateContact(db, resolved.contactId, resolved.orgId, contactBody, {
          ...actorFrom(c),
          // The editor's own authority: an address change on a contact who
          // receives a scheduled report needs the report recipient rule.
          reportRecipientAuthority: { auth, permissions: c.get('permissions') as UserPermissions | undefined },
        }).then(async (result) => {
          // #3843: custom-field values write in the SAME savepoint, so a
          // refused value leaves the contact untouched rather than half-applied.
          if (result && customFields?.length) {
            await writeContactCustomFields(db, resolved.orgId, resolved.contactId, customFields);
          }
          return result;
        }));
      } catch (err) {
        const refusal = validationResponse(c, err);
        if (refusal) return refusal;
        throw err;
      }
      // Lost a race with a concurrent delete between the two statements.
      if (!contact) return c.json({ error: 'Contact not found' }, 404);

      writeContactAudit(c, {
        orgId: resolved.orgId,
        action: 'contact.update',
        contactId: contact.id,
        contactName: contact.name,
        details: { changedFields: Object.keys(body) },
      });
      return c.json({ data: contact });
    },
  );

  // W03 (#4176, W00 C5): a staff member confirms a contact as a ticket
  // requester, once. Same gates as editing a contact, plus an interactive
  // session: a confirmation is a person vouching, so an API key cannot. It
  // never changes an existing ticket; the contact's next new ticket is
  // matched_contact.
  orgRoutes.post(
    '/contacts/:contactId/confirm-requester',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    requireInteractiveSession(),
    async (c) => {
      const resolved = await resolveWritableContactOrg(c);
      if (resolved instanceof Response) return resolved;
      const result = await confirmContactsAsRequester(
        db, { orgId: resolved.orgId, contactIds: [resolved.contactId] }, { userId: (c.get('auth') as AuthContext).user.id },
      );
      auditRequesterConfirmations(c, resolved.orgId, result);
      // Lost a race with a concurrent delete: nothing was confirmed.
      if (result.confirmed.length === 0 && result.alreadyConfirmed.length === 0) {
        return c.json({ error: 'Contact not found' }, 404);
      }
      return c.json({ data: pickRequesterConfirmResult(result) });
    },
  );

  orgRoutes.post(
    '/organizations/:id/contacts/confirm-requester',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    requireInteractiveSession(),
    zValidator('json', confirmRequesterBulkSchema),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const org = await resolveWritableOrg(c);
      if (org instanceof Response) return org;
      const { contactIds } = c.req.valid('json');
      const ids = [...new Set(contactIds)];

      // Each contact must sit on a site the caller can reach; one that does
      // not is reported exactly like one that does not exist.
      const scoped = await loadContactSites(db, org.id, ids);
      const reachable = new Set(scoped.filter((r) => canReachContactSite(auth, r.siteId)).map((r) => r.id));

      const result = await confirmContactsAsRequester(
        db, { orgId: org.id, contactIds: ids.filter((id) => reachable.has(id)) }, { userId: auth.user.id },
      );
      auditRequesterConfirmations(c, org.id, result);
      const data = pickRequesterConfirmResult(result);
      // None of the named contacts could be confirmed: not a success.
      if (data.confirmed.length === 0 && data.alreadyConfirmed.length === 0) {
        return c.json({ error: 'Contacts not found' }, 404);
      }
      return c.json({ data: { ...data, notFound: [...data.notFound, ...ids.filter((id) => !reachable.has(id))] } });
    },
  );

  orgRoutes.delete(
    '/contacts/:contactId',
    requireScope('organization', 'partner', 'system'),
    requireOrgWrite,
    requireMfa(),
    async (c) => {
      const resolved = await resolveContactOrg(c);
      if (resolved instanceof Response) return resolved;

      const contact = await deleteContact(db, resolved.contactId, resolved.orgId, actorFrom(c));
      if (!contact) return c.json({ error: 'Contact not found' }, 404);

      writeContactAudit(c, {
        orgId: resolved.orgId,
        action: 'contact.delete',
        contactId: contact.id,
        contactName: contact.name,
        details: { isPrimary: contact.isPrimary },
      });
      return c.json({ success: true });
    },
  );
}
