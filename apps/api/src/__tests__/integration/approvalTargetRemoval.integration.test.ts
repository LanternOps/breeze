/**
 * Real-Postgres proof of what happens to an approval row when the thing it
 * decides is removed (a PAM elevation, a diagnostic read grant or an AI tool
 * execution), through the real device delete path and the real routes (real
 * JWT, authMiddleware and breeze_app RLS):
 *   - the row records that its target was removed and of which kind;
 *   - a pending row expires: no read route offers it, approve and deny answer
 *     with the existing "no longer pending" refusal naming
 *     `reason: 'target_removed'` (an ordinary expiry names none), so does the
 *     owner's assertion challenge (#13572), and the expiry reaper
 *     closes it with the same status and audit event as any other expiry;
 *   - a decided row stays in the table but no read route returns it (pending
 *     list, count, Recent, by id, assertion challenge, report-suspicious);
 *   - a row that never had a target is unaffected.
 * Plus the schema contract: every set-null foreign key from approval_requests
 * is either covered by the removal trigger or listed as not being a target.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { approvalRequests } from '../../db/schema/approvals';
import { elevationRequests } from '../../db/schema/elevations';
import { diagnosticAccessGrants } from '../../db/schema/diagnosticAccess';
import { aiSessions, aiToolExecutions, devices } from '../../db/schema';
import { PERMISSIONS } from '../../services/permissions';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { currentOwnershipEpochSql } from '../../services/deviceOwnershipEpoch';
import { deleteDeviceCascade, type DeviceDeletionTx } from '../../services/deviceDeletion';
import { reapExpiredApprovals } from '../../jobs/approvalExpiryReaper';
import { auditLogs } from '../../db/schema/audit';
import { replayMigration } from './replayMigration';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { approvalRoutes } from '../../routes/approvals';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Session {
  user: { id: string; email: string };
  partnerId: string;
  orgId: string;
  roleId: string;
}

interface Scenario {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  /** approvals:decide + pam:approve + devices:execute: can decide every kind of row here. */
  fullRoleId: string;
  /** devices:execute only: can decide none of the PAM or diagnostic rows here. */
  bareRoleId: string;
}

async function token(session: Session): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: session.user.id,
    email: session.user.email,
    roleId: session.roleId,
    orgId: session.orgId,
    partnerId: session.partnerId,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  return createAccessToken(payload);
}

function app(): Hono {
  const a = new Hono();
  a.route('/approvals', approvalRoutes);
  return a;
}

async function get(session: Session, path: string): Promise<Response> {
  return app().request(path, { headers: { Authorization: `Bearer ${await token(session)}` } });
}

async function post(session: Session, path: string): Promise<Response> {
  return app().request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await token(session)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

async function listedIds(session: Session, path: string): Promise<string[]> {
  const res = await get(session, path);
  expect(res.status).toBe(200);
  return ((await res.json()).approvals as Array<{ id: string }>).map((a) => a.id);
}

async function pendingCount(session: Session): Promise<number> {
  const res = await get(session, '/approvals/pending/count');
  expect(res.status).toBe(200);
  return (await res.json()).count as number;
}

interface RowState {
  status: string;
  expiresAt: Date;
  decidedAt: Date | null;
  targetRemovedAt: Date | null;
  removedTargetKind: string | null;
}

/** Read with raw SQL so the assertion does not depend on the Drizzle model. */
async function rowState(approvalId: string): Promise<RowState | undefined> {
  const rows = await withSystemDbAccessContext(() =>
    db.execute<{
      status: string;
      expires_at: Date;
      decided_at: Date | null;
      target_removed_at: Date | null;
      removed_target_kind: string | null;
    }>(sql`
      SELECT status, expires_at, decided_at, target_removed_at, removed_target_kind
        FROM approval_requests WHERE id = ${approvalId}
    `),
  );
  const row = (rows as unknown as Array<Record<string, unknown>>)[0];
  if (!row) return undefined;
  return {
    status: row.status as string,
    expiresAt: new Date(row.expires_at as string),
    decidedAt: row.decided_at ? new Date(row.decided_at as string) : null,
    targetRemovedAt: row.target_removed_at ? new Date(row.target_removed_at as string) : null,
    removedTargetKind: (row.removed_target_kind as string | null) ?? null,
  };
}

async function seedScenario(): Promise<Scenario> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const fullRole = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(fullRole.id, [
    PERMISSIONS.APPROVALS_DECIDE,
    PERMISSIONS.PAM_APPROVE,
    PERMISSIONS.DEVICES_EXECUTE,
  ]);
  const bareRole = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(bareRole.id, [PERMISSIONS.DEVICES_EXECUTE]);
  const [device] = await withSystemDbAccessContext(() =>
    db
      .insert(devices)
      .values({
        orgId: org.id,
        siteId: site.id,
        agentId: `agent-target-removal-${randomUUID()}`,
        hostname: `host-target-removal-${randomUUID().slice(0, 8)}`,
        osType: 'windows',
        osVersion: '10.0',
        architecture: 'amd64',
        agentVersion: '1.0.0',
        status: 'online',
      })
      .returning({ id: devices.id }),
  );
  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    deviceId: device!.id,
    fullRoleId: fullRole.id,
    bareRoleId: bareRole.id,
  };
}

