import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices, scriptExecutions, scripts, users } from '../../db/schema';
import { buildOrgAccessClosures, withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { queueCommandForExecution } from '../../services/commandQueue';
import { PERMISSIONS } from '../../services/permissions';
import { dispatchScriptToDevice } from '../../services/scriptDispatch';
import { executeScriptOnDevices } from '../../services/scriptExecution';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole, createSite,
  createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

/**
 * #13624 — a script run requested by an account that the DELIVERY check
 * (`scriptCommandRevalidation.ts`, on the authority `loadRequesterScriptPermissions`
 * reads) would refuse is refused at ADMISSION, before any command or
 * execution row exists. The motivating account is a platform admin with no
 * partner or organization membership: system scope admits the request, and
 * delivery cancels it as `scope_changed`.
 *
 * Real Postgres, the code under test connecting as `breeze_app`: the resolver,
 * RLS and every row write are real. The device is offline so no delivery is
 * attempted — what is asserted is purely which rows admission writes.
 */
const runDb = it.runIf(!!process.env.DATABASE_URL);

type Seed = Awaited<ReturnType<typeof seed>>;

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId: org.id,
      siteId: site!.id,
      agentId: randomUUID(),
      hostname: `req-auth-${randomUUID().slice(0, 8)}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'offline',
      enrolledAt: new Date(),
    })
    .returning();
  const [script] = await getTestDb().insert(scripts).values({
    orgId: org.id,
    name: `req-auth-${randomUUID().slice(0, 8)}`,
    language: 'powershell',
    osTypes: ['windows'],
    content: 'Get-Date',
  } as typeof scripts.$inferInsert).returning();
  return { partnerId: partner.id, orgId: org.id, device: device!, scriptId: script!.id };
}

async function platformAdmin(partnerId: string): Promise<string> {
  const user = await createUser({ partnerId, email: `pa-${randomUUID()}@example.test` });
  await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  return user.id;
}

async function partnerMember(partnerId: string, userId?: string): Promise<string> {
  const id = userId ?? (await createUser({ partnerId, email: `pm-${randomUUID()}@example.test` })).id;
  const role = await withSystemDbAccessContext(() => createRole({ scope: 'partner', partnerId }));
  await withSystemDbAccessContext(() => grantRolePermissions(role.id, [PERMISSIONS.SCRIPTS_EXECUTE]));
  await withSystemDbAccessContext(() => assignUserToPartner(id, partnerId, role.id, 'all'));
  return id;
}

async function orgMember(partnerId: string, orgId: string): Promise<string> {
  const user = await createUser({ partnerId, orgId, email: `om-${randomUUID()}@example.test` });
  const role = await withSystemDbAccessContext(() => createRole({ scope: 'organization', orgId }));
  await withSystemDbAccessContext(() => grantRolePermissions(role.id, [PERMISSIONS.SCRIPTS_EXECUTE]));
  await withSystemDbAccessContext(() => assignUserToOrganization(user.id, orgId, role.id));
  return user.id;
}

function auth(userId: string, scope: 'system' | 'partner' | 'organization', s: Seed): AuthContext {
  const accessibleOrgIds = scope === 'system' ? null : [s.orgId];
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(accessibleOrgIds);
  const partnerId = scope === 'system' ? null : s.partnerId;
  const orgId = scope === 'organization' ? s.orgId : null;
  return {
    principal: { kind: 'user_session' },
    user: { id: userId, email: `${userId}@example.test`, name: 'Test User', isPlatformAdmin: scope === 'system' },
    token: { sub: userId, email: `${userId}@example.test`, roleId: null, orgId, partnerId, scope, type: 'access', mfa: true },
    partnerId,
    orgId,
    scope,
    accessibleOrgIds,
    orgCondition,
    canAccessOrg,
  } as unknown as AuthContext;
}

function run(a: AuthContext, s: Seed) {
  return executeScriptOnDevices({
    scriptId: s.scriptId,
    deviceIds: [s.device.id],
    auth: a,
    runInDbContext: (fn) => withAuthDbAccessContext(a, fn),
  });
}

async function rowsFor(deviceId: string) {
  const commands = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)
    .where(eq(deviceCommands.deviceId, deviceId));
  const executions = await getTestDb().select({ id: scriptExecutions.id }).from(scriptExecutions)
    .where(eq(scriptExecutions.deviceId, deviceId));
  return { commands: commands.length, executions: executions.length };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('script run admission applies the delivery-time requester authority rule (#13624)', () => {
  runDb('refuses a platform admin with no membership up front: 403, no command, no execution', async () => {
    const s = await seed();
    const adminId = await platformAdmin(s.partnerId);

    const result = await run(auth(adminId, 'system', s), s);

    expect(result).toMatchObject({ ok: false, status: 403, code: 'REQUESTER_NO_SCRIPT_AUTHORITY' });
    expect(await rowsFor(s.device.id)).toEqual({ commands: 0, executions: 0 });
  });

  runDb('admits a platform admin who is a member of the device\'s partner', async () => {
    const s = await seed();
    const adminId = await partnerMember(s.partnerId, await platformAdmin(s.partnerId));

    const result = await run(auth(adminId, 'system', s), s);

    expect(result.ok && result.admission.status).toBe('queued');
    expect(await rowsFor(s.device.id)).toEqual({ commands: 1, executions: 1 });
  });

  runDb('admits an ordinary partner admin', async () => {
    const s = await seed();
    const userId = await partnerMember(s.partnerId);

    const result = await run(auth(userId, 'partner', s), s);

    expect(result.ok && result.admission.status).toBe('queued');
    expect(await rowsFor(s.device.id)).toEqual({ commands: 1, executions: 1 });
  });

  runDb('admits an organization user', async () => {
    const s = await seed();
    const userId = await orgMember(s.partnerId, s.orgId);

    const result = await run(auth(userId, 'organization', s), s);

    expect(result.ok && result.admission.status).toBe('queued');
    expect(await rowsFor(s.device.id)).toEqual({ commands: 1, executions: 1 });
  });

  runDb('the dispatch core refuses the same requester with no rows, and still runs a requester-less (automation) dispatch', async () => {
    const s = await seed();
    const adminId = await platformAdmin(s.partnerId);
    const [script] = await getTestDb().select().from(scripts).where(eq(scripts.id, s.scriptId));

    const refused = await withSystemDbAccessContext(() => dispatchScriptToDevice({
      device: s.device, source: { kind: 'saved', script: script! },
      triggerType: 'automation', triggeredBy: adminId, createdBy: adminId,
    }));
    expect(refused).toMatchObject({ ok: false, code: 'requester_no_authority' });
    expect(await rowsFor(s.device.id)).toEqual({ commands: 0, executions: 0 });

    const automation = await withSystemDbAccessContext(() => dispatchScriptToDevice({
      device: s.device, source: { kind: 'saved', script: script! },
      triggerType: 'automation', triggeredBy: null, createdBy: null,
    }));
    expect(automation.ok).toBe(true);
    expect(await rowsFor(s.device.id)).toEqual({ commands: 1, executions: 1 });
  });

  runDb('the executeCommand door (fleet remediation script runs) refuses the same requester without writing a command', async () => {
    const s = await seed();
    const adminId = await platformAdmin(s.partnerId);

    const result = await withSystemDbAccessContext(() => queueCommandForExecution(
      s.device.id, 'script', { language: 'powershell', content: 'Get-Date' },
      { userId: adminId, expectedOrgId: s.orgId },
    ));

    expect(result.command).toBeUndefined();
    expect(result.error).toMatch(/no partner or organization membership/);
    expect(await rowsFor(s.device.id)).toEqual({ commands: 0, executions: 0 });
  });
});

