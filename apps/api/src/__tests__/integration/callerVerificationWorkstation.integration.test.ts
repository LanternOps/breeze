/**
 * Caller verification workstation tier (#6354 W02) — live-DB suite.
 *
 * Proves against real Postgres + Redis what mocks cannot: the command and
 * verification commit or roll back together inside `start`; delivery only
 * pushes the pre-created command and a retry never mints another; the shared
 * result handler applies a decision once under any ambient context, refuses
 * a command it cannot tie to the device's org, and binds the agent-reported
 * principal only after a verified match; a late "not me" survives a terminal
 * command and is repaired by reconciliation; device suggestions keep mixed
 * per-device readiness and never cross org or site reach. Only the socket
 * transport (`dispatchCommandToAgent`) is mocked.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createOrganization, createSite, createUser, setupTestEnvironment } from './db-utils';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { contacts } from '../../db/schema/contacts';
import { auditLogs } from '../../db/schema/audit';
import { devices, deviceCommands, m365Connections } from '../../db/schema';
import { callerVerifications as v, callerVerificationSubjectBindings as b } from '../../db/schema/callerVerification';
import * as service from '../../services/callerVerification/service';
import { recordWorkstationCapabilities } from '../../services/callerVerification/workstationCapabilities';
import { deliverWorkstation } from '../../services/callerVerification/deliverers/workstation';
import { handleCallerVerifyResult, persistCallerNotMeReceipt } from '../../services/callerVerification/workstationResult';
import { syncDirectory } from '../../services/callerVerification/directory';
import { finishBindingMerge } from '../../services/callerVerification/merge';
import { deviceSuggestions } from '../../services/callerVerification/deviceSuggestions';
import { reconcileCallerVerifications } from '../../jobs/callerVerificationReconciliation';
import { publishCallerVerificationEffects } from '../../jobs/callerVerificationPublisher';
import { createAgentCommandRelayWorker } from '../../jobs/agentCommandRelayWorker';
import * as agentWs from '../../routes/agentWs';
import { setAgentPresence } from '../../services/agentPresence';
import { acquireRelayShard } from '../../services/agentCommandRelayShard';
import { callerVerificationPorts } from '../../services/callerVerification/ports';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { getRedis } from '../../services/redis';
import type { CallerVerificationActor } from '../../services/callerVerification/types';

const dispatch = vi.hoisted(() => vi.fn());
vi.mock('../../services/agentCommandRelay', async (orig) => ({
  ...await orig<typeof import('../../services/agentCommandRelay')>(),
  dispatchCommandToAgent: dispatch,
}));

const directoryRead = vi.hoisted(() => vi.fn());
vi.mock('../../services/m365ControlPlane/readActionService', () => ({ executeM365ReadAction: directoryRead }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn, 'callerVerification.workstation.integration');

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(opts: { partnerId?: string; upn?: string } = {}) {
  // A real partner member (role + membership): the claim-time eligibility
  // check cancels commands whose requester is not an active member.
  let partnerId: string, org: { id: string }, site: { id: string }, user: { id: string };
  if (opts.partnerId) {
    partnerId = opts.partnerId;
    org = (await createOrganization({ partnerId }))!;
    site = (await createSite({ orgId: org.id }))!;
    user = (await createUser({ partnerId, email: `cvw-${randomUUID()}@example.com`, status: 'active' }))!;
  } else {
    const env = await setupTestEnvironment({ scope: 'partner' });
    partnerId = env.partner.id; org = env.organization; site = env.site; user = env.user;
  }
  const otherSite = (await createSite({ orgId: org.id }))!;
  const actor: CallerVerificationActor = {
    userId: user.id, partnerId, scope: 'partner', accessibleOrgIds: [org.id], allowedSiteIds: null, displayName: 'Sam Tech',
  };
  const context = { scope: 'partner' as const, orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partnerId], currentPartnerId: partnerId, userId: user.id };
  const orgContext = { scope: 'organization' as const, orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], currentPartnerId: partnerId, userId: user.id };
  const upn = opts.upn ?? `alex-${randomUUID().slice(0, 8)}@example.com`;
  const data = await sys(async () => {
    const [contact] = await db.insert(contacts).values({ orgId: org.id, siteId: site.id, name: 'Alex', email: upn }).returning();
    const [binding] = await db.insert(b).values({
      orgId: org.id, contactId: contact!.id, entraTenantId: randomUUID(), entraOid: randomUUID(), upnSnapshot: upn, source: 'directory_sync',
    }).returning();
    const [device] = await db.insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: randomUUID(), hostname: 'ready-pc', osType: 'windows', osVersion: '11',
      architecture: 'x86_64', agentVersion: 'test', lastUser: 'alex', status: 'online',
    }).returning();
    return { contact: contact!, binding: binding!, device: device! };
  });
  await recordWorkstationCapabilities(org.id, data.device.id, { callerVerify: true, usernames: ['alex'] });
  return { partnerId, org, site, otherSite, user, actor, context, orgContext, upn, ...data };
}

const startInput = (f: Fixture, over: Partial<Parameters<typeof service.start>[1]> = {}) => ({
  orgId: f.org.id, contactId: f.contact.id, method: 'workstation' as const, actionScope: 'any' as const,
  deviceId: f.device.id, username: 'alex', ...over,
});

async function loaded(id: string) {
  return sys(async () => {
    const [row] = await db.select().from(v).where(eq(v.id, id));
    const [command] = row?.agentCommandId ? await db.select().from(deviceCommands).where(eq(deviceCommands.id, row.agentCommandId)) : [];
    return { row: row!, command };
  });
}

function resultParams(f: Fixture, command: typeof deviceCommands.$inferSelect, stdout: string) {
  return { agentId: f.device.agentId!, command, commandId: command.id, resolvedDeviceId: f.device.id, result: { status: 'completed' as const }, stdout };
}

beforeEach(() => {
  process.env.CALLER_VERIFICATION_ENABLED = 'true';
  // The workstation tier is dark by default; this suite exercises it.
  process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED = 'true';
  dispatch.mockReset().mockResolvedValue({ status: 'sent', via: 'local' });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete process.env.CALLER_VERIFICATION_ENABLED;
  delete process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED;
});

it('start commits the verification and its caller_verify command together, or neither', async () => {
  const f = await fixture();
  let rolledBackId = '';
  await expect(withDbAccessContext(f.context, async () => {
    const view = await service.start(f.actor, startInput(f));
    rolledBackId = view.id;
    const [row] = await db.select().from(v).where(eq(v.id, view.id));
    expect(row!.agentCommandId).toBeTruthy();
    throw new Error('rollback-control');
  })).rejects.toThrow('rollback-control');
  expect(rolledBackId).not.toBe('');
  await sys(async () => {
    expect(await db.select().from(v).where(eq(v.id, rolledBackId))).toHaveLength(0);
    expect(await db.select().from(deviceCommands).where(eq(deviceCommands.deviceId, f.device.id))).toHaveLength(0);
  });

  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  expect(view).toMatchObject({ status: 'pending', method: 'workstation', tier: 1, deviceHostname: 'ready-pc', osUsername: 'alex' });
  const { row, command } = await loaded(view.id);
  expect(command).toMatchObject({ type: 'caller_verify', status: 'pending', targetRole: 'agent', submittedOrgId: f.org.id, createdBy: f.user.id });
  expect(command!.deliverBy!.getTime()).toBe(row.expiresAt.getTime());
  const payload = command!.payload as Record<string, any>;
  expect(payload).toMatchObject({ verificationId: view.id, username: 'alex', technicianName: 'Sam Tech', reverseCode: row.reverseCode });
  expect([...payload.choices].sort()).toEqual([row.matchValue, ...row.decoyValues].sort());
  expect(row.challengeChoices).toEqual(payload.choices);
});

it('delivery pushes only the pre-created command; a retry after an infrastructure error re-uses it', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { command } = await loaded(view.id);

  dispatch.mockResolvedValueOnce({ status: 'infrastructure_error', message: 'relay down' });
  await expect(deliverWorkstation(view.id)).rejects.toThrow('relay down');
  expect((await loaded(view.id)).command!.status).toBe('pending'); // claim released

  await deliverWorkstation(view.id);
  expect(dispatch).toHaveBeenLastCalledWith(f.device.agentId, expect.objectContaining({ id: command!.id, type: 'caller_verify' }), { recordUnder: undefined });
  expect((await loaded(view.id)).command!.status).toBe('sent');
  await sys(async () => {
    expect(await db.select().from(deviceCommands).where(eq(deviceCommands.deviceId, f.device.id))).toHaveLength(1);
  });
  // Already claimed: a further publisher pass pushes nothing.
  dispatch.mockClear();
  await deliverWorkstation(view.id);
  expect(dispatch).not.toHaveBeenCalled();
});

it('applies a duplicated approval once, binds the agent principal only after the verified match, and keeps it tier 1', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { row, command } = await loaded(view.id);
  const stdout = JSON.stringify({ delivered: true, choice: row.matchValue, principal: { sid: 'S-1-5-21-1000-2000-3000-1001', username: 'alex', upn: f.upn } });
  // Same leaf handler, the two transports' contexts: HTTP's org request tx and WS's org finalize context.
  await withDbAccessContext(f.orgContext, () => handleCallerVerifyResult(resultParams(f, command!, stdout)));
  await withDbAccessContext(f.orgContext, () => handleCallerVerifyResult(resultParams(f, command!, stdout)));
  const after = await loaded(view.id);
  expect(after.row).toMatchObject({ status: 'verified', tier: 1, tierReason: 'unbound_principal', osPrincipalObserved: 'S-1-5-21-1000-2000-3000-1001' });
  await sys(async () => {
    const [binding] = await db.select().from(b).where(eq(b.id, f.binding.id));
    expect(binding).toMatchObject({ osPrincipal: 'S-1-5-21-1000-2000-3000-1001', osUsername: 'alex', source: 'observed_login' });
    const verifiedAudits = await db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, view.id), eq(auditLogs.action, 'caller_verification.verified')));
    expect(verifiedAudits).toHaveLength(1);
    // The first binding names the device whose workstation answered, and what it bound.
    const observed = await db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, f.binding.id), eq(auditLogs.action, 'caller_verification.binding_observed')));
    expect(observed).toHaveLength(1);
    expect(observed[0]!).toMatchObject({
      actorType: 'agent', actorId: f.device.id,
      details: { deviceId: f.device.id, hostname: f.device.hostname, osPrincipal: 'S-1-5-21-1000-2000-3000-1001', osUsername: 'alex' },
    });
  });

  // The next challenge answered by that same principal is bound: tier 3.
  const second = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const next = await loaded(second.id);
  await withDbAccessContext(f.orgContext, () => handleCallerVerifyResult(resultParams(f, next.command!, JSON.stringify({
    delivered: true, choice: next.row.matchValue, principal: { sid: 'S-1-5-21-1000-2000-3000-1001', username: 'alex', upn: f.upn },
  }))));
  expect((await loaded(second.id)).row).toMatchObject({ status: 'verified', tier: 3, tierReason: 'bound_principal' });
});

it('a wrong number never binds and a handler rollback leaves the verification pending', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { row, command } = await loaded(view.id);
  const decoy = row.decoyValues[0]!;
  // A principal that WOULD bind (SID + matching directory UPN) if observed.
  const principal = { sid: 'S-1-5-21-1000-2000-3000-1002', username: 'alex', upn: f.upn };

  await expect(withDbAccessContext(f.orgContext, async () => {
    await handleCallerVerifyResult(resultParams(f, command!, JSON.stringify({ delivered: true, choice: row.matchValue, principal })));
    throw new Error('transport persistence failed');
  })).rejects.toThrow('transport persistence failed');
  expect((await loaded(view.id)).row).toMatchObject({ status: 'pending', decidedAt: null, osPrincipalObserved: null });

  await withDbAccessContext(f.orgContext, () => handleCallerVerifyResult(resultParams(f, command!, JSON.stringify({ delivered: true, choice: decoy, principal }))));
  expect((await loaded(view.id)).row).toMatchObject({ status: 'wrong_choice', osPrincipalObserved: 'S-1-5-21-1000-2000-3000-1002' });
  await sys(async () => {
    expect((await db.select().from(b).where(eq(b.id, f.binding.id)))[0]!.osPrincipal).toBeNull();
  });
});

it('ignores a result it cannot tie to the device and org that own the verification', async () => {
  const f = await fixture();
  const other = await fixture({ partnerId: f.partnerId });
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { row, command } = await loaded(view.id);
  const stdout = JSON.stringify({ delivered: true, choice: row.matchValue, principal: { uid: 501, username: 'alex' } });
  // Another org's device reporting this command id.
  await sys(() => handleCallerVerifyResult({ ...resultParams(f, command!, stdout), resolvedDeviceId: other.device.id }));
  expect((await loaded(view.id)).row.status).toBe('pending');
  // Another org's context cannot see the verification at all.
  await withDbAccessContext(other.orgContext, () => handleCallerVerifyResult(resultParams(f, command!, stdout)));
  expect((await loaded(view.id)).row.status).toBe('pending');
  // A receipt for a command on a different device is refused.
  expect(await sys(() => persistCallerNotMeReceipt({ commandId: command!.id, deviceId: other.device.id, result: { delivered: true, choice: 'not_me' } }))).toBe(false);
});

it('a late "not me" survives a terminal command and reconciliation applies it once', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { row, command } = await loaded(view.id);
  const stdout = JSON.stringify({ delivered: true, choice: row.matchValue, principal: { uid: 501, username: 'alex' } });
  await sys(async () => {
    await db.update(deviceCommands).set({ status: 'completed', completedAt: new Date(), result: { status: 'completed', stdout } }).where(eq(deviceCommands.id, command!.id));
  });
  await withDbAccessContext(f.orgContext, () => handleCallerVerifyResult(resultParams(f, command!, stdout)));
  expect((await loaded(view.id)).row.status).toBe('verified');

  // Simulated crash: the receipt commits, the decision never runs.
  expect(await sys(() => persistCallerNotMeReceipt({ commandId: command!.id, deviceId: f.device.id, result: { delivered: true, choice: 'not_me' } }))).toBe(true);
  const stored = (await loaded(view.id)).command!;
  expect(stored.status).toBe('completed'); // never reopened
  expect(stored.result).toMatchObject({ status: 'completed', stdout, callerVerificationNotMe: true });

  await reconcileCallerVerifications();
  await reconcileCallerVerifications();
  expect((await loaded(view.id)).row.status).toBe('rejected_by_user');
  await sys(async () => {
    const audits = await db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, view.id), eq(auditLogs.action, 'caller_verification.rejected')));
    expect(audits).toHaveLength(1);
  });
});

it.each([
  ['a cancelled command', { status: 'cancelled', result: { reason: 'org_moved' } }, 'undeliverable'],
  ['a terminal number result', 'match', 'verified'],
  ['an agent with no console user', { status: 'completed', result: { status: 'completed', stdout: JSON.stringify({ delivered: false, error: 'no_session_for_user' }) } }, 'undeliverable'],
] as const)('reconciles a pending verification after %s', async (_label, shape, expected) => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { row, command } = await loaded(view.id);
  const set = shape === 'match'
    ? { status: 'completed' as const, result: { status: 'completed', stdout: JSON.stringify({ delivered: true, choice: row.matchValue, principal: { uid: 501, username: 'alex' } }) } }
    : shape;
  await sys(async () => { await db.update(deviceCommands).set(set as never).where(eq(deviceCommands.id, command!.id)); });
  await reconcileCallerVerifications();
  const after = (await loaded(view.id)).row;
  expect(after.status).toBe(expected);
  if (_label === 'an agent with no console user') expect(after.reason).toBe('no_session_for_user');
});

it('keeps mixed per-device readiness, aggregates it for the contact and refuses a selected outdated helper', async () => {
  const f = await fixture();
  const old = await sys(async () => {
    const [d] = await db.insert(devices).values({
      orgId: f.org.id, siteId: f.site.id, agentId: randomUUID(), hostname: 'old-pc', osType: 'windows', osVersion: '10',
      architecture: 'x86_64', agentVersion: 'old', lastUser: 'alex', status: 'online',
    }).returning();
    return d!;
  });
  await recordWorkstationCapabilities(f.org.id, old.id, undefined); // an old agent sends nothing
  await withDbAccessContext(f.context, async () => {
    const rows = await deviceSuggestions(f.actor, f.org.id, f.contact.id);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: f.device.id, username: 'alex', available: true }),
      expect.objectContaining({ deviceId: old.id, username: 'alex', available: false, unavailableReason: 'helper_outdated' }),
    ]));
    const methods = await service.methodsForContact(f.actor, f.org.id, f.contact.id, 'any');
    expect(methods.find((m) => m.method === 'workstation')).toMatchObject({ available: true, tier: 1 });
  });
  await expect(withDbAccessContext(f.context, () => service.start(f.actor, startInput(f, { deviceId: old.id })))).rejects.toMatchObject({ code: 'helper_outdated' });
  await expect(withDbAccessContext(f.context, () => service.start(f.actor, startInput(f, { username: 'mallory' })))).rejects.toMatchObject({ code: 'helper_outdated' });
  await sys(async () => {
    expect(await db.select().from(v).where(eq(v.workstationDeviceRef, old.id))).toHaveLength(0);
    expect(await db.select().from(deviceCommands).where(eq(deviceCommands.deviceId, old.id))).toHaveLength(0);
  });

  // Telemetry clears: the aggregate follows.
  await recordWorkstationCapabilities(f.org.id, f.device.id, { callerVerify: false, usernames: [] });
  await withDbAccessContext(f.context, async () => {
    const methods = await service.methodsForContact(f.actor, f.org.id, f.contact.id, 'any');
    expect(methods.find((m) => m.method === 'workstation')).toMatchObject({ available: false, unavailableReason: 'helper_outdated' });
  });
});

it('suggestions never cross org or site reach', async () => {
  const a = await fixture();
  const other = await fixture({ partnerId: a.partnerId });
  await withDbAccessContext(a.context, async () => {
    await expect(deviceSuggestions(a.actor, other.org.id, other.contact.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(deviceSuggestions({ ...a.actor, allowedSiteIds: [a.otherSite.id] }, a.org.id, a.contact.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await deviceSuggestions(a.actor, a.org.id, a.contact.id)).toEqual([
      expect.objectContaining({ deviceId: a.device.id, available: true }),
    ]);
  });
});

it('a matching number after expiry never verifies or binds, on any path', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { row, command } = await loaded(view.id);
  const stdout = JSON.stringify({ delivered: true, choice: row.matchValue, principal: { sid: 'S-1-5-21-1000-2000-3000-1003', username: 'alex', upn: f.upn } });
  await sys(async () => { await db.update(v).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(v.id, view.id)); });
  await withDbAccessContext(f.orgContext, () => handleCallerVerifyResult(resultParams(f, command!, stdout)));
  expect((await loaded(view.id)).row.status).toBe('expired');
  await sys(async () => {
    await db.update(deviceCommands).set({ status: 'completed', result: { status: 'completed', stdout } }).where(eq(deviceCommands.id, command!.id));
  });
  await reconcileCallerVerifications();
  expect((await loaded(view.id)).row.status).toBe('expired');
  await sys(async () => {
    expect((await db.select().from(b).where(eq(b.id, f.binding.id)))[0]!.osPrincipal).toBeNull();
  });
});

it.each(['expired', 'undeliverable', 'cancelled'] as const)('a late "not me" after the row settled as %s still rejects, once', async (settled) => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { command } = await loaded(view.id);
  await sys(async () => {
    await db.update(v).set({ status: settled, decidedAt: new Date() }).where(eq(v.id, view.id));
    await db.update(deviceCommands).set({ status: 'failed', completedAt: new Date(), result: { status: 'failed' } }).where(eq(deviceCommands.id, command!.id));
  });
  // What the Go agent really sends: stdout JSON.
  const stdout = JSON.stringify({ delivered: true, choice: 'not_me' });
  expect(await sys(() => persistCallerNotMeReceipt({ commandId: command!.id, deviceId: f.device.id, stdout }))).toBe(true);
  await reconcileCallerVerifications();
  await reconcileCallerVerifications();
  expect((await loaded(view.id)).row.status).toBe('rejected_by_user');
  await sys(async () => {
    const audits = await db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, view.id), eq(auditLogs.action, 'caller_verification.rejected')));
    expect(audits).toHaveLength(1);
  });
});

it('reconciliation leaves a prompt that is still in flight alone', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  const { command } = await loaded(view.id);
  await sys(async () => { await db.update(deviceCommands).set({ status: 'sent', executedAt: new Date() }).where(eq(deviceCommands.id, command!.id)); });
  await reconcileCallerVerifications();
  const after = await loaded(view.id);
  expect(after.row.status).toBe('pending');
  expect(after.command!.status).toBe('sent');
});

it('cancelling withdraws a command no agent has claimed yet', async () => {
  const f = await fixture();
  const view = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  await withDbAccessContext(f.context, () => service.cancel(f.actor, f.org.id, view.id));
  const after = await loaded(view.id);
  expect(after.row.status).toBe('cancelled');
  expect(after.command).toMatchObject({ status: 'cancelled', result: { reason: 'caller_verification_cancelled' } });
  dispatch.mockClear();
  await deliverWorkstation(view.id);
  expect(dispatch).not.toHaveBeenCalled();
});

/** What the device's next heartbeat is handed. */
const heartbeat = (f: Pick<Fixture, 'device'>) => sys(() => claimPendingCommandsForDevice(
  { deviceId: f.device.id, agentId: f.device.agentId!, installIncarnation: f.device.installIncarnation }, 10, 'agent',
));

