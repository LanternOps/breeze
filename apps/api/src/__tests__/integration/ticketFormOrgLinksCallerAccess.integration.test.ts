/**
 * Partner-wide ticket form allowlists and the caller's org access.
 *
 * A form's link rows name organizations; a form with no links is visible to
 * every organization of the partner. A caller with partner access that leaves
 * an organization out (an OAuth client that organization has blocked, a member
 * with selected organizations) must neither read nor change that
 * organization's link:
 *   - the management list shows only the links to organizations it can access
 *     (and an empty list when the form is limited to others only),
 *   - a save may not add such an organization,
 *   - a save keeps such an organization's existing link,
 *   - clearing the allowlist is refused while such a link exists, because it
 *     would make the form visible to that organization.
 * A caller with all-organization access keeps managing links to the partner's
 * inactive organizations exactly as before.
 */
import './setup';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, SYSTEM_DB_ACCESS_CONTEXT, type DbAccessContext } from '../../db';
import { ticketForms, ticketFormOrgLinks } from '../../db/schema';
import {
  getTicketFormOrgLinkMap,
  syncTicketFormOrgLinks,
  TicketFormError,
} from '../../services/ticketFormService';
import type { OrgLinkCaller } from '../../services/orgLinkAccess';
import { createOrganization, createPartner } from './db-utils';

const created: string[] = [];

afterEach(async () => {
  if (created.length === 0) return;
  await withDbAccessContext(SYSTEM_DB_ACCESS_CONTEXT, async () => {
    for (const id of created) await db.delete(ticketForms).where(eq(ticketForms.id, id));
  });
  created.length = 0;
});

function partnerContext(partnerId: string, orgIds: string[]): DbAccessContext {
  return { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], userId: null, currentPartnerId: partnerId };
}

async function setup() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const orgC = await createOrganization({ partnerId: partner.id });
  const orgS = await createOrganization({ partnerId: partner.id, status: 'suspended' });
  const full: OrgLinkCaller = { scope: 'partner', partnerId: partner.id, accessibleOrgIds: [orgA.id, orgB.id, orgC.id], partnerOrgAccess: 'all' };
  // An OAuth client blocked by org C: all-org grant, C left out of its list.
  const blocked: OrgLinkCaller = { scope: 'partner', partnerId: partner.id, accessibleOrgIds: [orgA.id, orgB.id], partnerOrgAccess: 'all' };
  const selected: OrgLinkCaller = { scope: 'partner', partnerId: partner.id, accessibleOrgIds: [orgA.id], partnerOrgAccess: 'selected' };
  return { partner, orgA, orgB, orgC, orgS, full, blocked, selected };
}

async function formWithLinks(partnerId: string, orgIds: string[]): Promise<string> {
  return withDbAccessContext(SYSTEM_DB_ACCESS_CONTEXT, async () => {
    const [form] = await db.insert(ticketForms).values({ partnerId, name: 'Intake', fields: [], defaultTags: [] }).returning();
    created.push(form!.id);
    if (orgIds.length > 0) await db.insert(ticketFormOrgLinks).values(orgIds.map((orgId) => ({ formId: form!.id, orgId })));
    return form!.id;
  });
}

async function linksOf(formId: string): Promise<string[]> {
  return withDbAccessContext(SYSTEM_DB_ACCESS_CONTEXT, async () =>
    (await db.select({ orgId: ticketFormOrgLinks.orgId }).from(ticketFormOrgLinks).where(eq(ticketFormOrgLinks.formId, formId)))
      .map((r) => r.orgId)
      .sort());
}

const sorted = (ids: string[]) => [...ids].sort();

