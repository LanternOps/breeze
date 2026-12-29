/**
 * Integration test: who the second person of a four-eyes action may be, against real Postgres as the unprivileged
 * `breeze_app` role, through the REAL durable pipeline (`createActionIntent` -> decide via `approvalRoutes` ->
 * `releaseApprovedIntent`, the worker's function), with the requesting session gone.
 *
 * One partner, one organization with its own administrator who holds `approvals:decide`, a full partner admin who asks,
 * and partner colleagues with access to all or to selected organizations.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { invoices, notificationChannels, notificationRoutingRules, organizations, partnerUsers, tickets } from '../../db/schema';
import { actionIntents } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { alertRoutes } from '../../routes/alerts';
import { approvalRoutes } from '../../routes/approvals';
import { buildAuthContextForIntent } from '../../services/actionIntents/actorContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache, PERMISSIONS } from '../../services/permissions';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = withSystemDbAccessContext;
const GRANTS = [
  PERMISSIONS.APPROVALS_DECIDE, PERMISSIONS.ORGS_READ, PERMISSIONS.ORGS_WRITE, PERMISSIONS.ALERTS_READ, PERMISSIONS.ALERTS_WRITE,
  PERMISSIONS.TICKETS_READ, PERMISSIONS.TICKETS_WRITE, { resource: 'invoices', action: 'read' }, { resource: 'invoices', action: 'write' }, { resource: 'invoices', action: 'send' },
];

type Person = { id: string; email: string; roleId: string; scope: 'partner' | 'organization'; orgId: string | null };

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const other = await createOrganization({ partnerId: partner.id });
  const staff = async (access: 'all' | 'selected' = 'all', orgIds?: string[]): Promise<Person> => {
    const role = await createRole({ scope: 'partner', partnerId: partner.id, name: `aud ${randomUUID()}` });
    await grantRolePermissions(role.id, GRANTS);
    const user = await createUser({ partnerId: partner.id, orgId: null, email: `aud-${randomUUID()}@example.com` });
    await assignUserToPartner(user.id, partner.id, role.id, access);
    if (orgIds) await sys(() => db.update(partnerUsers).set({ orgIds }).where(eq(partnerUsers.userId, user.id)));
    return { id: user.id, email: user.email, roleId: role.id, scope: 'partner', orgId: null };
  };
  const role = await createRole({ scope: 'organization', orgId: org.id, name: `aud ${randomUUID()}` });
  await grantRolePermissions(role.id, GRANTS);
  const adminUser = await createUser({ partnerId: partner.id, orgId: org.id, email: `aud-${randomUUID()}@example.com` });
  await assignUserToOrganization(adminUser.id, org.id, role.id);
  const orgAdmin: Person = { id: adminUser.id, email: adminUser.email, roleId: role.id, scope: 'organization', orgId: org.id };
  const requester = await staff();
  const reach = [org.id, other.id];
  const session = {
    principal: { kind: 'user_session' }, user: { id: requester.id, email: requester.email, name: 'Fixture', isPlatformAdmin: false },
    token: { sub: requester.id, email: requester.email, roleId: requester.roleId, orgId: null, partnerId: partner.id, scope: 'partner', type: 'access', mfa: true },
    partnerId: partner.id, orgId: null, scope: 'partner', partnerOrgAccess: 'all', accessibleOrgIds: reach, ...buildOrgAccessClosures(reach), canAccessSite: () => true,
  } as unknown as AuthContext;
  return { partner, org, other, staff, orgAdmin, requester, session };
}
type Seed = Awaited<ReturnType<typeof seed>>;

async function file(s: Seed, toolName: string, input: Record<string, unknown>, orgId = s.org.id) {
  const snapshot = await createActionIntent(s.session, { toolName, input, source: 'chat', orgId } as never);
  const cards = await sys(() => db.select({ id: approvalRequests.id, userId: approvalRequests.userId }).from(approvalRequests).where(eq(approvalRequests.intentId, snapshot.id)));
  return { snapshot, cards, asked: cards.map((card) => card.userId) };
}
const intentRow = async (id: string) => (await sys(() => db.select().from(actionIntents).where(eq(actionIntents.id, id))))[0]!;

const asPerson = (person: Person, partnerId: string) => async (path: string, init: RequestInit = {}) => {
  const token = await createAccessToken({
    sub: person.id, email: person.email, roleId: person.roleId, orgId: person.orgId, partnerId, scope: person.scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return new Hono().route('/approvals', approvalRoutes).route('/alerts', alertRoutes).request(path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
};
const approve = (person: Person, partnerId: string, approvalId: string) =>
  asPerson(person, partnerId)(`/approvals/${approvalId}/approve`, { method: 'POST', body: '{}' });

/** Files, has `by` approve, and releases through the worker. */
async function run(s: Seed, by: Person, toolName: string, input: Record<string, unknown>) {
  const filed = await file(s, toolName, input);
  const card = filed.cards.find((candidate) => candidate.userId === by.id);
  if (!card) throw new Error(`no card for the approver; asked ${filed.asked.length}, status ${filed.snapshot.status} ${filed.snapshot.errorCode}`);
  const res = await approve(by, s.partner.id, card.id);
  expect(res.status, await res.clone().text()).toBe(200);
  clearPermissionCache();
  await releaseApprovedIntent(filed.snapshot.id);
  return { ...filed, row: await intentRow(filed.snapshot.id) };
}