async function seedMember(s: Scenario, roleId: string): Promise<Session> {
  const user = await createUser({
    partnerId: s.partnerId,
    orgId: s.orgId,
    email: `member-${randomUUID()}@target-removal.test`,
    mfaEnabled: true,
  });
  await assignUserToOrganization(user.id, s.orgId, roleId);
  return { user: { id: user.id, email: user.email }, partnerId: s.partnerId, orgId: s.orgId, roleId };
}

type RowShape = 'pending' | 'decided';

function rowTimes(shape: RowShape) {
  return shape === 'pending'
    ? { status: 'pending' as const, expiresAt: new Date(Date.now() + 60 * 60_000), decidedAt: null }
    : { status: 'denied' as const, expiresAt: new Date(Date.now() - 60_000), decidedAt: new Date(Date.now() - 30_000) };
}

/** A PAM elevation on the scenario's device and one approval row for `approverId`. */
async function seedPamRow(s: Scenario, approverId: string, shape: RowShape): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [elev] = await db
      .insert(elevationRequests)
      .values({
        orgId: s.orgId,
        siteId: s.siteId,
        partnerId: s.partnerId,
        deviceId: s.deviceId,
        deviceEpoch: currentOwnershipEpochSql(s.deviceId),
        flowType: 'uac_intercept',
        subjectUserId: null,
        subjectUsername: 'DESK\\enduser',
        reason: 'target removal coverage',
        targetExecutablePath: 'C:\\Temp\\setup.exe',
        targetExecutableHash: 'c'.repeat(64),
        toolName: null,
        riskTier: 1,
        ...(shape === 'pending' ? { status: 'pending' as const } : { status: 'denied' as const, denialReason: 'not needed' }),
      })
      .returning({ id: elevationRequests.id });
    const [row] = await db
      .insert(approvalRequests)
      .values({
        userId: approverId,
        requestingClientLabel: 'Breeze Agent',
        actionLabel: 'Elevate setup.exe',
        actionToolName: 'uac_intercept',
        actionArguments: { deviceHostname: 'host', commandLine: 'setup.exe /quiet' },
        riskTier: 'low',
        riskSummary: 'admin requested',
        ...rowTimes(shape),
        elevationRequestId: elev!.id,
      })
      .returning({ id: approvalRequests.id });
    return row!.id;
  });
}

/** A diagnostic read grant on the scenario's device and one approval row for `approverId`. */
async function seedGrantRow(s: Scenario, requesterId: string, approverId: string, shape: RowShape): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [grant] = await db
      .insert(diagnosticAccessGrants)
      .values({
        orgId: s.orgId,
        deviceId: s.deviceId,
        status: shape === 'pending' ? 'pending_approval' : 'denied',
        requestedByUserId: requesterId,
        beneficiaryKind: 'user',
        beneficiaryId: requesterId,
        source: 'chat',
        requestExpiresAt: new Date(Date.now() + 60 * 60_000),
        purpose: 'launcher crash logs',
        operations: ['list', 'read'],
        scopes: [{ path: 'C:\\ProgramData\\Launcher', recursive: true }],
        sensitiveClasses: [],
        durationMinutes: 60,
        ...(shape === 'decided' ? { deniedByUserId: requesterId, deniedAt: new Date() } : {}),
      })
      .returning({ id: diagnosticAccessGrants.id });
    const [row] = await db
      .insert(approvalRequests)
      .values({
        userId: approverId,
        diagnosticAccessGrantId: grant!.id,
        requestingClientLabel: 'Breeze AI',
        actionLabel: 'Read-only diagnostic access',
        actionToolName: 'request_diagnostic_access',
        actionArguments: { hostname: 'host', paths: [{ path: 'C:\\ProgramData\\Launcher', recursive: true }] },
        riskTier: 'medium',
        riskSummary: 'diagnostic access',
        ...rowTimes(shape),
      })
      .returning({ id: approvalRequests.id });
    return row!.id;
  });
}

