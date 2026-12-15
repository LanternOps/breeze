import './setup';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AssistRecipientsResponse, AssistRequestStartResult } from '@breeze/shared';
import { count, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import {
  assistRequests, configurationPolicies, configPolicyAssignments, configPolicyFeatureLinks,
  devices, helperPrincipalTokens, organizationUsers, partnerUsers, ticketComments, ticketPrioritySettings, tickets,
} from '../../db/schema';
import { buildDbAccessContext } from '../../middleware/auth';
import { assistStartRoutes } from '../../routes/devices/assistStart';
import { ticketsRoutes } from '../../routes/tickets';
import { createAssistRequest } from '../../services/assistRequests/create';
import { listAssistRequests } from '../../services/assistRequests/list';
import { assistRecipientRef } from '../../services/assistRequests/recipients';
import { readAssistRequest, replyToAssistRequest } from '../../services/assistRequests/reply';
import { getAssistRequestsUnread } from '../../services/assistRequests/unread';
import { getAssistRequestThread } from '../../services/assistRequests/thread';
import { mintPrincipalToken } from '../../services/helperPrincipalTokens';
import { createAccessToken } from '../../services/jwt';
import { PERMISSIONS } from '../../services/permissions';
import { addTicketComment } from '../../services/ticketService';
import {
  assignUserToPartner, createDevice, createIntegrationTestClient, createOrganization, createRole,
  createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/api/v1/devices', assistStartRoutes).route('/api/v1/tickets', ticketsRoutes);
const message = 'Can you try printing again?';

async function fixture() {
  const client = await createIntegrationTestClient(app, {
    scope: 'partner', userOptions: { mfaEnabled: true }, sessionWithSecondFactor: true,
    rolePermissions: [PERMISSIONS.ENDPOINT_MESSAGES_SEND, PERMISSIONS.TICKETS_WRITE, PERMISSIONS.TICKETS_READ],
  });
  const { partner, organization, site, user, role } = client.env;
  const orgId = organization.id;
  const sibling = await createOrganization({ partnerId: partner.id });
  const other = await createUser({ partnerId: partner.id });
  await assignUserToPartner(other.id, partner.id, role.id, 'selected');

  const admin = getTestDb();
  async function restrict(userId: string, allowedOrgId: string) {
    await admin.update(partnerUsers).set({ orgAccess: 'selected', orgIds: [allowedOrgId] })
      .where(eq(partnerUsers.userId, userId));
    return buildDbAccessContext({
      scope: 'partner', partnerId: partner.id, orgId: null, accessibleOrgIds: [allowedOrgId], userId,
    });
  }
  const technician = await restrict(user.id, orgId);
  const otherTechnician = await restrict(other.id, sibling.id);

  // Give ordinary tickets a response deadline so a missing SLA cannot mask a regression.
  await admin.insert(ticketPrioritySettings).values({
    partnerId: partner.id, priority: 'normal', responseSlaMinutes: 60, resolutionSlaMinutes: 480,
  });

  // New partners default to native Service Management.
  const [policy] = await admin.insert(configurationPolicies).values({ orgId, name: 'Assist policy' })
    .returning({ id: configurationPolicies.id });
  await admin.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'helper',
    inlineSettings: { enabled: true, showRequestSupport: true, endpointMessaging: { enabled: true } },
  });
  await admin.insert(configPolicyAssignments).values({
    configPolicyId: policy!.id, level: 'organization', targetId: orgId,
  });

  const { id: deviceId } = await createDevice({ orgId, siteId: site.id });
  const [binding] = await admin.update(devices).set({
    assistIdentityEnforcedAt: new Date(), assistPrincipalProtocolVersion: 1, agentVersion: '0.132.0', status: 'online',
  }).where(eq(devices.id, deviceId)).returning({
    agentId: devices.agentId, ownershipEpoch: devices.ownershipEpoch,
  });
  const device = { ...binding!, id: deviceId, orgId };
  const principal = { principalKind: 'windows_sid' as const, principalKey: 'win:S-1-5-21-101', displayUsername: 'Dana' };
  const inHelper = <T>(fn: () => Promise<T>) => withDbAccessContext({
    scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [],
    currentPartnerId: partner.id, userId: null,
  }, fn);
  await inHelper(() => mintPrincipalToken({ ...binding!, deviceId, orgId, ...principal, winSessionId: null }));

  async function createForm(owner = principal) {
    const created = await createAssistRequest(device, owner, {
      entryPoint: 'form', text: 'Printer offline', blocking: false, wantsPerson: false, clientNonce: randomUUID(),
    }, inHelper);
    expect(created?.created).toBe(true);
    const [row] = await inHelper(() => db.select({ ticketId: assistRequests.ticketId }).from(assistRequests)
      .where(eq(assistRequests.id, created!.request.id)));
    return { ticketId: row!.ticketId, number: created!.request.number, subject: created!.request.subject };
  }

  const path = `/api/v1/devices/${deviceId}`;
  const response = await client.get(path + '/assist-recipients');
  expect(response.status).toBe(200);
  const body = await response.json() as AssistRecipientsResponse;
  expect(JSON.stringify(body)).not.toMatch(/principalKey|win:|S-1-/i);
  expect(body).toMatchObject({
    available: true, recipients: [{ displayName: 'Dana', signedInNow: true, ref: expect.any(String) }],
  });
  const clientNonce = randomUUID();
  const start = (recipientRef = body.recipients[0]!.ref) => client.post(path + '/assist-requests', {
    recipientRef, clientNonce, subject: 'Printer', message,
  });
  const ticketCount = () => withDbAccessContext(technician, async () => {
    const [row] = await db.select({ n: count() }).from(tickets).where(eq(tickets.orgId, orgId));
    return row!.n;
  });
  return {
    technician, otherTechnician, user, orgId, deviceId, clientNonce, start, ticketCount,
    device, principal, inHelper, client, path, createForm,
  };
}

