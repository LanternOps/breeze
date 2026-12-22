import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  buildResponseValidator,
  renderFormResponses,
  renderTitleTemplate,
  type TicketFormField,
  type TicketPriority
} from '@breeze/shared';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { organizations, ticketFormOrgLinks, ticketForms } from '../db/schema';
import { orgIdsOutsideCallerAccess, type OrgLinkCaller } from './orgLinkAccess';

export type TicketFormRow = typeof ticketForms.$inferSelect;

/**
 * Own error class (NOT TicketServiceError) to keep ticketFormService free of
 * an import cycle with ticketService — createTicket maps this to
 * TicketServiceError at the call site.
 */
export class TicketFormError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 403 | 404
  ) {
    super(message);
    this.name = 'TicketFormError';
  }
}

interface OrgRef {
  id: string;
  partnerId: string;
}

/**
 * Forms visible to an org: org-owned rows plus the org's partner's
 * partner-wide rows THAT pass the org allowlist (spec §5): no
 * ticket_form_org_links rows for a form = visible to every org under the
 * partner; rows present = only the linked orgs see it. Partner-owned rows
 * are INVISIBLE to org-scoped RLS contexts (heartbeat/#1105 pattern), so
 * this reads under a system context and filters explicitly. Callers MUST
 * have already authorized the org (route: auth.canAccessOrg).
 */
export async function listTicketFormsForOrg(org: OrgRef, opts?: { portalOnly?: boolean }): Promise<TicketFormRow[]> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select()
        .from(ticketForms)
        .where(
          and(
            eq(ticketForms.isActive, true),
            opts?.portalOnly ? eq(ticketForms.showInPortal, true) : undefined,
            sql`(
              ${ticketForms.orgId} = ${org.id}
              OR (
                ${ticketForms.orgId} IS NULL AND ${ticketForms.partnerId} = ${org.partnerId}
                AND (
                  NOT EXISTS (SELECT 1 FROM ${ticketFormOrgLinks} WHERE ${ticketFormOrgLinks.formId} = ${ticketForms.id})
                  OR EXISTS (
                    SELECT 1 FROM ${ticketFormOrgLinks}
                    WHERE ${ticketFormOrgLinks.formId} = ${ticketForms.id} AND ${ticketFormOrgLinks.orgId} = ${org.id}
                  )
                )
              )
            )`
          )
        )
        .orderBy(asc(ticketForms.sortOrder), asc(ticketForms.name))
    )
  );
}

/**
 * Allowlist check for a single partner-wide form: no link rows = every org
 * under the partner may use it; rows present = only the linked orgs may.
 * Reads under a system context. Callers must only invoke this once the form
 * is already confirmed partner-wide AND owned by this org's own partner.
 *
 * Two EXISTS probes (any-links / link-for-this-org) in one query — mirrors
 * the NOT EXISTS/EXISTS shape in listTicketFormsForOrg's WHERE — rather than
 * fetching up to 500 link rows and doing the membership check in JS. The
 * correlation goes through eq(), not bare ${column} chunks: a single-table
 * select strips qualifiers from direct chunks, which bound `form_id = id` to the
 * link table and read every form as having no allowlist (#9692).
 */
async function isOrgAllowedForPartnerWideForm(formId: string, orgId: string): Promise<boolean> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          anyLinks: sql<boolean>`EXISTS (SELECT 1 FROM ${ticketFormOrgLinks} WHERE ${eq(ticketFormOrgLinks.formId, ticketForms.id)})`,
          linkForOrg: sql<boolean>`EXISTS (SELECT 1 FROM ${ticketFormOrgLinks} WHERE ${and(eq(ticketFormOrgLinks.formId, ticketForms.id), eq(ticketFormOrgLinks.orgId, orgId))})`
        })
        .from(ticketForms)
        .where(eq(ticketForms.id, formId))
        .limit(1)
    )
  );
  const row = rows[0];
  if (!row || !row.anyLinks) return true; // no rows (or form vanished) = allowlist not in effect
  return row.linkForOrg;
}

/**
 * Load a form and verify it is usable for the given org (tenant + allowlist +
 * active [+ portal, when requested]). The caller MUST have already
 * authorized the org (createTicket resolves it from the ticket's target org
 * before calling here) — this reads under a system context so it does not
 * re-check tenancy at the RLS layer.
 */
export async function getTicketFormForOrg(
  formId: string,
  org: OrgRef,
  opts?: { requirePortalVisible?: boolean }
): Promise<TicketFormRow> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() => db.select().from(ticketForms).where(eq(ticketForms.id, formId)).limit(1))
  );
  const form = rows[0];
  if (!form) throw new TicketFormError('Ticket form not found', 404);
  const ownedByOrg = form.orgId === org.id;
  const partnerWide = form.orgId === null && form.partnerId === org.partnerId;
  if (!ownedByOrg && !partnerWide) {
    throw new TicketFormError('Ticket form is not available for this organization', 400);
  }
  // Same message as the tenant-miss above, deliberately indistinguishable: an
  // allowlist miss must not let a caller (e.g. a portal user probing formIds)
  // learn the form exists but simply excludes their org.
  if (partnerWide && !(await isOrgAllowedForPartnerWideForm(form.id, org.id))) {
    throw new TicketFormError('Ticket form is not available for this organization', 400);
  }
  if (!form.isActive) throw new TicketFormError('Ticket form is inactive', 400);
  if (opts?.requirePortalVisible && !form.showInPortal) {
    throw new TicketFormError('Ticket form is not available in the portal', 400);
  }
  return form;
}

