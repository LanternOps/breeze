/**
 * An audit baseline apply request covers the baseline settings it was made
 * for, against real Postgres as breeze_app (RLS enforced).
 *
 * Drives the real request, decision and apply routes. The request records a
 * digest and a snapshot of the baseline (stored in a jsonb column, so this
 * also proves the digest survives the jsonb round trip). Editing the baseline
 * after the request makes both the decision and the apply refuse; a request
 * stored without a digest is refused. Only the device command queue is
 * replaced by a counting fake.
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/auditBaselineApplyBinding.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

type ActiveAuth = { orgId: string; partnerId: string; userId: string };
let activeAuth: ActiveAuth | null = null;

const queued = vi.hoisted(() => ({ commands: [] as Array<{ deviceId: string; payload: Record<string, unknown> }> }));

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeAuth) return c.json({ error: 'Unauthorized' }, 401);
      const a = activeAuth;
      c.set('auth', {
        principal: { kind: 'user_session' },
        scope: 'organization',
        partnerId: a.partnerId,
        orgId: a.orgId,
        accessibleOrgIds: [a.orgId],
        canAccessOrg: (orgId: string) => orgId === a.orgId,
        orgCondition: () => undefined,
        user: { id: a.userId, email: 'integration@test', name: 'Tech' },
        token: { mfa: true },
      });
      c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
      return withDbAccessContext(
        { scope: 'organization', orgId: a.orgId, accessibleOrgIds: [a.orgId], userId: a.userId },
        () => next(),
      );
    },
    hasSatisfiedMfa: () => true,
    requireScope: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

vi.mock('../../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

vi.mock('../../jobs/auditBaselineJobs', () => ({ enqueueAuditDriftEvaluation: vi.fn(async () => undefined) }));

vi.mock('../../services/commandQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/commandQueue')>();
  return {
    ...actual,
    queueCommandForExecution: vi.fn(async (deviceId: string, _type: string, payload: Record<string, unknown>) => {
      queued.commands.push({ deviceId, payload });
      return { command: { id: randomUUID() } };
    }),
  };
});

import { db, withSystemDbAccessContext } from '../../db';
import { auditBaselineApplyApprovals, auditBaselines, devices } from '../../db/schema';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

const SETTINGS = { 'auditpol:Logon': 'Success and Failure', 'auditpol:Account Lockout': 'Failure' };

async function buildApp() {
  const { auditBaselineRoutes } = await import('../../routes/auditBaselines');
  const app = new Hono();
  app.route('/audit-baselines', auditBaselineRoutes);
  return app;
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const requester = await createUser({ partnerId: partner.id, orgId: org.id });
  const approver = await createUser({ partnerId: partner.id, orgId: org.id });
  const [device] = await withSystemDbAccessContext(() => db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: randomUUID(), hostname: 'WS-AUDIT', osType: 'windows', osVersion: '11',
    architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }));
  const [baseline] = await withSystemDbAccessContext(() => db.insert(auditBaselines).values({
    orgId: org.id, name: 'Windows audit', osType: 'windows', profile: 'custom', settings: SETTINGS,
  }).returning({ id: auditBaselines.id }));
  const as = (userId: string) => { activeAuth = { orgId: org.id, partnerId: partner.id, userId }; };
  return { orgId: org.id, deviceId: device!.id, baselineId: baseline!.id, requesterId: requester.id, approverId: approver.id, as };
}

const editBaseline = (id: string, settings: Record<string, string>) =>
  withSystemDbAccessContext(() => db.update(auditBaselines).set({ settings, updatedAt: new Date() }).where(eq(auditBaselines.id, id)));

const readRequest = (id: string) => withSystemDbAccessContext(async () => {
  const [row] = await db.select().from(auditBaselineApplyApprovals).where(eq(auditBaselineApplyApprovals.id, id));
  return row!;
});

describe('audit baseline apply requests cover the baseline settings (real Postgres)', () => {
  let app: Hono;
  beforeEach(async () => {
    queued.commands.length = 0;
    app = await buildApp();
  });
  afterEach(() => { activeAuth = null; });

  const post = (path: string, body: unknown) => app.request(`/audit-baselines${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    body: JSON.stringify(body),
  });

  async function request(s: Awaited<ReturnType<typeof seed>>) {
    s.as(s.requesterId);
    const res = await post('/apply-requests', { baselineId: s.baselineId, deviceIds: [s.deviceId] });
    expect(res.status).toBe(201);
    return (await res.json()).approval.id as string;
  }
  const decide = (s: Awaited<ReturnType<typeof seed>>, approvalId: string) => {
    s.as(s.approverId);
    return post(`/apply-requests/${approvalId}/decision`, { decision: 'approved' });
  };
  const apply = (s: Awaited<ReturnType<typeof seed>>, approvalId: string) => {
    s.as(s.requesterId);
    return post('/apply', { baselineId: s.baselineId, deviceIds: [s.deviceId], approvalRequestId: approvalId });
  };

  it('records the digest and snapshot, and an unchanged baseline is approved and applied with the recorded settings', async () => {
    const s = await seed();
    const approvalId = await request(s);
    const stored = await readRequest(approvalId);
    const payload = stored.requestPayload as Record<string, any>;
    expect(payload.baselineDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.baselineSnapshot).toMatchObject({ osType: 'windows', profile: 'custom', settings: SETTINGS });

    expect((await decide(s, approvalId)).status).toBe(200);
    const res = await apply(s, approvalId);
    expect(res.status).toBe(200);
    expect(queued.commands).toHaveLength(1);
    expect(queued.commands[0]!.payload.settings).toEqual(SETTINGS);
    expect((await readRequest(approvalId)).status).toBe('consumed');
  });

  it('refuses the decision when the baseline was edited after the request', async () => {
    const s = await seed();
    const approvalId = await request(s);
    await editBaseline(s.baselineId, { ...SETTINGS, 'auditpol:Logon': 'No Auditing' });
    const res = await decide(s, approvalId);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'BASELINE_CHANGED' });
    expect((await readRequest(approvalId)).status).toBe('pending');
  });

  it('refuses the apply when the baseline was edited after approval, and leaves the approval unconsumed', async () => {
    const s = await seed();
    const approvalId = await request(s);
    expect((await decide(s, approvalId)).status).toBe(200);
    await editBaseline(s.baselineId, { ...SETTINGS, 'auditpol:Logon': 'No Auditing' });
    const res = await apply(s, approvalId);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'BASELINE_CHANGED' });
    expect(queued.commands).toHaveLength(0);
    const row = await readRequest(approvalId);
    expect(row.status).toBe('approved');
    expect(row.consumedAt).toBeNull();
  });

  it('refuses a request stored without a digest, at decision and at apply', async () => {
    const s = await seed();
    const [legacy] = await withSystemDbAccessContext(() => db.insert(auditBaselineApplyApprovals).values({
      orgId: s.orgId, baselineId: s.baselineId, requestedBy: s.requesterId, status: 'pending',
      requestPayload: { baselineId: s.baselineId, deviceIds: [s.deviceId], eligibleDeviceIds: [s.deviceId] },
      expiresAt: new Date(Date.now() + 60 * 60_000),
    }).returning({ id: auditBaselineApplyApprovals.id }));
    const decision = await decide(s, legacy!.id);
    expect(decision.status).toBe(409);
    expect(await decision.json()).toMatchObject({ code: 'BASELINE_NOT_RECORDED' });

    // Approved before the upgrade (no digest): the apply refuses too.
    await withSystemDbAccessContext(() => db.update(auditBaselineApplyApprovals)
      .set({ status: 'approved', approvedBy: s.approverId, approvedAt: new Date() })
      .where(eq(auditBaselineApplyApprovals.id, legacy!.id)));
    const res = await apply(s, legacy!.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'BASELINE_NOT_RECORDED' });
    expect(queued.commands).toHaveLength(0);
  });
});
