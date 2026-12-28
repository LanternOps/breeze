/**
 * #5137 — a queued command whose requester lost the permission, the org or the
 * site after queueing is cancelled when the device claims it; a command whose
 * requester still holds them is delivered.
 *
 * Real Postgres, as `breeze_app`. The commands are queued through the seam
 * (`dispatchDeviceCommand`) in the technician's own context, and claimed in the
 * exact context the heartbeat builds (organization scope, no partner axis),
 * which cannot read a technician's `users` / `partner_users` / `roles` rows.
 *
 * Statements are counted with the postgres.js `debug` hook on the production
 * pool, as in agentHotPathQueryBudget.integration.test.ts.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = (typeof args[0] === 'string' ? args[1] : args[0]) as
      | { connection?: { application_name?: string } }
      | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    const instrumented = {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    };
    return typeof args[0] === 'string' ? original(args[0], instrumented) : original(instrumented);
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  auditLogs,
  deviceCommands,
  deviceFilesystemScanState,
  devices,
  organizationUsers,
  partnerUsers,
  permissions,
  rolePermissions,
  roles,
  sensitiveDataScans,
  users,
} from '../../db/schema';
import { capturedRequesterStillAuthorized } from '../../services/commandAuthorizationSubject';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { dispatchDeviceCommand, type DispatchDeviceCommandInput } from '../../services/dispatchDeviceCommand';
import { reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import { handleFilesystemAnalysisCommandResult } from '../../routes/agents/helpers';
import { setFilesystemScanGeneration } from '../../services/filesystemAnalysis';
import { MAX_ROLE_INHERITANCE_DEPTH, getRolePermissionGrants } from '../../services/roleInheritance';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  deviceAgentId,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const EXECUTE = { resource: 'devices', action: 'execute' };
const READ = { resource: 'devices', action: 'read' };
const AGENT_CAPS = { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as const;
/** Queues for an offline device on devices:execute, and has no requester check of its own. */
const TYPE = 'rollback_patches';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('claim-time check of the captured requester', () => {
  let partner: Awaited<ReturnType<typeof createPartner>>;
  let org: Awaited<ReturnType<typeof createOrganization>>;
  let site: Awaited<ReturnType<typeof createSite>>;
  let deviceId: string;

  beforeEach(async () => {
    partner = await createPartner();
    org = await createOrganization({ partnerId: partner.id });
    site = await createSite({ orgId: org.id });
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id,
      siteId: site.id,
      agentId: `claim-subject-${randomUUID()}`,
      hostname: `host-${randomUUID().slice(0, 8)}`,
      osType: 'windows',
      osVersion: 'test',
      architecture: 'x64',
      agentVersion: '0.0.0-test',
      status: 'offline',
    }).returning();
    deviceId = device!.id;
  });

  const agentContext = (): DbAccessContext => ({
    scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], currentPartnerId: partner.id,
  });
  const partnerContext = (userId: string): DbAccessContext => ({
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], currentPartnerId: partner.id, userId,
  });
  const orgContext = (userId: string): DbAccessContext => ({ ...agentContext(), userId });

  async function newUser(orgId: string | null = null) {
    return createUser({ partnerId: partner.id, orgId, email: `u-${randomUUID()}@example.com` });
  }
  async function technician(grants = [READ, EXECUTE]) {
    const user = await newUser();
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    await grantRolePermissions(role!.id, grants);
    await assignUserToPartner(user.id, partner.id, role!.id, 'all');
    return { user, role: role! };
  }
  async function orgMember(userId: string, grants: Array<{ resource: string; action: string }>) {
    const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
    await grantRolePermissions(role!.id, grants);
    await assignUserToOrganization(userId, org.id, role!.id);
    return role!;
  }
  async function revoke(roleId: string, grant: { resource: string; action: string }) {
    const [row] = await getTestDb().select({ id: permissions.id }).from(permissions)
      .where(and(eq(permissions.resource, grant.resource), eq(permissions.action, grant.action))).limit(1);
    const gone = await getTestDb().delete(rolePermissions)
      .where(and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permissionId, row!.id)))
      .returning({ roleId: rolePermissions.roleId });
    expect(gone).toHaveLength(1);
  }
  async function queueAs(ctx: DbAccessContext, input: Partial<DispatchDeviceCommandInput> = {}) {
    const res = await withDbAccessContext(ctx, () => dispatchDeviceCommand({
      deviceId, type: TYPE, payload: { patchIds: [] }, userId: ctx.userId ?? undefined, ...input,
    }));
    if (!res.ok) throw new Error(`dispatch refused: ${res.code}`);
    expect(res.delivery).toBe('queued_offline');
    return res.command.id;
  }
  async function claim(limit = 10) {
    const agentId = await deviceAgentId(deviceId);
    const claimed = await withDbAccessContext(agentContext(), () => claimPendingCommandsForDevice(
      { deviceId, agentId, installIncarnation: 1 }, limit, 'agent', undefined, { ...AGENT_CAPS },
    ));
    return claimed.map((c) => c.id);
  }
  async function stored(id: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)).limit(1);
    return row!;
  }
  async function expectRevoked(id: string) {
    expect(await claim()).toEqual([]);
    const row = await stored(id);
    expect(row.status).toBe('cancelled');
    expect(row.result).toMatchObject({ status: 'cancelled', reason: 'authorization_revoked', cancelledBy: 'claim_eligibility' });
  }

  describe('a partner technician', () => {
    it('keeps devices:execute: delivered; the row stores one user id, a permission name and the session scope', async () => {
      const { user } = await technician();
      const id = await queueAs(partnerContext(user.id));
      expect((await stored(id)).authorizationSubject).toEqual({
        v: 1, kind: 'user', userId: user.id, permission: EXECUTE, scope: 'partner',
      });
      expect(await claim()).toEqual([id]);
      expect((await stored(id)).status).toBe('sent');
    });

    it('loses devices:execute after queueing: cancelled, with one audit row in the org that submitted it', async () => {
      const { user, role } = await technician();
      const id = await queueAs(partnerContext(user.id));
      await revoke(role.id, EXECUTE);
      await expectRevoked(id);

      const deadline = Date.now() + 3000;
      let audits = await getTestDb().select().from(auditLogs).where(eq(auditLogs.resourceId, id));
      while (audits.length === 0 && Date.now() < deadline) {
        await sleep(100);
        audits = await getTestDb().select().from(auditLogs).where(eq(auditLogs.resourceId, id));
      }
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ orgId: org.id, action: 'device_command.claim_cancelled', result: 'denied' });
      expect(audits[0]!.details).toMatchObject({ commandType: TYPE, deviceId, requesterId: user.id, reason: 'authorization_revoked' });
    });

    it('loses access to the organization: cancelled', async () => {
      const { user } = await technician();
      const id = await queueAs(partnerContext(user.id));
      await getTestDb().update(partnerUsers).set({ orgAccess: 'none' }).where(eq(partnerUsers.userId, user.id));
      await expectRevoked(id);
    });

    it('is narrowed to selected orgs: cancelled when this one is not among them, delivered when it is', async () => {
      const { user } = await technician();
      const other = await createOrganization({ partnerId: partner.id });
      const lost = await queueAs(partnerContext(user.id));
      await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [other.id] }).where(eq(partnerUsers.userId, user.id));
      await expectRevoked(lost);
      const kept = await queueAs(partnerContext(user.id));
      await getTestDb().update(partnerUsers).set({ orgIds: [other.id, org.id] }).where(eq(partnerUsers.userId, user.id));
      expect(await claim()).toEqual([kept]);
    });

    it('is limited to selected orgs and works on a Quick Support device: delivered, as the route admits it', async () => {
      const { user } = await technician();
      await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [org.id] }).where(eq(partnerUsers.userId, user.id));
      const support = await createOrganization({ partnerId: partner.id, type: 'quick_support' });
      const supportSite = await createSite({ orgId: support.id });
      await getTestDb().update(devices).set({ orgId: support.id, siteId: supportSite.id }).where(eq(devices.id, deviceId));
      org = support;
      const kept = await queueAs(partnerContext(user.id));
      expect(await claim()).toEqual([kept]);
      const lost = await queueAs(partnerContext(user.id));
      await getTestDb().update(partnerUsers).set({ orgAccess: 'none' }).where(eq(partnerUsers.userId, user.id));
      await expectRevoked(lost);
    });

    it('loses it on the partner role they signed in with: cancelled, although an org role still grants it', async () => {
      const { user, role } = await technician();
      await orgMember(user.id, [READ, EXECUTE]);
      const id = await queueAs(partnerContext(user.id));
      expect((await stored(id)).authorizationSubject).toMatchObject({ scope: 'partner' });
      await revoke(role.id, EXECUTE);
      await expectRevoked(id);
    });

    it('leaves the partner for a role in the org that grants it: delivered, as their next session would be', async () => {
      const { user } = await technician();
      await orgMember(user.id, [READ, EXECUTE]);
      const id = await queueAs(partnerContext(user.id));
      await getTestDb().delete(partnerUsers).where(eq(partnerUsers.userId, user.id));
      expect(await claim()).toEqual([id]);
    });

    it('also has a narrower role in the org: delivered while the partner role grants it, cancelled when neither does', async () => {
      const { user, role } = await technician();
      await orgMember(user.id, [READ]);
      const kept = await queueAs(partnerContext(user.id));
      expect(await claim()).toEqual([kept]);
      const lost = await queueAs(partnerContext(user.id));
      await revoke(role.id, EXECUTE);
      await expectRevoked(lost);
    });
  });

  describe('an organization user', () => {
    async function member() {
      const user = await newUser(org.id);
      await orgMember(user.id, [READ, EXECUTE]);
      return user;
    }
    const limitToSites = (userId: string, siteIds: string[]) =>
      getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, userId));

    it('is limited to another site after queueing: cancelled; to this one: delivered', async () => {
      const user = await member();
      const elsewhere = await createSite({ orgId: org.id });
      const lost = await queueAs(orgContext(user.id));
      await limitToSites(user.id, [elsewhere.id]);
      await expectRevoked(lost);
      const kept = await queueAs(orgContext(user.id));
      await limitToSites(user.id, [elsewhere.id, site.id]);
      expect(await claim()).toEqual([kept]);
    });

    it('still holds it in another org of the same partner: cancelled, that role does not reach this one', async () => {
      const user = await newUser(org.id);
      const role = await orgMember(user.id, [READ, EXECUTE]);
      const other = await createOrganization({ partnerId: partner.id });
      const elsewhere = await createRole({ scope: 'organization', orgId: other.id, partnerId: partner.id });
      await grantRolePermissions(elsewhere!.id, [EXECUTE]);
      await assignUserToOrganization(user.id, other.id, elsewhere!.id);
      const id = await queueAs(orgContext(user.id));
      await revoke(role.id, EXECUTE);
      await expectRevoked(id);
    });

    it('is re-checked on the permission the route asked for: a message sender needs no devices:execute', async () => {
      const user = await newUser(org.id);
      const role = await orgMember(user.id, [{ resource: 'endpoint_messages', action: 'send' }]);
      const kept = await queueAs(orgContext(user.id), { type: 'notify_user', payload: { title: 't', body: 'b' } });
      expect(await claim()).toEqual([kept]);
      const lost = await queueAs(orgContext(user.id), { type: 'notify_user', payload: { title: 't', body: 'b' } });
      await revoke(role.id, { resource: 'endpoint_messages', action: 'send' });
      await expectRevoked(lost);
    });
  });

  describe('disk scans', () => {
    const PATH = 'C:\\';
    const scanPayload = { path: PATH, scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 0 };
    /** What the scan route does: queue, then register the command as the volume's newest scan. */
    async function startScan(userId: string) {
      const id = await queueAs(partnerContext(userId), { type: 'filesystem_analysis', payload: scanPayload });
      await withDbAccessContext(partnerContext(userId), () => setFilesystemScanGeneration(deviceId, org.id, PATH, id));
      return id;
    }
    const finishScan = async (id: string, pendingDirs: Array<{ path: string; depth: number }> = []) => {
      // Real steps are minutes apart; the ordering guard compares created_at.
      const command = await stored(id);
      return withDbAccessContext(agentContext(), async () => handleFilesystemAnalysisCommandResult(
        command,
        { commandId: id, status: 'completed', stdout: JSON.stringify({ path: PATH, summary: { filesScanned: 1 }, checkpoint: { pendingDirs } }) } as never,
        org.id,
        await deviceAgentId(deviceId),
      ));
    };
    const scanState = async () =>
      (await getTestDb().select().from(deviceFilesystemScanState).where(eq(deviceFilesystemScanState.deviceId, deviceId)))[0]!;

    it('a cancelled scan no longer counts as the newest: the running scan of a colleague still delivers its result', async () => {
      const { user: colleague } = await technician();
      const { user, role } = await technician();
      const running = await startScan(colleague.id);
      expect(await claim()).toEqual([running]);
      const cancelled = await startScan(user.id);
      expect((await scanState()).scanGeneration).toBe(cancelled);
      await revoke(role.id, EXECUTE);
      await expectRevoked(cancelled);

      expect((await scanState()).scanGeneration).toBeNull();
      await finishScan(running);
      expect((await scanState()).lastAppliedCommandId).toBe(running);
    });

    it('a cancelled scan leaves a newer registration alone', async () => {
      const { user, role } = await technician();
      const { user: colleague } = await technician();
      const older = await startScan(user.id);
      const newest = await startScan(colleague.id);
      await revoke(role.id, EXECUTE);
      expect(await claim()).toEqual([newest]);
      expect((await stored(older)).status).toBe('cancelled');
      expect((await scanState()).scanGeneration).toBe(newest);
    });

    it('every step carries the requester of the first one, the session scope included', async () => {
      const { user } = await technician();
      await orgMember(user.id, [READ, EXECUTE]);
      let step = await startScan(user.id);
      const { authorizationSubject } = await stored(step);
      expect(authorizationSubject).toMatchObject({ userId: user.id, scope: 'partner' });
      for (const attempt of [1, 2]) {
        expect(await claim()).toEqual([step]);
        await getTestDb().update(deviceCommands).set({ status: 'completed' }).where(eq(deviceCommands.id, step));
        await finishScan(step, [{ path: 'C:\\deep', depth: 3 }]);
        const [next] = await getTestDb().select().from(deviceCommands)
          .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.status, 'pending')));
        expect(next!.payload).toMatchObject({ resumeAttempt: attempt });
        expect(next!.authorizationSubject).toEqual(authorizationSubject);
        step = next!.id;
      }
    });
  });

  it('a sensitive-data scan whose command expired undelivered is closed too', async () => {
    const { user } = await technician();
    const scans = await getTestDb().insert(sensitiveDataScans).values(['open', 'finished'].map((source) => ({
      orgId: org.id, deviceId, requestedBy: user.id, status: 'running', summary: { source },
    }))).returning();
    const byName = new Map(scans.map((s) => [(s.summary as { source: string }).source, s.id]));
    const ids: string[] = [];
    for (const scanId of byName.values()) {
      ids.push(await queueAs(partnerContext(user.id), { type: 'sensitive_data_scan', payload: { scanId } }));
    }
    await getTestDb().update(sensitiveDataScans).set({ status: 'completed' }).where(eq(sensitiveDataScans.id, byName.get('finished')!));
    await getTestDb().update(deviceCommands).set({ deliverBy: new Date(Date.now() - 60_000) }).where(eq(deviceCommands.deviceId, deviceId));
    await withSystemDbAccessContext(() => reapStaleDeviceCommands());

    for (const id of ids) expect((await stored(id)).status).toBe('failed');
    const scanRow = async (name: string) =>
      (await getTestDb().select().from(sensitiveDataScans).where(eq(sensitiveDataScans.id, byName.get(name)!)))[0]!;
    expect(await scanRow('open')).toMatchObject({
      status: 'failed', completedAt: expect.any(Date), summary: { source: 'open', dispatch: { error: expect.any(String) } },
    });
    expect(await scanRow('finished')).toMatchObject({ status: 'completed', summary: { source: 'finished' } });
  });

  it('answers the same question for a follow-up the server pushes itself, in the agent\'s context', async () => {
    const { user, role } = await technician();
    const { authorizationSubject } = await stored(await queueAs(partnerContext(user.id)));
    const ask = () => withDbAccessContext(agentContext(), () => capturedRequesterStillAuthorized(db, deviceId, authorizationSubject));
    expect(await ask()).toBe(true);
    await revoke(role.id, EXECUTE);
    expect(await ask()).toBe(false);
  });

  it('closes the sensitive-data scan the cancelled command was for: it held a scan slot as running', async () => {
    const { user, role } = await technician();
    // The database takes a scan command only for a scan that is running.
    const newScan = async () => (await getTestDb().insert(sensitiveDataScans).values({
      orgId: org.id, deviceId, requestedBy: user.id, status: 'running', summary: { source: 'manual', dispatch: { requestedAt: 'then' } },
    }).returning())[0]!.id;
    const open = await newScan();
    const finished = await newScan();
    const ids = [
      await queueAs(partnerContext(user.id), { type: 'sensitive_data_scan', payload: { scanId: open } }),
      await queueAs(partnerContext(user.id), { type: 'sensitive_data_scan', payload: { scanId: finished } }),
    ];
    await getTestDb().update(sensitiveDataScans).set({ status: 'completed' }).where(eq(sensitiveDataScans.id, finished));
    await revoke(role.id, EXECUTE);
    expect(await claim()).toEqual([]);
    for (const id of ids) expect((await stored(id)).status).toBe('cancelled');
    const scanRow = async (id: string) =>
      (await getTestDb().select().from(sensitiveDataScans).where(eq(sensitiveDataScans.id, id)))[0]!;
    expect(await scanRow(open)).toMatchObject({
      status: 'failed',
      completedAt: expect.any(Date),
      summary: { source: 'manual', dispatch: { requestedAt: 'then', error: expect.stringContaining('(authorization_revoked)') } },
    });
    // A scan that already has its result keeps it.
    const kept = await scanRow(finished);
    expect(kept.status).toBe('completed');
    expect(kept.summary).toEqual({ source: 'manual', dispatch: { requestedAt: 'then' } });
  });

  describe('a platform admin', () => {
    async function platformAdmin() {
      const home = await createPartner();
      const admin = await createUser({ partnerId: home.id, orgId: null, email: `admin-${randomUUID()}@example.com` });
      await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, admin.id));
      const id = await queueAs({ scope: 'system', orgId: null, accessibleOrgIds: null, userId: admin.id });
      expect((await stored(id)).authorizationSubject).toMatchObject({ userId: admin.id });
      return { admin, home, id };
    }

    it('with no membership anywhere: delivered on the flag', async () => {
      const { id } = await platformAdmin();
      expect(await claim()).toEqual([id]);
    });

    it('with a membership in another tenant: cancelled, since their session reaches only that one', async () => {
      const { admin, home, id } = await platformAdmin();
      const role = await createRole({ scope: 'partner', partnerId: home.id });
      await grantRolePermissions(role!.id, [EXECUTE]);
      await assignUserToPartner(admin.id, home.id, role!.id, 'all');
      await expectRevoked(id);
    });
  });

  describe('a row with no captured requester', () => {
    it.each([
      ['queued before the column existed', async (id: string) => {
        await getTestDb().update(deviceCommands).set({ authorizationSubject: null }).where(eq(deviceCommands.id, id));
      }, {}],
      ['queued with an AI origin alone', async () => undefined, { aiOrigin: { kind: 'ai_assistant' as const } }],
    ])('%s: decided by the other claim checks', async (_label, prepare, input) => {
      const { user, role } = await technician();
      const id = await queueAs(partnerContext(user.id), input);
      await prepare(id);
      expect((await stored(id)).authorizationSubject).toBeNull();
      await revoke(role.id, EXECUTE);
      expect(await claim()).toEqual([id]);
    });
  });

  it('a read failure leaves the row pending; the next claim answers it', async () => {
    const { user } = await technician();
    const id = await queueAs(partnerContext(user.id));
    const plain = await queueAs(partnerContext(user.id), { type: 'refresh_inventory', requesterSession: false });
    // A real SQL error inside the claim transaction: the role may not call the resolver.
    await getTestDb().execute(sql`REVOKE EXECUTE ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) FROM breeze_app`);
    try {
      expect(await claim()).toEqual([plain]);
      expect(await stored(id)).toMatchObject({ status: 'pending', result: null });
    } finally {
      await getTestDb().execute(sql`GRANT EXECUTE ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) TO breeze_app`);
    }
    expect(await claim()).toEqual([id]);
  });

  describe('cost of a claim', () => {
    async function measuredClaim() {
      recorder.statements = [];
      recorder.recording = true;
      try {
        const claimed = await claim();
        return { claimed, statements: [...recorder.statements] };
      } finally {
        recorder.recording = false;
      }
    }
    const resolverCalls = (s: string[]) => s.filter((q) => q.includes('breeze_command_requester_memberships')).length;
    /** Work after an earlier claim can open a context of its own while this one is recorded. */
    const STRAY = 3;

    it('no captured requester: no extra statement; one or eight: one read', async () => {
      const { user } = await technician();
      const { user: second } = await technician();

      await queueAs(partnerContext(user.id), { requesterSession: false });
      const none = await measuredClaim();
      expect(none.claimed).toHaveLength(1);
      expect(resolverCalls(none.statements)).toBe(0);
      // Same requester-active read, same claim: a row that names no requester at
      // all costs that read's savepoint less, and nothing else differs.
      await getTestDb().update(deviceCommands).set({ status: 'completed' }).where(eq(deviceCommands.deviceId, deviceId));
      await queueAs({ scope: 'system', orgId: null, accessibleOrgIds: null }, { userId: undefined });
      const anonymous = await measuredClaim();
      const requesterRead = none.statements.filter((q) => q.includes('breeze_command_requester_is_active')).length;
      expect(requesterRead).toBe(1);
      expect(none.statements.length - anonymous.statements.length).toBeLessThanOrEqual(3 + STRAY);
      await getTestDb().update(deviceCommands).set({ status: 'completed' }).where(eq(deviceCommands.deviceId, deviceId));

      await queueAs(partnerContext(user.id));
      const one = await measuredClaim();
      expect(one.claimed).toHaveLength(1);
      expect(resolverCalls(one.statements)).toBe(1);
      // The read and its savepoint (3), and nothing else of this claim.
      expect(one.statements.length - none.statements.length).toBeLessThanOrEqual(3 + STRAY);

      for (let i = 0; i < 8; i++) await queueAs(partnerContext(i % 2 ? user.id : second.id));
      const eight = await measuredClaim();
      expect(eight.claimed).toHaveLength(8);
      expect(resolverCalls(eight.statements)).toBe(1);
    });
  });

  describe('breeze_command_requester_memberships', () => {
    type Answer = Record<string, { platformAdmin: boolean; memberships: Array<{ scope: string; allowedOrgIds: string[] | null; permissions: Array<{ resource: string; action: string }> }> }>;
    async function ask(ctx: DbAccessContext, ids: string[], orgId = org.id): Promise<Answer | null> {
      return withDbAccessContext(ctx, async () => {
        const rows = (await db.execute(
          sql`SELECT public.breeze_command_requester_memberships(${`{${ids.join(',')}}`}::uuid[], ${orgId}::uuid) AS r, current_setting('breeze.scope', true) AS scope`,
        )) as unknown as Array<{ r: Answer | null; scope: string }>;
        const [after] = (await db.execute(sql`SELECT current_setting('breeze.scope', true) AS scope`)) as unknown as Array<{ scope: string }>;
        // The in-body elevation must not outlive the call.
        expect(after!.scope).toBe(ctx.scope);
        return rows[0]!.r;
      });
    }
    const grantKeys = (g: Array<{ resource: string; action: string }>) => g.map((p) => `${p.resource}:${p.action}`).sort();

    it('does not answer for an org the caller cannot access', async () => {
      const { user } = await technician();
      const other = await createOrganization({ partnerId: partner.id });
      expect(await ask(agentContext(), [user.id], other.id)).toBeNull();
      expect(await ask(agentContext(), [user.id])).toHaveProperty(user.id);
    });

    it('leaves out a user of another partner, and never names the user\'s other orgs', async () => {
      const elsewhere = await createPartner();
      const stranger = await createUser({ partnerId: elsewhere.id, orgId: null, email: `x-${randomUUID()}@example.com`, withMembership: true });
      const { user } = await technician();
      const other = await createOrganization({ partnerId: partner.id });
      await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [other.id, org.id] }).where(eq(partnerUsers.userId, user.id));
      const answer = await ask(agentContext(), [user.id, stranger.id, randomUUID()]);
      expect(Object.keys(answer!)).toEqual([user.id]);
      expect(answer![user.id]!.memberships[0]!.allowedOrgIds).toEqual([org.id]);
      expect(await ask(agentContext(), [randomUUID()])).toEqual({});
    });

    it('grants exactly what a request grants for an inherited role: tenant rules, cycles and depth included', async () => {
      const elsewhere = await createPartner();
      const child = (over: Record<string, unknown> = {}) =>
        getTestDb().insert(roles).values({ name: `r-${randomUUID()}`, scope: 'partner', partnerId: partner.id, ...over }).returning().then((r) => r[0]!);
      const setParent = (id: string, parentRoleId: string) => getTestDb().update(roles).set({ parentRoleId }).where(eq(roles.id, id));
      const grant = (n: string) => ({ resource: `r${n}`, action: 'x' });

      // child -> own parent -> built-in template
      const template = await child({ partnerId: null, isSystem: true });
      const parent = await child({ parentRoleId: template.id });
      const inheriting = await child({ parentRoleId: parent.id });
      await grantRolePermissions(template.id, [EXECUTE]);
      await grantRolePermissions(parent.id, [READ]);
      // another partner's role, and an organization-scope role, must not be followed
      const foreign = await child({ partnerId: elsewhere.id });
      await grantRolePermissions(foreign.id, [EXECUTE]);
      const viaForeign = await child({ parentRoleId: foreign.id });
      const orgRole = await child({ scope: 'organization', partnerId: null, orgId: org.id });
      await grantRolePermissions(orgRole.id, [EXECUTE]);
      const viaOrgRole = await child({ parentRoleId: orgRole.id });
      // a cycle
      const a = await child();
      const b = await child({ parentRoleId: a.id });
      await setParent(a.id, b.id);
      await grantRolePermissions(a.id, [grant('a')]);
      await grantRolePermissions(b.id, [grant('b')]);
      // a chain longer than the limit
      const chain = [await child()];
      for (let i = 0; i <= MAX_ROLE_INHERITANCE_DEPTH + 1; i++) chain.push(await child({ parentRoleId: chain[i]!.id }));
      for (const [i, r] of chain.entries()) await grantRolePermissions(r.id, [grant(`c${i}`)]);

      const cases: Array<[string, string, string[] | null]> = [
        ['inheriting', inheriting.id, ['devices:execute', 'devices:read']],
        ['viaForeign', viaForeign.id, []],
        ['viaOrgRole', viaOrgRole.id, []],
        ['cycle', a.id, ['ra:x', 'rb:x']],
        ['chain', chain.at(-1)!.id, null],
      ];
      for (const [label, roleId, expected] of cases) {
        const user = await newUser();
        await assignUserToPartner(user.id, partner.id, roleId, 'all');
        const sqlGrants = grantKeys((await ask(agentContext(), [user.id]))![user.id]!.memberships[0]!.permissions);
        const requestGrants = grantKeys(await withSystemDbAccessContext(() => getRolePermissionGrants(roleId)));
        expect(sqlGrants, label).toEqual(requestGrants);
        if (expected) expect(sqlGrants, label).toEqual(expected);
        else expect(sqlGrants).toHaveLength(MAX_ROLE_INHERITANCE_DEPTH + 1);
      }

      // End to end: a technician who holds devices:execute only through the parent.
      const user = await newUser();
      await assignUserToPartner(user.id, partner.id, inheriting.id, 'all');
      const id = await queueAs(partnerContext(user.id));
      expect(await claim()).toEqual([id]);
    });

    it('is pinned in the catalog: SECURITY DEFINER, fixed search_path, in-body elevation, EXECUTE only for breeze_app', async () => {
      const rows = (await getTestDb().execute(sql`
        SELECT p.prosecdef, p.proconfig, pg_get_functiondef(p.oid) AS def,
               has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app_exec,
               EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                        WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'breeze_command_requester_memberships'
      `)) as unknown as Array<{ prosecdef: boolean; proconfig: string[]; def: string; app_exec: boolean; public_exec: boolean }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ prosecdef: true, proconfig: ['search_path=pg_catalog, public'], app_exec: true, public_exec: false });
      expect(rows[0]!.def).toContain("set_config('breeze.scope', 'system', true)");
      expect(rows[0]!.def).toContain("set_config('breeze.scope', COALESCE(_prev_scope, ''), true)");
    });
  });
});