const begin = async (f: Fixture) => {
  const { id } = await withDbAccessContext(f.context, () => service.start(f.actor, startInput(f)));
  return { id, ...await loaded(id) };
};

/** Answers with the number the technician reads out, over the transport's own context. */
const answer = (f: Fixture, t: Awaited<ReturnType<typeof begin>>, over: { deviceId?: string } = {}) => withDbAccessContext(f.orgContext, () => handleCallerVerifyResult({
  ...resultParams(f, t.command!, JSON.stringify({ delivered: true, choice: t.row.matchValue, principal: { sid: 'S-1-5-21-1000-2000-3000-1004', username: 'alex', upn: f.upn } })),
  ...(over.deviceId ? { resolvedDeviceId: over.deviceId } : {}),
}));

describe('a prompt whose delivery record cannot be written', () => {
  let frames: string[];
  let stop: () => Promise<unknown>;

  /** The agent's socket is open, commands are recorded, and Redis takes no record. */
  async function unrecordable(f: Fixture, path: string): Promise<void> {
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const actual = await vi.importActual<typeof import('../../services/agentCommandRelay')>('../../services/agentCommandRelay');
    dispatch.mockImplementation((agentId, command, opts) =>
      actual.dispatchCommandToAgent(agentId, command, { ...opts, forceRelay: path === 'relayed' }));
    const agentId = f.device.agentId!;
    agentWs.registerConnection(agentId, { readyState: 1, send: (data: string) => { frames.push(data); }, close: vi.fn() } as never, {
      partnerId: f.partnerId, trustState: 'trusted', connectionToken: 'token-1', presenceEpoch: 5,
      identity: { deviceId: f.device.id, orgId: f.org.id, siteId: f.site.id, partnerId: f.partnerId } as never,
    });
    if (path === 'relayed') {
      await setAgentPresence(agentId, { instanceId: INSTANCE_ID, connectionToken: 'token-1' });
      expect(await acquireRelayShard(INSTANCE_ID, 'caller-verification')).toBe('acquired');
      const consumer = createAgentCommandRelayWorker();
      stop = () => consumer.close();
    }
    const client = getRedis()!;
    const evalScript = client.eval.bind(client) as (...args: unknown[]) => unknown;
    vi.spyOn(client, 'eval').mockImplementation(((...args: unknown[]) => (
      args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:'))
        ? Promise.reject(new Error('injected Redis error'))
        : evalScript(...args)
    )) as never);
  }

  beforeEach(() => { frames = []; stop = async () => {}; });
  afterEach(() => stop());

  it.each(['local', 'relayed'])('waits for the heartbeat, and its one answer counts (%s)', async (path) => {
    const f = await fixture();
    const t = await begin(f);
    await unrecordable(f, path);
    for (let pass = 0; pass < 4; pass++) await publishCallerVerificationEffects();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(frames).toEqual([]);
    const waiting = await loaded(t.id);
    expect(waiting.row).toMatchObject({ status: 'pending', reason: null, deliveryPublishedAt: expect.any(Date) });
    expect(waiting.command).toMatchObject({ status: 'pending', executedAt: null });
    expect(waiting.command!.deliverBy).toEqual(waiting.row.expiresAt);

    vi.mocked(getRedis()!.eval).mockRestore();
    expect((await heartbeat(f)).map(({ id }) => id)).toEqual([t.command!.id]);
    expect(await heartbeat(f)).toEqual([]); // one prompt
    await answer(f, t);
    await answer(f, t);
    expect((await loaded(t.id)).row.status).toBe('verified');
    const verified = await sys(() => db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, t.id), eq(auditLogs.action, 'caller_verification.verified'))));
    expect(verified).toHaveLength(1);
  });

  it('is not handed over once the verification has expired, and a late answer does not verify', async () => {
    const f = await fixture();
    const t = await begin(f);
    await unrecordable(f, 'local');
    await publishCallerVerificationEffects();
    const past = new Date(Date.now() - 1_000);
    await sys(async () => {
      await db.update(v).set({ expiresAt: past }).where(eq(v.id, t.id));
      await db.update(deviceCommands).set({ deliverBy: past }).where(eq(deviceCommands.id, t.command!.id));
    });
    vi.mocked(getRedis()!.eval).mockRestore();
    expect(await heartbeat(f)).toEqual([]);
    await publishCallerVerificationEffects();
    await answer(f, t);
    expect((await loaded(t.id)).row).toMatchObject({ status: 'expired', osPrincipalObserved: null });
  });

  it('stays with the device and the organization it was started for', async () => {
    const f = await fixture();
    const other = await fixture({ partnerId: f.partnerId });
    const t = await begin(f);
    await unrecordable(f, 'local');
    await publishCallerVerificationEffects();
    vi.mocked(getRedis()!.eval).mockRestore();
    expect(await heartbeat(other)).toEqual([]);
    await answer(f, t, { deviceId: other.device.id });
    await answer({ ...f, orgContext: other.orgContext }, t);
    expect((await loaded(t.id)).row).toMatchObject({ status: 'pending', osPrincipalObserved: null });
    expect((await heartbeat(f)).map(({ id }) => id)).toEqual([t.command!.id]);
  });
});