describe('technician-started Assist requests', () => {
  beforeEach(() => {
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('hides open subjects when the ticket device is outside the technician’s sites', async () => {
    const f = await fixture();
    const { partner, site } = f.client.env;
    const { orgId } = f;
    const open = await f.createForm();
    const hiddenSite = await createSite({ orgId, name: 'Other site' });
    const hiddenDevice = await createDevice({ orgId, siteId: hiddenSite.id });
    // The request still belongs to the original install after the ticket is reassigned.
    await getTestDb().update(tickets).set({ deviceId: hiddenDevice.id }).where(eq(tickets.id, open.ticketId));

    const path = f.path + '/assist-recipients';
    const unrestricted = await f.client.get(path);
    expect(unrestricted.status).toBe(200);
    expect(await unrestricted.json()).toMatchObject({
      available: true, recipients: [{ displayName: 'Dana', openRequests: [open] }],
    });

    const user = await createUser({ partnerId: partner.id, orgId, mfaEnabled: true });
    const role = await createRole({ scope: 'organization', orgId });
    await grantRolePermissions(role.id, [
      PERMISSIONS.ENDPOINT_MESSAGES_SEND, PERMISSIONS.TICKETS_WRITE, PERMISSIONS.TICKETS_READ,
    ]);
    await getTestDb().insert(organizationUsers).values({ userId: user.id, orgId, roleId: role.id, siteIds: [site.id] });
    const token = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId, partnerId: partner.id, scope: 'organization',
      mfa: true, mfa_src: 'factor', aep: user.authEpoch, mep: user.mfaEpoch, sid: randomUUID(),
    });
    const restricted = await app.request(path, { headers: { Authorization: 'Bearer ' + token } });
    expect(restricted.status).toBe(200);
    expect(await restricted.json()).toMatchObject({
      available: true, recipients: [{ displayName: 'Dana', openRequests: [] }],
    });
  });

  it('creates one org-scoped thread on retry and keeps staff replies outside the first-response SLA', async () => {
    const f = await fixture();
    const response = await f.start();
    expect(response.status).toBe(201);
    const result = await response.json() as AssistRequestStartResult;
    expect(result.created).toBe(true);
    const { ticketId, requestId, commentId } = result;
    const retry = await f.start();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ...result, created: false });
    expect(await f.ticketCount()).toBe(1);

    await withDbAccessContext(f.technician, async () => {
      expect(await db.execute(sql`SELECT current_user AS role`)).toEqual([{ role: 'breeze_app' }]);
      expect(await db.select().from(tickets).where(eq(tickets.id, ticketId))).toMatchObject([{
        orgId: f.orgId, source: 'assist', deviceId: f.deviceId, assignedTo: f.user.id,
        responseDueAt: null, firstResponseAt: null,
      }]);
      expect(await db.select().from(assistRequests).where(eq(assistRequests.id, requestId))).toMatchObject([{
        orgId: f.orgId, ticketId, entryPoint: 'technician', clientNonce: f.clientNonce,
      }]);
      // Comments inherit their organization through the ticket.
      expect(await db.select().from(ticketComments).where(eq(ticketComments.id, commentId))).toMatchObject([{
        ticketId, userId: f.user.id, channel: 'console', authorRole: 'technician',
        clientNonce: f.clientNonce, isPublic: true,
      }]);
    });

    await withDbAccessContext(f.otherTechnician, async () => {
      expect(await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticketId))).toEqual([]);
      expect(await db.select({ id: assistRequests.id }).from(assistRequests).where(eq(assistRequests.id, requestId))).toEqual([]);
      expect(await db.select({ id: ticketComments.id }).from(ticketComments).where(eq(ticketComments.id, commentId))).toEqual([]);
    });

    await withDbAccessContext(f.technician, () => addTicketComment(ticketId,
      { content: 'The printer is online.', isPublic: true },
      { kind: 'user', userId: f.user.id, name: f.user.name, email: f.user.email }));
    await withDbAccessContext(f.technician, async () => {
      expect(await db.select({ id: ticketComments.id }).from(ticketComments)
        .where(eq(ticketComments.ticketId, ticketId))).toHaveLength(2);
      expect(await db.select({ firstResponseAt: tickets.firstResponseAt }).from(tickets)
        .where(eq(tickets.id, ticketId))).toEqual([{ firstResponseAt: null }]);
    });
  });

  it('shows an unread staff opening once to the recipient and attributes their reply to them', async () => {
    const f = await fixture();
    const response = await f.start();
    expect(response.status).toBe(201);
    const { requestId, commentId } = await response.json() as AssistRequestStartResult;
    const [row] = await f.inHelper(() => db.select().from(assistRequests).where(eq(assistRequests.id, requestId)));
    expect(row!.staffActivitySeq).toBeGreaterThan(row!.readSeq);
    expect(await f.inHelper(() => listAssistRequests(f.device, f.principal))).toMatchObject([{
      id: requestId, unread: true, startedBy: { name: f.user.name },
    }]);
    const thread = () => getAssistRequestThread(f.device, f.principal, requestId, undefined, f.inHelper);
    expect((await thread())?.messages).toMatchObject([{ id: commentId, from: 'staff', body: message }]);

    const reply = await replyToAssistRequest(f.device, f.principal, requestId, {
      body: 'Printing works now.', attachmentIds: [], clientNonce: randomUUID(),
    }, f.inHelper);
    expect(reply?.status).toBe(201);
    expect((await thread())?.messages.at(-1)).toMatchObject({ from: 'you', body: 'Printing works now.' });
  });

  it('/unread marks a technician-started request as started until the person reads it; a form request never', async () => {
    const f = await fixture();
    const staff = { kind: 'user' as const, userId: f.user.id, name: f.user.name, email: f.user.email };
    const unread = () => f.inHelper(() => getAssistRequestsUnread(f.device, f.principal));
    const entry = async (id: string) => (await unread()).unread.find((item) => item.id === id);

    const response = await f.start();
    expect(response.status).toBe(201);
    const { requestId, ticketId } = await response.json() as AssistRequestStartResult;
    const form = await f.createForm();
    const [formRow] = await f.inHelper(() => db.select({ id: assistRequests.id }).from(assistRequests)
      .where(eq(assistRequests.ticketId, form.ticketId)));
    // A staff reply makes the form request unread too.
    await withDbAccessContext(f.technician, () => addTicketComment(form.ticketId,
      { content: 'Checking the printer.', isPublic: true }, staff));

    const started = await entry(requestId);
    expect(started).toStrictEqual({ id: requestId, activitySeq: expect.any(String), started: true });
    expect(await entry(formRow!.id)).toStrictEqual({ id: formRow!.id, activitySeq: expect.any(String) });

    // The person reads it; a later technician message makes it unread again, but no longer started.
    expect(await readAssistRequest(f.device, f.principal, requestId, started!.activitySeq, f.inHelper)).toBeTruthy();
    expect(await entry(requestId)).toBeUndefined();
    await withDbAccessContext(f.technician, () => addTicketComment(ticketId,
      { content: 'Did that help?', isPublic: true }, staff));
    expect(await entry(requestId)).toStrictEqual({ id: requestId, activitySeq: expect.any(String) });
    expect(await entry(formRow!.id)).toStrictEqual({ id: formRow!.id, activitySeq: expect.any(String) });
  });

  it('lists only live and recently ended accounts and rejects the newest moved credential', async () => {
    const f = await fixture();
    const recent = { ...f.principal, principalKey: 'win:S-1-5-21-102', displayUsername: 'Alex' };
    const moved = { ...f.principal, principalKey: 'win:S-1-5-21-103', displayUsername: 'Chris' };
    const stale = { ...f.principal, principalKey: 'win:S-1-5-21-104', displayUsername: 'Lee' };
    function ended(owner: typeof f.principal, days: number, revokeReason = 'session_ended') {
      const end = Date.now() - days * 86_400_000;
      return {
        ...owner, orgId: f.orgId, deviceId: f.deviceId, agentId: f.device.agentId, ownershipEpoch: f.device.ownershipEpoch,
        tokenHash: randomBytes(32).toString('hex'), issuedAt: new Date(end - 60_000), expiresAt: new Date(end + 60_000),
        revokedAt: new Date(end), revokeReason,
      };
    }
    await getTestDb().insert(helperPrincipalTokens).values([
      ended(recent, 29), ended(moved, 2), ended(moved, 1, 'device_moved'), ended(stale, 31),
    ]);
    const open = await f.createForm(recent);
    const response = await f.client.get(f.path + '/assist-recipients');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      available: true,
      recipients: [
        { ref: assistRecipientRef(f.device, f.principal.principalKey), displayName: 'Dana', signedInNow: true, openRequests: [] },
        { ref: assistRecipientRef(f.device, recent.principalKey), displayName: 'Alex', openRequests: [open] },
      ],
    });
    const refused = await f.start(assistRecipientRef(f.device, moved.principalKey));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'recipient_changed' });
  });

  it.each([
    ['quarantined', { status: 'quarantined' as const }],
    ['decommissioned', { status: 'decommissioned' as const }],
    ['token-suspended', { agentTokenSuspendedAt: new Date() }],
  ])('refuses a %s device after discovery and creates nothing', async (_, change) => {
    const f = await fixture();
    await getTestDb().update(devices).set(change).where(eq(devices.id, f.deviceId));
    const before = await f.ticketCount();
    const refused = await f.start();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'device_unreachable' });
    expect(await f.ticketCount()).toBe(before);
    expect(await (await f.client.get(f.path + '/assist-recipients')).json())
      .toEqual({ available: false, reason: 'device_unreachable', recipients: [] });
  });

  it('still returns a created request on retry after the device is quarantined', async () => {
    const f = await fixture();
    const created = await f.start();
    expect(created.status).toBe(201);
    const { ticketId } = await created.json() as AssistRequestStartResult;
    await getTestDb().update(devices).set({ status: 'quarantined' }).where(eq(devices.id, f.deviceId));
    const retry = await f.start();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ticketId, created: false });
  });

  it('says signed in now only while the device is online, and keeps an offline device available', async () => {
    const f = await fixture();
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, f.deviceId));
    const offline = await (await f.client.get(f.path + '/assist-recipients')).json() as AssistRecipientsResponse;
    expect(offline).toMatchObject({ available: true, recipients: [{ displayName: 'Dana' }] });
    expect(offline.recipients[0]).not.toHaveProperty('signedInNow');
    expect((await f.start()).status).toBe(201);
  });

  it('returns the technician and opening comment provenance on ticket detail', async () => {
    const f = await fixture();
    const response = await f.start();
    expect(response.status).toBe(201);
    const { ticketId, commentId } = await response.json() as AssistRequestStartResult;
    const detail = await f.client.get(`/api/v1/tickets/${ticketId}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ data: {
      assist: { entryPoint: 'technician', startedBy: { name: f.user.name } },
      comments: [{ id: commentId, channel: 'console', authorRole: 'technician' }],
    } });
  });

  it('stamps the first public staff response for a person-started form request', async () => {
    const f = await fixture();
    const { ticketId } = await f.createForm();
    await withDbAccessContext(f.technician, async () => {
      const read = () => db.select({ firstResponseAt: tickets.firstResponseAt }).from(tickets)
        .where(eq(tickets.id, ticketId));
      expect(await read()).toEqual([{ firstResponseAt: null }]);
      await addTicketComment(ticketId, { content: 'Checking the printer.', isPublic: true },
        { kind: 'user', userId: f.user.id, name: f.user.name, email: f.user.email });
      expect(await read()).toEqual([{ firstResponseAt: expect.any(Date) }]);
    });
  });

  it('rejects the listed recipient after re-enrollment without creating a ticket', async () => {
    const f = await fixture();
    const before = await f.ticketCount();
    await getTestDb().update(devices).set({ agentId: randomUUID() }).where(eq(devices.id, f.deviceId));
    const response = await f.start();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'recipient_changed' });
    expect(await f.ticketCount()).toBe(before);
  });
});