/**
 * Replace the org allowlist for a form (system-context write; intended for
 * partner-wide forms only — callers gate visibleOrgIds to ownerScope
 * 'partner' before reaching here). `null` clears the allowlist entirely
 * (form reverts to visible-to-all-the-partner's-orgs). An array replaces the
 * link rows wholesale; an EMPTY array produces the exact same zero-row state
 * as `null` — there is no distinct "allowlist nobody" state, since "no link
 * rows" already means visible-to-all (spec ruling). Callers (routes) should
 * normalize `[] -> null` before calling, but this function tolerates either
 * because both converge on the same persisted result. Every id in a
 * non-empty array MUST belong to `partnerId`, checked with a single select
 * before any write so a cross-partner id can never sneak in as a link.
 *
 * The validation read is an OWNERSHIP check only — `partner_id = partnerId`,
 * with no org-status filter — and runs under a system context (#2357). A
 * request context can't do this read: `breeze_has_org_access` evaluates the
 * token's accessible-org set, which auth.ts builds filtered to active/trial,
 * non-soft-deleted orgs — so once an allowlisted org became
 * suspended/churned/soft-deleted, EVERY subsequent save of the form (the web
 * builder re-sends visibleOrgIds on each save, even a rename) 400ed with a
 * misleading cross-partner error. Owned-but-inactive and owned-but-soft-
 * deleted orgs are deliberately accepted: the link row is inert while the org
 * can't sign in (listTicketFormsForOrg is reached only through org-authorized
 * callers), and keeping it means a reactivated/restored org rejoins the
 * allowlist instead of having silently fallen off it. Ids that don't exist or
 * belong to another partner still 400 — and the system-context read makes
 * that error finally accurate.
 *
 * Caller org access: a link names an organization, and `caller` may change
 * only the links of organizations its own access covers (see
 * orgIdsOutsideCallerAccess: a selected-organization member or an OAuth client
 * an organization has blocked is cut off from those organizations; an
 * all-organization caller is not cut off from inactive ones). Naming such an
 * organization is refused with 403; such an organization's existing link is
 * kept on every save; and clearing the allowlist is refused while one exists,
 * because "no links" would make the form visible to that organization.
 */