describe('giving up on a prompt that cannot be delivered', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it('withdraws its command, so no prompt appears for a verification that has ended', async () => {
    const f = await fixture();
    const t = await begin(f);
    dispatch.mockResolvedValue({ status: 'infrastructure_error', message: 'relay down' });
    await publishCallerVerificationEffects();
    await publishCallerVerificationEffects();
    expect((await loaded(t.id)).command!.status).toBe('pending');
    await publishCallerVerificationEffects();

    const after = await loaded(t.id);
    expect(after.row).toMatchObject({ status: 'undeliverable', reason: 'helper_outdated' });
    expect(after.command).toMatchObject({
      status: 'cancelled', completedAt: expect.any(Date), executedAt: null,
      result: { status: 'cancelled', reason: 'caller_verification_undeliverable' },
    });
    expect(await heartbeat(f)).toEqual([]);
    await reconcileCallerVerifications();
    expect((await loaded(t.id)).row).toMatchObject({ status: 'undeliverable', reason: 'helper_outdated' });
  });

  it('leaves one whose command has ended by itself to reconciliation, which has the real reason', async () => {
    const f = await fixture();
    const t = await begin(f);
    vi.spyOn(callerVerificationPorts, 'deliver').mockRejectedValue(new Error('relay down'));
    await publishCallerVerificationEffects();
    await publishCallerVerificationEffects();
    await sys(() => db.update(deviceCommands).set({
      status: 'completed', result: { status: 'completed', stdout: JSON.stringify({ delivered: false, error: 'no_session_for_user' }) },
    }).where(eq(deviceCommands.id, t.command!.id)));
    await publishCallerVerificationEffects();
    expect((await loaded(t.id)).row.status).toBe('pending');
    await reconcileCallerVerifications();
    expect((await loaded(t.id)).row).toMatchObject({ status: 'undeliverable', reason: 'no_session_for_user' });
  });

  it('does not give up when a heartbeat has just taken the command: its answer still counts', async () => {
    const f = await fixture();
    const t = await begin(f);
    let attempts = 0;
    vi.spyOn(callerVerificationPorts, 'deliver').mockImplementation(async () => {
      if (++attempts === 3) expect(await heartbeat(f)).toHaveLength(1);
      if (attempts <= 3) throw new Error('relay down');
    });
    for (let pass = 0; pass < 3; pass++) await publishCallerVerificationEffects();
    const after = await loaded(t.id);
    expect(after.row).toMatchObject({ status: 'pending', decidedAt: null, reason: null });
    expect(after.command!.status).toBe('sent');
    const audits = await sys(() => db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, t.id), eq(auditLogs.action, 'caller_verification.undeliverable'))));
    expect(audits).toEqual([]);
    await answer(f, t);
    expect((await loaded(t.id)).row.status).toBe('verified');
  });
});

