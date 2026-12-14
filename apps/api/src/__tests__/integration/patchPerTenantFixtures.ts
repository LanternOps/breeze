/**
 * Shared fixtures for the per-tenant patch report suites: tenants under their
 * own partners, a device each, and helpers that report through the agent
 * routes and read back through the user routes.
 */
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { devices, patches, users } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { patchRoutes } from '../../routes/patches';
import { patchesRoutes as deviceViewRoutes } from '../../routes/devices/patches';
import { updateRingRoutes } from '../../routes/updateRings';
import { patchesRoutes as agentPatchRoutes } from '../../routes/agents/patches';
import { resolveApprovedPatchesForDevice } from '../../services/patchEligibility';
import type { RingConfig } from '../../services/patchApprovalEvaluator';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, type IntegrationTestClient } from './db-utils';

export function buildUserApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/patches', patchRoutes);
  app.route('/devices', deviceViewRoutes);
  app.route('/update-rings', updateRingRoutes);
  return app;
}

function agentContext(orgId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    currentPartnerId: null,
  };
}

let agentSeq = 0;
export async function seedDevice(orgId: string, siteId: string): Promise<{ id: string; agentId: string }> {
  agentSeq++;
  const agentId = `agent-per-tenant-${agentSeq}-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const [row] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId,
      hostname: agentId,
      displayName: agentId,
      osType: 'windows',
      osVersion: '11',
      osBuild: '22631',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
      enrolledAt: new Date(),
    })
    .returning({ id: devices.id });
  if (!row) throw new Error('seedDevice: no row');
  return { id: row.id, agentId };
}

/** PUT one agent patch route as the device's agent. */
export async function reportTo(
  orgId: string,
  agentId: string,
  path: '/patches' | '/patches/pending' | '/patches/installed',
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { orgId, agentId, role: 'agent' } as never);
    await next();
  });
  app.route('/agents', agentPatchRoutes);
  const res = await withDbAccessContext(agentContext(orgId), async () =>
    app.request(`/agents/${agentId}${path}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

export async function reportPending(
  orgId: string,
  agentId: string,
  entries: Array<Record<string, unknown>>,
  source = 'microsoft',
): Promise<{ status: number; body: Record<string, unknown> }> {
  return reportTo(orgId, agentId, '/patches/pending', { source, patches: entries });
}

export function update(externalId: string, description: string, requiresRestart: boolean) {
  return {
    name: `Cumulative Update ${externalId}`,
    externalId,
    source: 'microsoft',
    severity: 'critical',
    category: 'security',
    description,
    requiresRestart,
  };
}

export async function patchIdFor(externalId: string): Promise<string> {
  const [row] = await getTestDb()
    .select({ id: patches.id })
    .from(patches)
    .where(eq(patches.externalId, externalId));
  if (!row) throw new Error(`no catalog row for ${externalId}`);
  return row.id;
}

export type Tenant = {
  client: IntegrationTestClient;
  orgId: string;
  partnerId: string;
  device: { id: string; agentId: string };
};

export async function tenant(app: Hono, scope: 'partner' | 'organization' = 'partner'): Promise<Tenant> {
  const client = await createIntegrationTestClient(app, { scope });
  const orgId = client.env.organization.id;
  const device = await seedDevice(orgId, client.env.site.id);
  return { client, orgId, partnerId: client.env.partner.id, device };
}

export function criticalAutoApproveRing(deferralDays = 0): RingConfig {
  return {
    ringId: randomUUID(),
    categoryRules: [],
    autoApprove: { enabled: true, severities: ['critical'], deferralDays },
    deferralDays,
  };
}

export async function approvedFor(t: Tenant, patchId: string, ring: RingConfig = criticalAutoApproveRing()) {
  const approved = await withDbAccessContext(
    { scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], accessiblePartnerIds: [t.partnerId], userId: null },
    () => resolveApprovedPatchesForDevice(t.device.id, t.orgId, ring),
  );
  return approved.find((p) => p.patchId === patchId);
}

export type ListRow = {
  id: string;
  title: string;
  vendor: string | null;
  packageId: string | null;
  severity: string | null;
  releaseDate: string | null;
  description: string | null;
  requiresReboot: boolean;
};

export async function listAll(client: IntegrationTestClient): Promise<ListRow[]> {
  const res = await client.get('/patches?limit=200');
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: ListRow[] }).data;
}

type DeviceView = { data?: { pending?: ListRow[] }; pending?: ListRow[] };

export async function deviceView(client: IntegrationTestClient, deviceId: string): Promise<DeviceView> {
  const res = await client.get(`/devices/${deviceId}/patches`);
  expect(res.status).toBe(200);
  return (await res.json()) as DeviceView;
}

export function pendingOf(view: DeviceView): ListRow[] {
  return view.data?.pending ?? view.pending ?? [];
}

/** A system-scope client: the token is honoured off the live platform-admin flag. */
export async function systemClient(app: Hono): Promise<IntegrationTestClient> {
  const client = await createIntegrationTestClient(app, { scope: 'system' });
  await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, client.env.user.id));
  await clearPermissionCache(client.env.user.id);
  return client;
}

/** POST as the tenant's user with a step-up (MFA-satisfied) session. */
export async function postWithMfa(app: Hono, t: Tenant, path: string, body: unknown): Promise<Response> {
  const { user, role, organization, partner } = t.client.env;
  const token = await createAccessToken({
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId: null,
    partnerId: partner.id,
    scope: 'partner',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
  void organization;
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