const createTicketRow = async (s: Seed) => (await sys(() => db.insert(tickets).values({
  orgId: s.org.id, partnerId: s.partner.id, ticketNumber: `T-${randomUUID().slice(0, 8)}`, subject: 'printer', submitterEmail: 'a@example.com', submitterName: 'A', source: 'manual',
} as never).returning()))[0]!;

const sentInvoice = async (s: Seed, orgId: string) => (await sys(() => db.insert(invoices).values({
  partnerId: s.partner.id, orgId, currencyCode: 'USD', status: 'sent', invoiceNumber: `T-${randomUUID().slice(0, 8)}`, total: '100.00', balance: '100.00',
} as never).returning()))[0]!;

describe('the partner\'s side of one organization\'s business', () => {
  runDb('asks partner staff who reach the organization, never the organization, and still runs when approved late', async () => {
    const s = await seed();
    const [near, far] = [await s.staff('selected', [s.org.id]), await s.staff('selected', [s.other.id])];
    const invoice = await sentInvoice(s, s.org.id);
    const { asked, row } = await run(s, near, 'manage_invoices', { action: 'void', invoiceId: invoice.id, reason: 'duplicate' });
    expect(asked).toEqual([near.id]);
    expect(asked).not.toContain(s.orgAdmin.id);
    expect(asked).not.toContain(far.id);
    expect(row.impactSummary).toContain('an approver at the partner, not at the organization');
    expect(row, JSON.stringify(row.result)).toMatchObject({ status: 'completed', errorCode: null });
    expect((await sys(() => db.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status).toBe('void');
  });

  runDb('with one admin at the partner, that admin confirms alone, whoever decides at the organization', async () => {
    const s = await seed();
    const invoice = await sentInvoice(s, s.org.id);
    const { asked, cards } = await file(s, 'manage_invoices', { action: 'void', invoiceId: invoice.id, reason: 'duplicate' });
    expect(asked).toEqual([s.requester.id]);
    // A plain tap is not enough for one's own request: the fresh proof is asked for, not another person.
    const body = await (await approve(s.requester, s.partner.id, cards[0]!.id)).json();
    expect(body.error, JSON.stringify(body)).toMatch(/step_up|assurance|reauth/);
    // A colleague joins: alone is no longer enough.
    await s.staff();
    clearPermissionCache();
    const later = await approve(s.requester, s.partner.id, cards[0]!.id);
    expect(later.status).toBe(403);
    expect((await later.json()).error).toBe('not_sole_approver');
  });

  runDb('a card the organization already holds is refused, and an approval it gave does not run', async () => {
    const s = await seed();
    const colleague = await s.staff();
    const invoice = await sentInvoice(s, s.org.id);
    const { cards, snapshot } = await file(s, 'manage_invoices', { action: 'void', invoiceId: invoice.id, reason: 'duplicate' });
    // As an earlier version filed it.
    await sys(() => db.update(approvalRequests).set({ userId: s.orgAdmin.id }).where(eq(approvalRequests.id, cards[0]!.id)));
    const seen = await (await asPerson(s.orgAdmin, s.partner.id)('/approvals/pending')).json();
    expect(JSON.stringify(seen)).not.toContain(cards[0]!.id);
    const refused = await approve(s.orgAdmin, s.partner.id, cards[0]!.id);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe('partner_approver_required');

    await sys(() => db.update(approvalRequests).set({ userId: colleague.id }).where(eq(approvalRequests.id, cards[0]!.id)));
    expect((await approve(colleague, s.partner.id, cards[0]!.id)).status).toBe(200);
    // The approver's place at the partner is read again at release.
    await sys(() => db.delete(partnerUsers).where(eq(partnerUsers.userId, colleague.id)));
    clearPermissionCache();
    await releaseApprovedIntent(snapshot.id);
    expect(await intentRow(snapshot.id)).toMatchObject({ status: 'failed', errorCode: 'partner_approver_required' });
    expect((await sys(() => db.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status).toBe('sent');
  });

  runDb('a ticket moves to another organization only when someone who reaches both agrees', async () => {
    const s = await seed();
    const [both, near] = [await s.staff('selected', [s.org.id, s.other.id]), await s.staff('selected', [s.org.id])];
    const ticket = await createTicketRow(s);
    const { asked, row } = await run(s, both, 'manage_tickets', { action: 'move_org', ticketId: ticket.id, targetOrgId: s.other.id });
    expect(asked).toEqual([both.id]);
    expect(asked).not.toContain(near.id);
    expect(row, JSON.stringify(row.result)).toMatchObject({ status: 'completed' });
    expect((await sys(() => db.select().from(tickets).where(eq(tickets.id, ticket.id))))[0]!.orgId).toBe(s.other.id);
  });

  runDb('suspending an organization is released for the partner', async () => {
    const s = await seed();
    const colleague = await s.staff();
    const { asked, row } = await run(s, colleague, 'manage_organizations', { action: 'update_org', orgId: s.org.id, status: 'suspended' });
    expect(asked).toEqual([colleague.id]);
    expect(row, JSON.stringify(row.result)).toMatchObject({ status: 'completed' });
    expect((await sys(() => db.select().from(organizations).where(eq(organizations.id, s.org.id))))[0]!.status).toBe('suspended');
  });
});

describe('an action that reaches the whole partner', () => {
  runDb('a new organization needs a colleague with every organization, and is created when approved late', async () => {
    const s = await seed();
    const [full, near] = [await s.staff(), await s.staff('selected', [s.org.id])];
    const name = `New ${randomUUID()}`;
    const { asked, row } = await run(s, full, 'manage_organizations', { action: 'create_org', name });
    expect(asked).toEqual([full.id]);
    expect(asked).not.toContain(near.id);
    expect(row, JSON.stringify(row.result)).toMatchObject({ status: 'completed' });
    expect(await sys(() => db.select().from(organizations).where(and(eq(organizations.partnerId, s.partner.id), eq(organizations.name, name))))).toHaveLength(1);
  });

  runDb('a colleague whose access was narrowed since is no longer shown the request, as they can no longer decide it', async () => {
    const s = await seed();
    const colleague = await s.staff();
    const { cards } = await file(s, 'manage_organizations', { action: 'create_org', name: `New ${randomUUID()}` });
    const pending = async () => JSON.stringify(await (await asPerson(colleague, s.partner.id)('/approvals/pending')).json());
    expect(await pending()).toContain(cards[0]!.id);
    await sys(() => db.update(partnerUsers).set({ orgAccess: 'selected', orgIds: [s.org.id] }).where(eq(partnerUsers.userId, colleague.id)));
    clearPermissionCache();
    const refused = await approve(colleague, s.partner.id, cards[0]!.id);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe('approver_scope_required');
    expect(await pending()).not.toContain(cards[0]!.id);
  });

  runDb('a notification channel follows its owner: the partner\'s needs full access, the organization\'s own does not', async () => {
    const s = await seed();
    const full = await s.staff();
    const channel = async (owner: { orgId: string } | { partnerId: string }) =>
      (await sys(() => db.insert(notificationChannels).values({ ...owner, name: `c ${randomUUID()}`, type: 'email' }).returning()))[0]!;
    const shared = await channel({ partnerId: s.partner.id });
    const { asked, row } = await run(s, full, 'manage_notification_channels', { action: 'delete', channelId: shared.id });
    expect(asked).toEqual([full.id]);
    expect(row, JSON.stringify(row.result)).toMatchObject({ status: 'completed' });
    expect(await sys(() => db.select().from(notificationChannels).where(eq(notificationChannels.id, shared.id)))).toEqual([]);

    const own = await channel({ orgId: s.org.id });
    const ownRun = await run(s, s.orgAdmin, 'manage_notification_channels', { action: 'delete', channelId: own.id });
    expect(ownRun.asked).toEqual(expect.arrayContaining([s.orgAdmin.id, full.id]));
    expect(ownRun.row, JSON.stringify(ownRun.row.result)).toMatchObject({ status: 'completed' });
  });

  runDb.each([
    ['by an approval released later', async (s: Seed, by: Person, channelId: string) => {
      const { row } = await run(s, by, 'manage_notification_channels', { action: 'delete', channelId });
      expect(row, JSON.stringify(row.result)).toMatchObject({ status: 'completed' });
    }],
    ['over the API', async (s: Seed, by: Person, channelId: string) => {
      const res = await asPerson(by, s.partner.id)(`/alerts/channels/${channelId}`, { method: 'DELETE' });
      expect(res.status, await res.clone().text()).toBe(200);
    }],
  ])('a shared channel deleted %s leaves every routing rule of the partner, and no rule of another partner changes', async (_label, remove) => {
    const s = await seed();
    const full = await s.staff();
    const suspended = await createOrganization({ partnerId: s.partner.id });
    await sys(() => db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, suspended.id)));
    const elsewhere = await createPartner();
    const elsewhereOrg = await createOrganization({ partnerId: elsewhere.id });
    const [shared, kept] = await sys(() => db.insert(notificationChannels).values(
      ['shared', 'kept'].map((name) => ({ partnerId: s.partner.id, name: `${name} ${randomUUID()}`, type: 'email' as const })),
    ).returning());
    const owners = {
      filed: { orgId: s.org.id }, sibling: { orgId: s.other.id }, suspended: { orgId: suspended.id }, partner: { partnerId: s.partner.id },
      elsewhere: { partnerId: elsewhere.id }, elsewhereOrg: { orgId: elsewhereOrg.id },
    };
    const ruleIds = Object.values(await sys(() => db.insert(notificationRoutingRules).values(
      Object.entries(owners).map(([name, owner], priority) => ({ ...owner, name, priority, conditions: {}, channelIds: [shared!.id, kept!.id] })),
    ).returning({ id: notificationRoutingRules.id }))).map((rule) => rule.id);

    await remove(s, full, shared!.id);

    expect(await sys(() => db.select().from(notificationChannels).where(eq(notificationChannels.id, shared!.id)))).toEqual([]);
    const after = await sys(() => db.select({ name: notificationRoutingRules.name, channelIds: notificationRoutingRules.channelIds })
      .from(notificationRoutingRules).where(inArray(notificationRoutingRules.id, ruleIds)));
    const both = [shared!.id, kept!.id];
    expect(Object.fromEntries(after.map((rule) => [rule.name, rule.channelIds]))).toEqual({
      filed: [kept!.id], sibling: [kept!.id], suspended: [kept!.id], partner: [kept!.id], elsewhere: both, elsewhereOrg: both,
    });
  });

  runDb('a bulk push approved late reaches the organizations of its invoices, within the requester\'s own access', async () => {
    const s = await seed();
    const invoiceIds = [(await sentInvoice(s, s.org.id)).id, (await sentInvoice(s, s.other.id)).id];
    const rebuilt = (userId: string, action = 'push_bulk') => sys(() => buildAuthContextForIntent({
      id: randomUUID(), orgId: s.org.id, partnerId: s.partner.id, requestedByUserId: userId, requestingApiKeyId: null, requestingAgentRunId: null, source: 'chat',
      originPrincipalKind: 'user_session', actionName: 'manage_accounting_sync', arguments: { action, provider: 'xero', invoiceIds },
    } as never));
    const full = await rebuilt(s.requester.id);
    expect(full).toMatchObject({ scope: 'partner', partnerOrgAccess: 'all' });
    expect([...full!.accessibleOrgIds!].sort()).toEqual([s.org.id, s.other.id].sort());
    expect((await rebuilt(s.requester.id, 'push'))!.accessibleOrgIds).toEqual([s.org.id]);
    const near = await s.staff('selected', [s.org.id]);
    expect((await rebuilt(near.id))!.accessibleOrgIds).toEqual([s.org.id]);
    // An organization a live session would not reach is not added.
    await sys(() => db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, s.other.id)));
    expect((await rebuilt(s.requester.id))!.accessibleOrgIds).toEqual([s.org.id]);
  });
});