/** An AI tool execution in an AI session on the scenario's device, and its approval row for `ownerId`. */
async function seedExecutionRow(s: Scenario, ownerId: string, shape: RowShape): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [session] = await db
      .insert(aiSessions)
      .values({ orgId: s.orgId, userId: ownerId, deviceId: s.deviceId, model: 'test-model' })
      .returning({ id: aiSessions.id });
    const [execution] = await db
      .insert(aiToolExecutions)
      .values({
        sessionId: session!.id,
        toolName: 'restart_service',
        toolInput: { service: 'spooler' },
        status: shape === 'pending' ? 'pending' : 'rejected',
      })
      .returning({ id: aiToolExecutions.id });
    const [row] = await db
      .insert(approvalRequests)
      .values({
        userId: ownerId,
        executionId: execution!.id,
        requestingClientLabel: 'Breeze AI',
        actionLabel: 'Restart the print spooler',
        actionToolName: 'restart_service',
        actionArguments: { service: 'spooler' },
        riskTier: 'low',
        riskSummary: 'restarts a service',
        ...rowTimes(shape),
      })
      .returning({ id: approvalRequests.id });
    return row!.id;
  });
}

/** A row that never had a target (the dev-seed / test-approval shape). */
async function seedUnlinkedRow(ownerId: string, shape: RowShape): Promise<string> {
  const [row] = await withSystemDbAccessContext(() =>
    db
      .insert(approvalRequests)
      .values({
        userId: ownerId,
        requestingClientLabel: 'Dev Seed',
        actionLabel: 'Seeded action',
        actionToolName: 'seeded_tool',
        actionArguments: { note: 'seed' },
        riskTier: 'low',
        riskSummary: 'seeded',
        ...rowTimes(shape),
      })
      .returning({ id: approvalRequests.id }),
  );
  return row!.id;
}

/** The product's permanent device delete (route, purge jobs and Quick Support reaper all go through it). */
async function deleteDevice(deviceId: string): Promise<void> {
  await withSystemDbAccessContext(() =>
    db.transaction(async (tx) => {
      await deleteDeviceCascade(tx as unknown as DeviceDeletionTx, deviceId);
    }),
  );
}

/** The details of the reaper's expiry audit event for `approvalId` (written fire-and-forget, so polled). */
async function expiredAuditDetails(approvalId: string): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < 40; i += 1) {
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({ details: auditLogs.details })
        .from(auditLogs)
        .where(and(eq(auditLogs.action, 'security.approval.expired'), eq(auditLogs.resourceId, approvalId))),
    );
    if (row) return (row.details ?? {}) as Record<string, unknown>;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

async function expectHiddenEverywhere(session: Session, approvalId: string): Promise<void> {
  expect(await listedIds(session, '/approvals/pending')).not.toContain(approvalId);
  expect(await listedIds(session, '/approvals/pending?view=recent')).not.toContain(approvalId);
  expect((await get(session, `/approvals/${approvalId}`)).status).toBe(404);
  // The challenge route answers the owner of the row like decide does: the
  // expiry 410 for a pending row (#13572), the 409 for a closed one.
  const state = await rowState(approvalId);
  const challenge = await post(session, `/approvals/${approvalId}/assertion-challenge`);
  if (state?.status === 'pending') await expectTargetRemovedRefusal(challenge);
  else expect(challenge.status).toBe(state ? 409 : 404);
}

/** The decide refusal for a row whose target was removed: the expiry 410, naming the reason. */
async function expectTargetRemovedRefusal(res: Response): Promise<void> {
  expect(res.status, `answered ${res.status}`).toBe(410);
  expect(await res.json()).toEqual({ error: 'Expired', finalStatus: 'expired', reason: 'target_removed' });
}

