/**
 * Fixtures for suites that read a reviewed device group's states through the
 * API: reviewers with minted tokens, groups, memberships and decisions written
 * as the test superuser, and an organization and a partner-wide group with a
 * device in each state.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { organizationUsers, partnerUsers } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { insertDevices, type TwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

export const HOST_RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'kiosk-' }] };
export const OS_RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };

export type Perm = { resource: string; action: string };
export const READ: Perm = { resource: 'devices', action: 'read' };
export const WRITE: Perm = { resource: 'devices', action: 'write' };
export const EXECUTE: Perm = { resource: 'devices', action: 'execute' };
const REVIEWER = [READ, WRITE, EXECUTE];

export interface Actor { userId: string; token: string }

export async function partnerActor(partnerId: string, opts: { orgIds?: string[]; perms?: Perm[]; mfa?: boolean } = {}): Promise<Actor> {
  const user = await createUser({ partnerId, email: `adm-partner-${randomUUID()}@example.com`, name: 'Partner reviewer' });
  const role = await createRole({ scope: 'partner', partnerId, name: `adm ${randomUUID().slice(0, 8)}` });
  await grantRolePermissions(role.id, opts.perms ?? REVIEWER);
  await assignUserToPartner(user.id, partnerId, role.id, opts.orgIds ? 'selected' : 'all');
  if (opts.orgIds) await getTestDb().update(partnerUsers).set({ orgIds: opts.orgIds }).where(eq(partnerUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId, scope: 'partner', mfa: opts.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { userId: user.id, token };
}

export async function orgActor(partnerId: string, orgId: string, opts: { siteIds?: string[]; perms?: Perm[]; mfa?: boolean } = {}): Promise<Actor> {
  const user = await createUser({ partnerId, orgId, email: `adm-org-${randomUUID()}@example.com`, name: 'Org reviewer' });
  const role = await createRole({ scope: 'organization', orgId, partnerId, name: `adm ${randomUUID().slice(0, 8)}` });
  await grantRolePermissions(role.id, opts.perms ?? REVIEWER);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (opts.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: opts.siteIds }).where(eq(organizationUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: opts.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { userId: user.id, token };
}

export async function group(owner: { orgId: string } | { partnerId: string }, rule: unknown = HOST_RULE, opts: { fields?: string[]; siteId?: string } = {}) {
  const fields = opts.fields ?? ['hostname'];
  const [row] = await getTestDb().execute<{ id: string; filter_revision: number }>(sql`
    INSERT INTO device_groups (org_id, partner_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${'orgId' in owner ? owner.orgId : null}::uuid, ${'partnerId' in owner ? owner.partnerId : null}::uuid, ${opts.siteId ?? null}::uuid,
            ${`review-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(rule)}::jsonb, ${`{${fields.join(',')}}`}::text[])
    RETURNING id, filter_revision
  `);
  return { id: row!.id, revision: row!.filter_revision };
}

export async function member(groupId: string, deviceId: string, orgId: string, how: 'rule' | 'pinned' | 'manual' = 'rule') {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${how === 'rule' ? 'dynamic_rule' : 'manual'}, ${how === 'pinned'})
  `);
}

export async function decided(groupId: string, deviceId: string, orgId: string, state: 'admitted' | 'dismissed', opts: { by?: string; kept?: boolean } = {}) {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, decided_by, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, ${opts.by ?? null}::uuid, 1, ${opts.kept ? sql`now()` : sql`NULL`})
  `);
}

/** An organization group with a device in every state, and one the group never held. */
export async function seedOrgReview(f: TwoPartners, by?: string) {
  const { orgA, siteA1, siteA2 } = f.p1;
  const g = await group({ orgId: orgA });
  const [rule, pinMatch, pinNoMatch, handNoMatch, admitted, admittedGone, admittedKept, admittedPinNoMatch, dismissed, dismissedGone, outside, removed] = await insertDevices([
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-rule' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-pinned' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-pinned' },
    { orgId: orgA, siteId: siteA2, hostname: 'office-hand' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-admitted' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-gone' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-kept' },
    { orgId: orgA, siteId: siteA1, hostname: 'office-admitted-pinned' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-dismissed' },
    { orgId: orgA, siteId: siteA2, hostname: 'office-dismissed-gone' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-not-a-member' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-removed', status: 'decommissioned' },
  ]) as [string, string, string, string, string, string, string, string, string, string, string, string];
  await member(g.id, rule, orgA);
  await member(g.id, pinMatch, orgA, 'pinned');
  await member(g.id, pinNoMatch, orgA, 'pinned');
  await member(g.id, handNoMatch, orgA, 'manual');
  await member(g.id, admitted, orgA);
  await member(g.id, admittedPinNoMatch, orgA, 'pinned');
  await member(g.id, dismissed, orgA);
  await decided(g.id, admitted, orgA, 'admitted', { by });
  await decided(g.id, admittedGone, orgA, 'admitted');
  await decided(g.id, admittedKept, orgA, 'admitted', { kept: true });
  await decided(g.id, admittedPinNoMatch, orgA, 'admitted');
  await decided(g.id, dismissed, orgA, 'dismissed');
  await decided(g.id, dismissedGone, orgA, 'dismissed');
  return { g, rule, pinMatch, pinNoMatch, handNoMatch, admitted, admittedGone, admittedKept, admittedPinNoMatch, dismissed, dismissedGone, outside, removed };
}

/** A partner-wide group: proposals in two organizations, one admitted, one to remove. */
export async function seedPartnerReview(f: TwoPartners) {
  const { id: partnerId, orgA, orgB, siteA1, siteB1 } = f.p1;
  const g = await group({ partnerId });
  const [a1, a2, b1, bPinned, bGone] = await insertDevices([
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-a1' },
    { orgId: orgA, siteId: siteA1, hostname: 'kiosk-a2' },
    { orgId: orgB, siteId: siteB1, hostname: 'kiosk-b1' },
    { orgId: orgB, siteId: siteB1, hostname: 'office-b2' },
    { orgId: orgB, siteId: siteB1, hostname: 'office-b3' },
  ]) as [string, string, string, string, string];
  await member(g.id, a1, orgA);
  await member(g.id, a2, orgA);
  await member(g.id, b1, orgB);
  await member(g.id, bPinned, orgB, 'pinned');
  await decided(g.id, a1, orgA, 'admitted');
  await decided(g.id, bGone, orgB, 'admitted');
  return { g, a1, a2, b1, bPinned, bGone };
}