export async function syncTicketFormOrgLinks(
  formId: string,
  orgIds: string[] | null,
  partnerId: string,
  caller: OrgLinkCaller
): Promise<void> {
  const dedupedIds = orgIds === null ? null : Array.from(new Set(orgIds));

  // Ownership-only validation read, on its own short-lived system transaction
  // (runOutsideDbContext exits the ambient store first — never nested inside
  // the request transaction's connection). It reads committed organizations
  // rows only, so it does not need to see the request transaction's
  // uncommitted parent form.
  if (dedupedIds !== null && dedupedIds.length > 0) {
    const orgRows = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ id: organizations.id, partnerId: organizations.partnerId })
          .from(organizations)
          .where(inArray(organizations.id, dedupedIds))
          .limit(500)
      )
    );
    const partnerIdById = new Map(orgRows.map((r) => [r.id, r.partnerId]));
    const allBelongToPartner = dedupedIds.every((id) => partnerIdById.get(id) === partnerId);
    if (!allBelongToPartner) {
      throw new TicketFormError('visibleOrgIds must reference organizations of the owning partner', 400);
    }
  }

  // Replace semantics for the links the caller may change; links of
  // organizations outside its access are kept as they are.
  const write = async () => {
    // The delta below is computed from the links read here, so two saves of
    // the same form must not read concurrently: each would delete only the
    // other's links and both could commit, leaving no links (visible to every
    // organization). Locking the parent form row first makes a second save
    // wait and then read the first one's committed links.
    await db
      .select({ id: ticketForms.id })
      .from(ticketForms)
      .where(eq(ticketForms.id, formId))
      .for('update');
    const existing = (
      await db
        .select({ orgId: ticketFormOrgLinks.orgId })
        .from(ticketFormOrgLinks)
        .where(eq(ticketFormOrgLinks.formId, formId))
    ).map((r) => r.orgId);
    const outside = await orgIdsOutsideCallerAccess(caller, [...existing, ...(dedupedIds ?? [])]);
    if (dedupedIds !== null && dedupedIds.some((id) => outside.has(id))) {
      throw new TicketFormError('visibleOrgIds may only name organizations this caller can access', 403);
    }
    const kept = existing.filter((id) => outside.has(id));
    if ((dedupedIds === null || dedupedIds.length === 0) && kept.length > 0) {
      throw new TicketFormError(
        'This form is limited to organizations outside this caller\'s access, so its allowlist cannot be cleared',
        403
      );
    }
    const target = new Set([...(dedupedIds ?? []), ...kept]);
    const toDelete = existing.filter((id) => !target.has(id));
    const existingSet = new Set(existing);
    const toInsert = [...target].filter((id) => !existingSet.has(id));
    if (toDelete.length > 0) {
      await db
        .delete(ticketFormOrgLinks)
        .where(and(eq(ticketFormOrgLinks.formId, formId), inArray(ticketFormOrgLinks.orgId, toDelete)));
    }
    if (toInsert.length > 0) {
      await db.insert(ticketFormOrgLinks).values(toInsert.map((orgId) => ({ formId, orgId })));
    }
  };

  // The link WRITE (unlike the validation read above) MUST share the caller's
  // ambient request transaction when one exists. On POST /ticket-forms the
  // parent ticket_forms row is inserted uncommitted on the request transaction
  // (C1); escaping to a FRESH system transaction on another pooled connection
  // (C2) means C2's READ COMMITTED snapshot cannot see that parent, so the
  // link policy's WITH CHECK `EXISTS (... ticket_forms ...)` finds no parent
  // row and the insert is rejected (42501) — the create 500s (whole-branch
  // review Critical). Running on the ambient transaction lets the write see
  // the same-transaction parent.
  //
  // Partner-scoped tokens with orgAccess='all' are what reaches this code path
  // in practice (POST partner-wide + PUT partner-wide, both behind
  // canManagePartnerWidePolicies — which system scope would also clear), so
  // the ambient context is a partner context whose accessiblePartnerIds
  // covers the owning partner — which clears the link WITH CHECK
  // (breeze_has_partner_access on the parent's partner_id). RLS stays fully
  // enforced on the write; it is simply satisfied by the caller's own partner
  // scope rather than a system escalation. When there is NO ambient context
  // (defensive; no current caller reaches here contextless) fall back to a
  // fresh system context.
  if (getCurrentDbAccessContext()) {
    return write();
  }
  return runOutsideDbContext(() => withSystemDbAccessContext(write));
}

/**
 * Link map for management-list responses: `Map<formId, orgId[]>` containing
 * ONLY the forms that have link rows (a form with no entry means "no
 * allowlist" / visible to all the partner's orgs). A form only gets a key
 * when at least one link row exists, so a missing key IS the all-orgs state.
 *
 * Only the links `caller` may see are listed: links of organizations outside
 * its own access (orgIdsOutsideCallerAccess) are left out. A form whose links
 * all name such organizations keeps its key with an EMPTY array — it is
 * limited, just not to any organization this caller can see — so it never
 * reads as the all-orgs state.
 */
export async function getTicketFormOrgLinkMap(formIds: string[], caller: OrgLinkCaller): Promise<Map<string, string[]>> {
  if (formIds.length === 0) return new Map();
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ formId: ticketFormOrgLinks.formId, orgId: ticketFormOrgLinks.orgId })
        .from(ticketFormOrgLinks)
        .where(inArray(ticketFormOrgLinks.formId, formIds))
        .limit(10_000)
    )
  );
  const outside = await orgIdsOutsideCallerAccess(caller, rows.map((r) => r.orgId));
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const list = map.get(row.formId) ?? [];
    if (!outside.has(row.orgId)) list.push(row.orgId);
    map.set(row.formId, list);
  }
  return map;
}

export interface AppliedIntakeForm {
  responses: Record<string, unknown>;
  subjectFromForm: string;
  descriptionBlock: string;
  categoryId: string | null;
  defaultPriority: TicketPriority | null;
  defaultTags: string[];
  intakeSnapshot: {
    intakeForm: { formId: string; formName: string; formVersion: number; responses: Record<string, unknown> };
  };
}

/** Pure: validate raw responses against the form and compose ticket pieces. */
export function applyIntakeForm(form: TicketFormRow, rawResponses: Record<string, unknown>): AppliedIntakeForm {
  const fields = (form.fields ?? []) as TicketFormField[];
  const parsed = buildResponseValidator(fields).safeParse(rawResponses ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new TicketFormError(`Form responses failed validation: ${detail}`, 400);
  }
  const responses = parsed.data as Record<string, unknown>;
  return {
    responses,
    subjectFromForm: renderTitleTemplate(form.titleTemplate, form.name, responses),
    descriptionBlock: renderFormResponses(
      { name: form.name, descriptionIntro: form.descriptionIntro, fields },
      responses
    ),
    categoryId: form.categoryId ?? null,
    defaultPriority: (form.defaultPriority as TicketPriority | null) ?? null,
    defaultTags: form.defaultTags ?? [],
    intakeSnapshot: {
      intakeForm: { formId: form.id, formName: form.name, formVersion: form.version, responses }
    }
  };
}