describe('an approval row whose target is removed', () => {
  let s: Scenario;
  beforeEach(async () => {
    s = await seedScenario();
  });

  runDb('PAM: a decided row is returned by no read route, even to an owner who lost pam:approve', async () => {
    const demoted = await seedMember(s, s.bareRoleId);
    const approvalId = await seedPamRow(s, demoted.user.id, 'decided');
    // Precondition: the live rule already hides it while the elevation exists.
    expect(await listedIds(demoted, '/approvals/pending?view=recent')).not.toContain(approvalId);

    await deleteDevice(s.deviceId);

    await expectHiddenEverywhere(demoted, approvalId);
    expect((await post(demoted, `/approvals/${approvalId}/report-suspicious`)).status).toBe(404);
    const state = await rowState(approvalId);
    expect(state?.status).toBe('denied');
    expect(state?.removedTargetKind).toBe('elevation_request');
    expect(state?.targetRemovedAt).not.toBeNull();
  });

  runDb('PAM: a pending row cannot be approved or listed after removal, and the reaper expires it', async () => {
    const approver = await seedMember(s, s.fullRoleId);
    const approvalId = await seedPamRow(s, approver.user.id, 'pending');
    expect(await listedIds(approver, '/approvals/pending')).toContain(approvalId);

    await deleteDevice(s.deviceId);

    // #13572: the challenge answers the owner like decide does, and anyone
    // else with the same 404 as a row that does not exist.
    await expectTargetRemovedRefusal(await post(approver, `/approvals/${approvalId}/assertion-challenge`));
    const other = await seedMember(s, s.fullRoleId);
    const otherChallenge = await post(other, `/approvals/${approvalId}/assertion-challenge`);
    expect(otherChallenge.status).toBe(404);
    expect(await otherChallenge.json()).toEqual({ error: 'Not found' });

    await expectTargetRemovedRefusal(await post(approver, `/approvals/${approvalId}/approve`));
    expect((await rowState(approvalId))?.status).not.toBe('approved');
    await expectTargetRemovedRefusal(await post(approver, `/approvals/${approvalId}/deny`));
    expect(await pendingCount(approver)).toBe(0);
    await expectHiddenEverywhere(approver, approvalId);

    const marked = await rowState(approvalId);
    expect(marked?.removedTargetKind).toBe('elevation_request');
    expect(marked!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());

    await withSystemDbAccessContext(() => reapExpiredApprovals());
    const reaped = await rowState(approvalId);
    expect(reaped?.status).toBe('expired');
    expect(reaped?.decidedAt).not.toBeNull();
    expect(await expiredAuditDetails(approvalId)).toMatchObject({ removedTargetKind: 'elevation_request' });
  });

  runDb('PAM: a pending row of an owner who lost pam:approve is not offered after removal', async () => {
    const demoted = await seedMember(s, s.bareRoleId);
    const approvalId = await seedPamRow(s, demoted.user.id, 'pending');
    expect(await listedIds(demoted, '/approvals/pending')).not.toContain(approvalId);

    await deleteDevice(s.deviceId);

    expect(await pendingCount(demoted)).toBe(0);
    await expectHiddenEverywhere(demoted, approvalId);
    await expectTargetRemovedRefusal(await post(demoted, `/approvals/${approvalId}/approve`));
  });

  runDb('diagnostic grant: a decided row is returned by no read route, even to an owner who cannot decide it', async () => {
    const requester = await seedMember(s, s.fullRoleId);
    const demoted = await seedMember(s, s.bareRoleId);
    const approvalId = await seedGrantRow(s, requester.user.id, demoted.user.id, 'decided');
    expect(await listedIds(demoted, '/approvals/pending?view=recent')).not.toContain(approvalId);

    await deleteDevice(s.deviceId);

    await expectHiddenEverywhere(demoted, approvalId);
    const state = await rowState(approvalId);
    expect(state?.removedTargetKind).toBe('diagnostic_access_grant');
    expect(state?.targetRemovedAt).not.toBeNull();
  });

  runDb('diagnostic grant: a pending row cannot be approved after removal', async () => {
    const requester = await seedMember(s, s.fullRoleId);
    const approver = await seedMember(s, s.fullRoleId);
    const approvalId = await seedGrantRow(s, requester.user.id, approver.user.id, 'pending');

    await deleteDevice(s.deviceId);

    await expectTargetRemovedRefusal(await post(approver, `/approvals/${approvalId}/approve`));
    expect((await rowState(approvalId))?.status).not.toBe('approved');
    await expectHiddenEverywhere(approver, approvalId);
  });

  runDb('AI execution: a pending row cannot be approved after removal, and the reaper expires it', async () => {
    const owner = await seedMember(s, s.fullRoleId);
    const approvalId = await seedExecutionRow(s, owner.user.id, 'pending');
    expect(await listedIds(owner, '/approvals/pending')).toContain(approvalId);

    await deleteDevice(s.deviceId);

    await expectTargetRemovedRefusal(await post(owner, `/approvals/${approvalId}/approve`));
    expect((await rowState(approvalId))?.status).not.toBe('approved');
    expect(await pendingCount(owner)).toBe(0);
    await expectHiddenEverywhere(owner, approvalId);
    expect((await rowState(approvalId))?.removedTargetKind).toBe('ai_tool_execution');

    await withSystemDbAccessContext(() => reapExpiredApprovals());
    expect((await rowState(approvalId))?.status).toBe('expired');
  });

  runDb('AI execution: a decided row is returned by no read route after removal', async () => {
    const owner = await seedMember(s, s.fullRoleId);
    const approvalId = await seedExecutionRow(s, owner.user.id, 'decided');
    expect(await listedIds(owner, '/approvals/pending?view=recent')).toContain(approvalId);

    await deleteDevice(s.deviceId);

    await expectHiddenEverywhere(owner, approvalId);
    expect((await rowState(approvalId))?.status).toBe('denied');
  });

  runDb('a row that never had a target is not marked and stays readable and decidable', async () => {
    const owner = await seedMember(s, s.fullRoleId);
    const pendingId = await seedUnlinkedRow(owner.user.id, 'pending');
    const decidedId = await seedUnlinkedRow(owner.user.id, 'decided');

    await deleteDevice(s.deviceId);

    expect(await listedIds(owner, '/approvals/pending')).toContain(pendingId);
    expect(await listedIds(owner, '/approvals/pending?view=recent')).toContain(decidedId);
    expect((await get(owner, `/approvals/${decidedId}`)).status).toBe(200);
    expect((await rowState(pendingId))?.targetRemovedAt).toBeNull();
    expect((await post(owner, `/approvals/${pendingId}/deny`)).status).toBe(200);
  });
});