describe('a verification that is cancelled while its command is being sent', () => {
  const cancel = (f: Fixture, id: string) => withDbAccessContext(f.context, () => service.cancel(f.actor, f.org.id, id));
  const NOTHING_SENT = [
    ['not_recorded', { status: 'infrastructure_error', reason: 'not_recorded', message: 'x' }],
    ['offline', { status: 'offline' }],
    ['a failed relay', { status: 'infrastructure_error', message: 'relay down' }],
  ] as const;
  const CANCELLED = { status: 'cancelled', executedAt: null, completedAt: expect.any(Date), result: { status: 'cancelled', reason: 'caller_verification_cancelled' } };

  it.each(NOTHING_SENT)('withdraws the command too when nothing was sent (%s)', async (_name, outcome) => {
    const f = await fixture();
    const t = await begin(f);
    dispatch.mockImplementation(async () => {
      await cancel(f, t.id);
      expect((await loaded(t.id)).command!.status).toBe('sent');
      return outcome;
    });
    await publishCallerVerificationEffects();
    const after = await loaded(t.id);
    expect(after.row.status).toBe('cancelled');
    expect(after.command).toMatchObject(CANCELLED);
    expect(await heartbeat(f)).toEqual([]);
  });

  it.each(NOTHING_SENT.slice(0, 2))('ends the same whichever of the two comes first (%s)', async (_name, outcome) => {
    const f = await fixture();
    for (let round = 0; round < 15; round++) {
      const t = await begin(f);
      let cancelling!: Promise<unknown>;
      dispatch.mockImplementation(async () => {
        cancelling = cancel(f, t.id);
        await sleep(round * 3); // from "the release is first" to "the cancel is"
        return outcome;
      });
      await deliverWorkstation(t.id);
      await cancelling;
      const after = await loaded(t.id);
      expect([after.row.status, after.command!.status], `round ${round}`).toEqual(['cancelled', 'cancelled']);
      expect(await heartbeat(f)).toEqual([]);
      await sys(() => db.delete(v).where(eq(v.id, t.id))); // the hourly limit on attempts
    }
  });
});