describe('ticket form allowlist links and caller org access', () => {
  it('refuses to add an organization outside the caller access and leaves the links untouched', async () => {
    const t = await setup();
    const formId = await formWithLinks(t.partner.id, [t.orgA.id]);
    const err = await withDbAccessContext(partnerContext(t.partner.id, t.blocked.accessibleOrgIds!), () =>
      syncTicketFormOrgLinks(formId, [t.orgA.id, t.orgC.id], t.partner.id, t.blocked)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect((err as TicketFormError).status).toBe(403);
    expect(await linksOf(formId)).toEqual([t.orgA.id]);
  });

  it('keeps the link of an organization outside the caller access on a save', async () => {
    const t = await setup();
    const formId = await formWithLinks(t.partner.id, [t.orgA.id, t.orgC.id]);
    await withDbAccessContext(partnerContext(t.partner.id, t.blocked.accessibleOrgIds!), () =>
      syncTicketFormOrgLinks(formId, [t.orgB.id], t.partner.id, t.blocked));
    expect(await linksOf(formId)).toEqual(sorted([t.orgB.id, t.orgC.id]));
  });

  it('refuses to clear the allowlist while it names an organization outside the caller access', async () => {
    const t = await setup();
    const formId = await formWithLinks(t.partner.id, [t.orgA.id, t.orgC.id]);
    const err = await withDbAccessContext(partnerContext(t.partner.id, t.blocked.accessibleOrgIds!), () =>
      syncTicketFormOrgLinks(formId, null, t.partner.id, t.blocked)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TicketFormError);
    expect((err as TicketFormError).status).toBe(403);
    expect(await linksOf(formId)).toEqual(sorted([t.orgA.id, t.orgC.id]));
  });

  it('lets an all-organization caller keep, re-send and clear links to an inactive organization', async () => {
    const t = await setup();
    const formId = await formWithLinks(t.partner.id, [t.orgA.id, t.orgS.id]);
    await withDbAccessContext(partnerContext(t.partner.id, t.full.accessibleOrgIds!), () =>
      syncTicketFormOrgLinks(formId, [t.orgB.id, t.orgS.id], t.partner.id, t.full));
    expect(await linksOf(formId)).toEqual(sorted([t.orgB.id, t.orgS.id]));
    await withDbAccessContext(partnerContext(t.partner.id, t.full.accessibleOrgIds!), () =>
      syncTicketFormOrgLinks(formId, null, t.partner.id, t.full));
    expect(await linksOf(formId)).toEqual([]);
  });

  it('shows each caller only the links to organizations it can access', async () => {
    const t = await setup();
    const both = await formWithLinks(t.partner.id, [t.orgA.id, t.orgC.id]);
    const onlyC = await formWithLinks(t.partner.id, [t.orgC.id]);
    const withS = await formWithLinks(t.partner.id, [t.orgA.id, t.orgS.id]);
    const open = await formWithLinks(t.partner.id, []);
    const ids = [both, onlyC, withS, open];

    const blockedMap = await getTicketFormOrgLinkMap(ids, t.blocked);
    expect(blockedMap.get(both)).toEqual([t.orgA.id]);
    // Limited to organizations outside the caller's access only: an empty
    // allowlist, never "no allowlist" (which would read as every org).
    expect(blockedMap.get(onlyC)).toEqual([]);
    // All-org grant: the inactive org's link is shown as before.
    expect(sorted(blockedMap.get(withS)!)).toEqual(sorted([t.orgA.id, t.orgS.id]));
    expect(blockedMap.has(open)).toBe(false);

    const selectedMap = await getTicketFormOrgLinkMap(ids, t.selected);
    expect(selectedMap.get(withS)).toEqual([t.orgA.id]);
    expect(selectedMap.get(onlyC)).toEqual([]);

    const fullMap = await getTicketFormOrgLinkMap(ids, t.full);
    expect(sorted(fullMap.get(both)!)).toEqual(sorted([t.orgA.id, t.orgC.id]));
    expect(sorted(fullMap.get(withS)!)).toEqual(sorted([t.orgA.id, t.orgS.id]));
    expect(fullMap.has(open)).toBe(false);
  });
});