describe('the removal marker', () => {
  let s: Scenario;
  beforeEach(async () => {
    s = await seedScenario();
  });

  runDb('a target deleted inside a transaction with constraints deferred still closes and marks the row', async () => {
    const approver = await seedMember(s, s.fullRoleId);
    const approvalId = await seedPamRow(s, approver.user.id, 'pending');

    await withSystemDbAccessContext(() =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
        await tx.execute(sql`
          DELETE FROM elevation_requests
           WHERE id = (SELECT elevation_request_id FROM approval_requests WHERE id = ${approvalId})
        `);
      }),
    );

    const state = await rowState(approvalId);
    expect(state?.removedTargetKind).toBe('elevation_request');
    expect(state!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await pendingCount(approver)).toBe(0);
  });

  runDb('a marked row is refused even while its stored window has not ended', async () => {
    const owner = await seedMember(s, s.fullRoleId);
    const approvalId = await seedUnlinkedRow(owner.user.id, 'pending');
    // A marker with a window still open, which only a clock disagreement
    // between the API and the database could produce.
    await withSystemDbAccessContext(() =>
      db.execute(sql`
        UPDATE approval_requests
           SET target_removed_at = now(), removed_target_kind = 'ai_tool_execution'
         WHERE id = ${approvalId}
      `),
    );

    await expectTargetRemovedRefusal(await post(owner, `/approvals/${approvalId}/approve`));
    await expectTargetRemovedRefusal(await post(owner, `/approvals/${approvalId}/deny`));
    expect((await rowState(approvalId))?.status).toBe('pending');
    await expectHiddenEverywhere(owner, approvalId);
    // Report-suspicious answers a marked row as not found and changes nothing.
    expect((await post(owner, `/approvals/${approvalId}/report-suspicious`)).status).toBe(404);
    expect((await rowState(approvalId))?.status).toBe('pending');
  });

  runDb('an ordinary expiry keeps its refusal body, with no reason', async () => {
    const owner = await seedMember(s, s.fullRoleId);
    const approvalId = await seedUnlinkedRow(owner.user.id, 'pending');
    await withSystemDbAccessContext(() =>
      db
        .update(approvalRequests)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(approvalRequests.id, approvalId)),
    );

    for (const action of ['approve', 'deny'] as const) {
      const res = await post(owner, `/approvals/${approvalId}/${action}`);
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: 'Expired', finalStatus: 'expired' });
    }
    expect((await rowState(approvalId))?.targetRemovedAt).toBeNull();
  });

  runDb('the migration marks rows of a targeted shape that have no link, and leaves every other row alone', async () => {
    const owner = await seedMember(s, s.fullRoleId);
    const insert = (values: {
      label: string;
      tool: string;
      status: 'pending' | 'denied';
      createdAt?: Date;
    }) =>
      withSystemDbAccessContext(async () => {
        const [row] = await db
          .insert(approvalRequests)
          .values({
            userId: owner.user.id,
            requestingClientLabel: values.label,
            actionLabel: 'backfill shape',
            actionToolName: values.tool,
            actionArguments: {},
            riskTier: 'low',
            riskSummary: 'backfill shape',
            ...rowTimes(values.status === 'pending' ? 'pending' : 'decided'),
            ...(values.createdAt ? { createdAt: values.createdAt } : {}),
          })
          .returning({ id: approvalRequests.id });
        return row!.id;
      });
    const pam = await insert({ label: 'Breeze Agent', tool: 'uac_intercept', status: 'pending' });
    const grant = await insert({ label: 'Breeze MCP', tool: 'request_diagnostic_access', status: 'denied' });
    const chat = await insert({ label: 'Wisp', tool: 'restart_service', status: 'denied' });
    const oldChat = await insert({
      label: 'Breeze AI',
      tool: 'restart_service',
      status: 'denied',
      createdAt: new Date('2026-04-01T00:00:00Z'),
    });
    const devSeed = await insert({ label: 'Dev Seed', tool: 'uac_intercept', status: 'pending' });
    const linked = await seedExecutionRow(s, owner.user.id, 'pending');

    await replayMigration('2027-02-02-100000-approval-requests-target-removal.sql');

    expect((await rowState(pam))?.removedTargetKind).toBe('elevation_request');
    expect((await rowState(pam))!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await rowState(pam))?.status).toBe('pending');
    expect((await rowState(grant))?.removedTargetKind).toBe('diagnostic_access_grant');
    expect((await rowState(grant))?.status).toBe('denied');
    expect((await rowState(chat))?.removedTargetKind).toBe('ai_tool_execution');
    for (const untouched of [oldChat, devSeed, linked]) {
      expect((await rowState(untouched))?.targetRemovedAt).toBeNull();
    }
    expect((await rowState(devSeed))!.expiresAt.getTime()).toBeGreaterThan(Date.now());

    // A second replay changes nothing.
    const before = (await rowState(pam))!.targetRemovedAt!.getTime();
    await replayMigration('2027-02-02-100000-approval-requests-target-removal.sql');
    expect((await rowState(pam))!.targetRemovedAt!.getTime()).toBe(before);
  });
});