describe('a caller verification command is no longer delivered once its verification has ended', () => {
  /** The device's own request, in the scope the agent routes give it. */
  const polled = (f: Fixture) => withDbAccessContext({ ...f.orgContext, userId: null }, () => claimPendingCommandsForDevice(
    { deviceId: f.device.id, agentId: f.device.agentId!, installIncarnation: f.device.installIncarnation }, 10, 'agent',
  ));
  const CLAIMS = [
    ['a heartbeat', async (f: Fixture, _id: string) => (await polled(f)).map(({ id }) => id)],
    ['the socket', async (_f: Fixture, id: string) => {
      const claim = await claimPendingCommandForDelivery(id);
      return claim.status === 'claimed' ? [claim.id] : [];
    }],
  ] as const;

  const ENDINGS: Array<[string, string | undefined, (f: Fixture, t: Awaited<ReturnType<typeof begin>>) => Promise<unknown>]> = [
    ['cancel', 'cancelled', async (f, t) => {
      const claim = await claimPendingCommandForDelivery(t.command!.id);
      if (claim.status !== 'claimed') throw new Error(claim.status);
      await withDbAccessContext(f.context, () => service.cancel(f.actor, f.org.id, t.id));
      await sys(() => releaseClaimedCommandDelivery(t.command!.id, claim.executedAt, 'later'));
    }],
    ['directory sync', 'revoked', async (f) => {
      await sys(() => db.insert(m365Connections).values({
        orgId: f.org.id, userId: null, tenantId: f.binding.entraTenantId!, consentAttemptId: randomUUID(), clientId: randomUUID(), clientSecret: null,
        profile: 'customer-graph-read', authMode: 'application-certificate', credentialDomain: 'customer-graph-read',
        vaultRef: 'akv://vault.example/test-certificate/version', credentialVersion: 'test-version', permissionManifestVersion: 1, status: 'active',
      }));
      directoryRead.mockResolvedValue({ ok: true, kind: 'collection', items: [], truncated: false });
      const auth = { scope: 'system', user: { id: f.user.id }, allowedSiteIds: null } as never;
      expect(await syncDirectory(auth, f.org.id, [])).toMatchObject({ revoked: 1, complete: true });
    }],
    ['organization merge', 'expired', (f) => sys(() => finishBindingMerge([f.contact.id], f.org.id))],
    ['expiry', 'expired', async (_f, t) => {
      await sys(() => db.update(v).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(v.id, t.id)));
      await publishCallerVerificationEffects();
    }],
    ['deletion', undefined, (_f, t) => sys(() => db.delete(v).where(eq(v.id, t.id)))],
  ];

  it.each(ENDINGS.flatMap(([how, status, end]) => CLAIMS.map(([by, claim]) => [how, by, status, end, claim] as const)))(
    '%s, then %s', async (_how, _by, status, end, claim) => {
      const f = await fixture();
      const t = await begin(f);
      await end(f, t);
      const commandId = t.command!.id;
      const read = () => sys(async () => ({
        verification: (await db.select().from(v).where(eq(v.id, t.id)))[0],
        command: (await db.select().from(deviceCommands).where(eq(deviceCommands.id, commandId)))[0],
      }));
      const before = await read();
      expect([before.verification?.status, before.command!.status]).toEqual([status, 'pending']);
      expect(before.command!.deliverBy!.getTime()).toBeGreaterThan(Date.now());

      expect(await claim(f, commandId)).toEqual([]);
      const after = await read();
      expect(after.verification?.status).toBe(status);
      expect(after.command).toMatchObject({
        status: 'cancelled', executedAt: null, completedAt: expect.any(Date), result: { status: 'cancelled', reason: 'caller_verification_ended' },
      });
      expect(await claim(f, commandId)).toEqual([]);
    });

  it('is held, and the rest of the batch delivered, when the verification cannot be read', async () => {
    const f = await fixture();
    const t = await begin(f);
    const [other] = await sys(() => db.insert(deviceCommands).values({ deviceId: f.device.id, type: 'refresh_inventory', payload: {}, status: 'pending' }).returning());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The API's own role; the tables belong to the test connection's.
    await getTestDb().execute(sql`REVOKE SELECT ON caller_verifications FROM breeze_app`);
    try {
      expect((await polled(f)).map(({ id }) => id)).toEqual([other!.id]);
    } finally {
      await getTestDb().execute(sql`GRANT SELECT ON caller_verifications TO breeze_app`);
    }
    expect((await loaded(t.id)).command).toMatchObject({ status: 'pending', executedAt: null });
    expect((await polled(f)).map(({ id }) => id)).toEqual([t.command!.id]);
  });

  it.each(CLAIMS)('one that is still pending is delivered (%s)', async (_by, claim) => {
    const f = await fixture();
    const t = await begin(f);
    expect(await claim(f, t.command!.id)).toEqual([t.command!.id]);
    expect((await loaded(t.id))).toMatchObject({ row: { status: 'pending' }, command: { status: 'sent' } });
  });
});

