import './setup';
import { randomUUID } from 'node:crypto';
import type { AssistRecipientsResponse, AssistRequestStartResult } from '@breeze/shared';
import { count, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import {
  assistRequests, configurationPolicies, configPolicyAssignments, configPolicyFeatureLinks,
  devices, partnerUsers, ticketComments, ticketPrioritySettings, tickets,
} from '../../db/schema';
import { buildDbAccessContext } from '../../middleware/auth';
import { assistStartRoutes } from '../../routes/devices/assistStart';
import { mintPrincipalToken } from '../../services/helperPrincipalTokens';
import { PERMISSIONS } from '../../services/permissions';
import { addTicketComment } from '../../services/ticketService';
import {
  assignUserToPartner, createDevice, createIntegrationTestClient, createOrganization, createUser,
} from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/api/v1/devices', assistStartRoutes);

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
    assistIdentityEnforcedAt: new Date(), assistPrincipalProtocolVersion: 1, agentVersion: '0.132.0',
  }).where(eq(devices.id, deviceId)).returning({
    agentId: devices.agentId, ownershipEpoch: devices.ownershipEpoch,
  });
  await withDbAccessContext({
    scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
  }, () => mintPrincipalToken({
    ...binding!, deviceId, orgId, principalKind: 'windows_sid', principalKey: 'win:S-1-5-21-101',
    displayUsername: 'Dana', winSessionId: null,
  }));

  const path = `/api/v1/devices/${deviceId}`;
  const response = await client.get(path + '/assist-recipients');
  expect(response.status).toBe(200);
  const body = await response.json() as AssistRecipientsResponse;
  expect(JSON.stringify(body)).not.toMatch(/principalKey|win:|S-1-/i);
  expect(body).toMatchObject({
    available: true, recipients: [{ displayName: 'Dana', signedInNow: true, ref: expect.any(String) }],
  });
  const clientNonce = randomUUID();
  const start = () => client.post(path + '/assist-requests', {
    recipientRef: body.recipients[0]!.ref, clientNonce, subject: 'Printer', message: 'Can you try printing again?',
  });
  const ticketCount = () => withDbAccessContext(technician, async () => {
    const [row] = await db.select({ n: count() }).from(tickets).where(eq(tickets.orgId, orgId));
    return row!.n;
  });
  return { technician, otherTechnician, user, orgId, deviceId, clientNonce, start, ticketCount };
}

describe('technician-started Assist requests', () => {
  beforeEach(() => {
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
  });
  afterEach(() => vi.unstubAllEnvs());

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