describe('approval_requests target foreign keys', () => {
  /**
   * Set-null foreign keys from approval_requests that do not point at the
   * thing the row decides, so removing their parent does not close the row.
   */
  const NOT_A_TARGET: Record<string, string> = {
    requesting_session_id: 'the OAuth session that filed the request, not what it decides',
    authenticator_device_id: 'the authenticator the approver decided with, not what it decides',
  };

  runDb('every set-null or set-default foreign key is covered by the removal trigger or is not a target', async () => {
    const rows = await withSystemDbAccessContext(() =>
      db.execute<{ column_name: string }>(sql`
        SELECT a.attname AS column_name
          FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
         WHERE c.conrelid = 'public.approval_requests'::regclass
           AND c.contype = 'f'
           AND c.confdeltype IN ('n', 'd')
         ORDER BY 1
      `),
    );
    const setNullColumns = (rows as unknown as Array<{ column_name: string }>).map((r) => r.column_name);

    const trig = await withSystemDbAccessContext(() =>
      db.execute<{ column_name: string }>(sql`
        SELECT a.attname AS column_name
          FROM pg_trigger t
          JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[])
         WHERE t.tgrelid = 'public.approval_requests'::regclass
           AND t.tgname = 'approval_requests_close_on_target_removal'
           AND t.tgenabled <> 'D'
         ORDER BY 1
      `),
    );
    const covered = new Set((trig as unknown as Array<{ column_name: string }>).map((r) => r.column_name));

    expect(covered.size).toBeGreaterThan(0);
    const uncovered = setNullColumns.filter((col) => !covered.has(col) && !(col in NOT_A_TARGET));
    expect(uncovered).toEqual([]);
    // The allowlist names real set-null keys only, so it cannot hide a renamed column.
    for (const col of Object.keys(NOT_A_TARGET)) expect(setNullColumns).toContain(col);
  });
});