describe('consistent lock order of a caller verification and its command', () => {
  const cancel = (f: Fixture, id: string) => withDbAccessContext(f.context, () => service.cancel(f.actor, f.org.id, id));

  /** Sessions of this database that wait for a lock. */
  const waiting = async () => {
    const [row] = await getTestDb().execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`) as unknown as Array<{ n: number }>;
    return row!.n;
  };
  /**
   * Runs `first` until it waits for `held`, then `second` until it waits for `first`, then lets go. Postgres ends
   * the one of two crossed waits that began last: `second`, or `first` when `second` has waited over a second.
   */
  async function crossed(held: SQL, first: () => Promise<unknown>, second: () => Promise<unknown>, holdMs = 0) {
    const running: Array<Promise<unknown>> = [];
    await getTestDb().transaction(async (tx) => {
      await tx.execute(held);
      for (const [i, run] of [first, second].entries()) {
        running.push(run());
        running[i]!.catch(() => {});
        await vi.waitFor(async () => expect(await waiting()).toBe(i + 1), { timeout: 10_000, interval: 20 });
      }
      await sleep(holdMs);
    });
    return Promise.allSettled(running);
  }
  const reattach = (f: Fixture) => sys(() => runInstallIncarnationBoundary({
    deviceId: f.device.id, expectedIncarnation: f.device.installIncarnation, actorUserId: f.user.id,
  }));
  // Taken by the boundary after it has ended the commands of the old install.
  const HELD_BY_GRANTS = sql`LOCK TABLE diagnostic_access_grants IN ACCESS EXCLUSIVE MODE`;

  it.each([0, 1_300])('a reattach and a cancel at the same time both succeed (held %i ms)', async (holdMs) => {
    const f = await fixture();
    const t = await begin(f);
    const settled = await crossed(HELD_BY_GRANTS, () => reattach(f), () => cancel(f, t.id), holdMs);
    expect(settled.map((outcome) => (outcome.status === 'rejected' ? String(outcome.reason?.cause ?? outcome.reason) : 'ok'))).toEqual(['ok', 'ok']);
    expect(await loaded(t.id)).toMatchObject({
      row: { status: 'expired' }, command: { status: 'cancelled', result: { reason: 'superseded_by_reattach' } },
    });
  }, 30_000);

  it.each([0, 1_300])('so do a reattach and a delivery that gives its command back (held %i ms)', async (holdMs) => {
    const f = await fixture();
    const t = await begin(f);
    let giveBack!: () => void;
    dispatch.mockImplementation(async () => { await new Promise<void>((resolve) => { giveBack = resolve; }); return { status: 'offline' }; });
    const delivered = deliverWorkstation(t.id);
    await vi.waitFor(() => expect(giveBack).toBeTypeOf('function'));
    const settled = await crossed(HELD_BY_GRANTS, () => reattach(f), () => { giveBack(); return delivered; }, holdMs);
    expect(settled.map((outcome) => (outcome.status === 'rejected' ? String(outcome.reason?.cause ?? outcome.reason) : 'ok'))).toEqual(['ok', 'ok']);
    expect(await loaded(t.id)).toMatchObject({
      row: { status: 'expired' }, command: { status: 'cancelled', result: { reason: 'superseded_by_reattach' } },
    });
  }, 30_000);

  it('an erasure of the organization that loses to a cancel is tried again', async () => {
    const f = await fixture();
    const t = await begin(f);
    const last = await sys(() => db.insert(deviceCommands).values({ deviceId: f.device.id, type: 'refresh_inventory', payload: {}, status: 'pending' }).returning());
    const settled = await crossed(
      sql`SELECT id FROM device_commands WHERE id = ${last[0]!.id}::uuid FOR UPDATE`,
      () => cascadeDeleteOrg(f.org.id, f.user.id, 'erasure@example.com'),
      () => cancel(f, t.id),
      1_300,
    );
    expect(settled.map((outcome) => (outcome.status === 'rejected' ? String(outcome.reason?.cause ?? outcome.reason) : 'ok'))).toEqual(['ok', 'ok']);
    expect(await sys(() => db.select().from(v).where(eq(v.id, t.id)))).toEqual([]);
  }, 60_000);
});
