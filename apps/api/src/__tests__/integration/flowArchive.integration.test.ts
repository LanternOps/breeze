/**
 * Archive for flows (#14905) on real Postgres, through the real routes.
 *
 * Requests use the production auth middleware (bearer tokens) and run as the
 * unprivileged application role under forced RLS. Fixture writes and the
 * checks after use the privileged integration connection.
 *
 * Covered: archive and unarchive of an organization's and a partner-wide flow,
 * who may do it, what stays readable, every way to start or change an archived
 * flow, archive against enable at the same time, the CHECK, the list and its
 * total, the bulk actions, the slug and the assistant's flow tools.
 */
import './setup';

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../jobs/flowRunQueue', () => ({ enqueueFlowRunSlice: vi.fn(async () => 'job') }));

import { getTestDb } from './setup';
import { createUser, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { auditLogs, automations, flowRuns, flows, organizationUsers, partnerUsers, users } from '../../db/schema';
import { processFlowScheduleTick } from '../../jobs/flowScheduleTick';
import { flowsRoutes } from '../../routes/flows';
import { registerFlowTools } from '../../services/aiToolsFlows';
import type { AiTool } from '../../services/aiTools';
import { hmacFingerprint } from '../../services/secretCrypto';
import type { BreezeEvent } from '../../services/eventBus';
import { automationSourceDigest } from '../../services/flows/conversion/convertAutomation';
import { createConversion } from '../../services/flows/conversion/service';
import { handleFlowEventTrigger } from '../../services/flows/eventTrigger';
import { createFlowRun } from '../../services/flows/runService';
import { encryptFlowWebhookSecret } from '../../services/flows/webhook/secret';
import { ingestFlowWebhook } from '../../services/flows/webhook/ingest';
import { clearPermissionCache } from '../../services/permissions';
import { seedEnabledFlow } from './helpers/flowSeed';
import { expectSqlState, interactiveOrgAuth, orgContext } from './helpers/flowRls';

const AUTOMATIONS = ['read', 'write', 'delete'].map((action) => ({ resource: 'automations', action }));
const DEVICES_READ = { resource: 'devices', action: 'read' };
const VALID = { version: 1, name: 'Archive me', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'wait', input: { minutes: 1 } }] };
const PIN = { stepId: 'look', tool: 'list_devices', source: 'core', tier: 1, approvalScope: null } as const;
const LOOK = { id: 'look', tool: 'list_devices', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 300 };
const triggered = (trigger: Record<string, unknown>) => ({ version: 1, name: 'Triggered', trigger, inputs: [], steps: [LOOK] });

const ENV_KEYS = ['FLOWS_ENABLED', 'APP_ENCRYPTION_KEY_ID', 'APP_ENCRYPTION_KEYRING'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
};
beforeAll(() => { process.env.FLOWS_ENABLED = 'true'; });
beforeEach(() => { process.env.FLOWS_ENABLED = 'true'; });
afterEach(restoreEnv);
afterAll(restoreEnv);

const app = new Hono();
app.route('/flows', flowsRoutes);

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await app.request(`/flows${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('json');
  return { status: res.status, body: json ? JSON.parse(text) : text || null };
}

const env = (scope: 'organization' | 'partner', rolePermissions = [...AUTOMATIONS, DEVICES_READ]): Promise<TestEnvironment> =>
  setupTestEnvironment({ scope, rolePermissions, sessionWithSecondFactor: true });

type Owner = { orgId: string } | { partnerId: string };
async function seedFlow(owner: Owner, over: Partial<typeof flows.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(flows).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    slug: `arch_${randomUUID().slice(0, 8)}`,
    name: 'Archive me',
    definition: VALID,
    effectiveTier: 1,
    ...over,
  }).returning({ id: flows.id });
  return row!.id;
}
const disabledFlow = (owner: Owner, over: Partial<typeof flows.$inferInsert> = {}) => seedFlow(owner, { status: 'disabled', ...over });

const rowOf = async (id: string) => (await getTestDb().select().from(flows).where(eq(flows.id, id)))[0]!;
const runsOf = (id: string) => getTestDb().select().from(flowRuns).where(eq(flowRuns.flowId, id));

async function audits(flowId: string, action: string, expected: number) {
  const read = () => getTestDb().select().from(auditLogs).where(and(eq(auditLogs.resourceId, flowId), eq(auditLogs.action, action)));
  // The row routes' audit write is not awaited by the request.
  await vi.waitFor(async () => expect((await read()).length).toBeGreaterThanOrEqual(expected), { timeout: 5000 });
  return read();
}

async function limitToSite(e: TestEnvironment): Promise<void> {
  await getTestDb().update(organizationUsers).set({ siteIds: [e.site.id] })
    .where(and(eq(organizationUsers.userId, e.user.id), eq(organizationUsers.orgId, e.organization.id)));
  await clearPermissionCache(e.user.id);
}

describe('archive and unarchive', () => {
  it('an organization flow: enable, run, disable, archive, unarchive; the history stays and the flow comes back as it was', async () => {
    const e = await env('organization');
    const id = await seedFlow({ orgId: e.organization.id });
    expect((await call(e.token, 'POST', `/${id}/enable`, { expectedVersion: 1, preApprovedStepIds: [] })).status).toBe(200);
    const run = await call(e.token, 'POST', `/${id}/runs`, {});
    expect(run.status, JSON.stringify(run.body)).toBe(202);

    // An enabled flow is refused and stays enabled.
    expect(await call(e.token, 'POST', `/${id}/archive`)).toEqual({ status: 409, body: { error: 'flow_not_disabled' } });
    expect(await rowOf(id)).toMatchObject({ status: 'enabled', archivedAt: null });

    expect((await call(e.token, 'POST', `/${id}/disable`)).status).toBe(200);
    const before = await rowOf(id);
    const archived = await call(e.token, 'POST', `/${id}/archive`);
    expect(archived).toEqual({ status: 200, body: { ok: true, changed: true, archivedAt: expect.any(String) } });
    const stored = await rowOf(id);
    expect(stored).toEqual({ ...before, archivedAt: new Date(archived.body.archivedAt), archivedByUserId: e.user.id });

    // A second archive changes nothing.
    expect(await call(e.token, 'POST', `/${id}/archive`)).toEqual({ status: 200, body: { ok: true, changed: false, archivedAt: archived.body.archivedAt } });
    expect(await rowOf(id)).toEqual(stored);

    // The flow's own address, its runs, a run and its deliveries.
    const detail = await call(e.token, 'GET', `/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.flow).toMatchObject({ id, status: 'disabled', archivedAt: archived.body.archivedAt, archivedByUserId: e.user.id });
    const runs = await call(e.token, 'GET', `/${id}/runs`);
    expect(runs.body).toMatchObject({ total: 1, runs: [{ id: run.body.runId }] });
    expect((await call(e.token, 'GET', `/runs/${run.body.runId}`)).body).toMatchObject({ id: run.body.runId, flowId: id });
    expect(await call(e.token, 'GET', `/${id}/webhook-deliveries`)).toMatchObject({ status: 200, body: { deliveries: [] } });

    const back = await call(e.token, 'POST', `/${id}/unarchive`);
    expect(back).toEqual({ status: 200, body: { ok: true, changed: true, archivedAt: null } });
    expect(await rowOf(id)).toEqual(before);
    expect(await call(e.token, 'POST', `/${id}/unarchive`)).toEqual({ status: 200, body: { ok: true, changed: false, archivedAt: null } });

    expect((await call(e.token, 'POST', `/${id}/enable`, { expectedVersion: 1, preApprovedStepIds: [] })).status).toBe(200);
    // The later enable's audit row is there, so one from a repeat would be too.
    await audits(id, 'flow.enable', 2);

    // One audit row for each change, none for the repeats.
    expect(await audits(id, 'flow.archive', 1)).toMatchObject([{ orgId: e.organization.id, actorId: e.user.id, resourceType: 'flow', details: { previousStatus: 'disabled' } }]);
    expect(await audits(id, 'flow.unarchive', 1)).toHaveLength(1);
  });

  it('a paused flow is flow_not_disabled', async () => {
    const e = await env('organization');
    const { flowId } = await seedEnabledFlow({
      orgId: e.organization.id, partnerId: e.partner.id, delegatorUserId: e.user.id, definition: triggered({ type: 'manual' }), pins: [PIN],
    });
    await getTestDb().update(flows).set({ status: 'paused', pausedReason: 'drift' }).where(eq(flows.id, flowId));
    expect(await call(e.token, 'POST', `/${flowId}/archive`)).toEqual({ status: 409, body: { error: 'flow_not_disabled' } });
    expect(await rowOf(flowId)).toMatchObject({ status: 'paused', archivedAt: null });
  });

  it('a draft without a history is deleted, not archived; a draft that a Job moved to is archived and stays a draft', async () => {
    const e = await env('organization');
    const plain = await seedFlow({ orgId: e.organization.id });
    expect(await call(e.token, 'POST', `/${plain}/archive`)).toEqual({ status: 409, body: { error: 'flow_has_no_history' } });
    expect((await rowOf(plain)).archivedAt).toBeNull();
    expect((await call(e.token, 'DELETE', `/${plain}`, { expectedVersion: 1 })).status).toBe(204);

    const [job] = await getTestDb().insert(automations).values({
      orgId: e.organization.id, name: 'Nightly', trigger: { type: 'schedule', cronExpression: '0 3 * * *', timezone: 'UTC' },
      conditions: { type: 'all' }, actions: [{ type: 'execute_command', command: 'Get-Date', shell: 'powershell' }],
      onFailure: 'stop', createdBy: e.user.id,
    } as typeof automations.$inferInsert).returning();
    const auth = interactiveOrgAuth(e.organization.id, e.partner.id, e.user, e.role.id);
    const made = await withDbAccessContext(orgContext(e.organization.id, e.partner.id, e.user.id), () =>
      createConversion(auth, job!.id, { expectedSourceDigest: automationSourceDigest(job!) }));
    if (!made.ok) throw new Error(JSON.stringify(made));
    const draft = made.conversion.flowId;
    expect((await call(e.token, 'DELETE', `/${draft}`, { expectedVersion: 1 })).body).toMatchObject({ error: 'flow_has_history' });
    expect(await call(e.token, 'POST', `/${draft}/archive`)).toMatchObject({ status: 200, body: { changed: true } });
    expect(await rowOf(draft)).toMatchObject({ status: 'draft', archivedAt: expect.any(Date) });
    expect(await call(e.token, 'POST', `/${draft}/unarchive`)).toMatchObject({ status: 200, body: { changed: true } });
    expect(await rowOf(draft)).toMatchObject({ status: 'draft', archivedAt: null });
  });

  it('a partner-wide flow: an all-organizations partner user archives it; its audit is the partner\'s', async () => {
    const e = await env('partner');
    const id = await disabledFlow({ partnerId: e.partner.id });
    expect(await call(e.token, 'POST', `/${id}/archive`)).toMatchObject({ status: 200, body: { changed: true } });
    expect(await rowOf(id)).toMatchObject({ archivedAt: expect.any(Date), archivedByUserId: e.user.id });
    expect(await audits(id, 'flow.archive', 1)).toMatchObject([{ orgId: null, details: { previousStatus: 'disabled' } }]);
    expect(await call(e.token, 'POST', `/${id}/unarchive`)).toMatchObject({ status: 200, body: { changed: true } });
    expect((await rowOf(id)).archivedAt).toBeNull();
  });

  it('who may not: another organization, an organization user on a partner-wide flow, a selected-access partner user, a site-limited user', async () => {
    const mine = await env('organization');
    const other = await env('organization');
    const own = await disabledFlow({ orgId: mine.organization.id });
    const ownArchived = await disabledFlow({ orgId: mine.organization.id }, { archivedAt: new Date() });
    const partnerWide = await disabledFlow({ partnerId: mine.partner.id });
    const partnerWideArchived = await disabledFlow({ partnerId: mine.partner.id }, { archivedAt: new Date() });
    const all = [own, ownArchived, partnerWide, partnerWideArchived];
    const before = await Promise.all(all.map(rowOf));
    const notFound = { status: 404, body: { error: 'flow_not_found' } };

    for (const id of [own, ownArchived]) {
      for (const verb of ['archive', 'unarchive']) expect(await call(other.token, 'POST', `/${id}/${verb}`), verb).toEqual(notFound);
    }
    for (const id of [partnerWide, partnerWideArchived]) {
      for (const verb of ['archive', 'unarchive']) expect(await call(mine.token, 'POST', `/${id}/${verb}`), verb).toEqual(notFound);
    }

    const staff = await env('partner');
    const staffFlow = await disabledFlow({ partnerId: staff.partner.id });
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [staff.organization.id] })
      .where(and(eq(partnerUsers.userId, staff.user.id), eq(partnerUsers.partnerId, staff.partner.id)));
    await clearPermissionCache(staff.user.id);
    for (const verb of ['archive', 'unarchive']) {
      expect(await call(staff.token, 'POST', `/${staffFlow}/${verb}`), verb).toEqual({ status: 403, body: { error: 'partner_wide_forbidden' } });
    }
    expect((await rowOf(staffFlow)).archivedAt).toBeNull();

    await limitToSite(mine);
    for (const id of [own, ownArchived]) {
      for (const verb of ['archive', 'unarchive']) {
        expect(await call(mine.token, 'POST', `/${id}/${verb}`), verb).toEqual({ status: 403, body: { error: 'delegation_scope_restricted' } });
      }
    }
    expect(await Promise.all(all.map(rowOf))).toEqual(before);
  });

  it('needs automations.write and a second factor', async () => {
    const reader = await env('organization', [{ resource: 'automations', action: 'read' }]);
    const a = await disabledFlow({ orgId: reader.organization.id });
    const noMfa = await setupTestEnvironment({ scope: 'organization', rolePermissions: AUTOMATIONS });
    const b = await disabledFlow({ orgId: noMfa.organization.id });
    for (const verb of ['archive', 'unarchive']) {
      expect((await call(reader.token, 'POST', `/${a}/${verb}`)).status, verb).toBe(403);
      expect(await call(noMfa.token, 'POST', `/${b}/${verb}`), verb).toMatchObject({ status: 403, body: { code: 'MFA_REQUIRED' } });
    }
    expect([(await rowOf(a)).archivedAt, (await rowOf(b)).archivedAt]).toEqual([null, null]);
  });
});

describe('an archived flow starts nothing and does not change', () => {
  it('enable, edit, a run by hand and a new webhook secret are 409 flow_archived', async () => {
    const e = await env('organization');
    const definition = triggered({ type: 'webhook', auth: 'hmac' });
    const id = await disabledFlow({ orgId: e.organization.id }, { definition, archivedAt: new Date() });
    const before = await rowOf(id);
    const refused = { status: 409, body: { error: 'flow_archived' } };
    expect(await call(e.token, 'POST', `/${id}/enable`, { expectedVersion: 1, preApprovedStepIds: [] })).toEqual(refused);
    expect(await call(e.token, 'PUT', `/${id}`, { document: VALID, expectedVersion: 1 })).toEqual(refused);
    expect(await call(e.token, 'POST', `/${id}/runs`, {})).toEqual(refused);
    expect(await call(e.token, 'POST', `/${id}/webhook-secret`)).toEqual(refused);
    expect(await call(e.token, 'POST', `/${id}/disable`)).toEqual({ status: 409, body: { error: 'not_enabled' } });
    expect(await rowOf(id)).toEqual(before);
    expect(await runsOf(id)).toEqual([]);
  });

  it('an edit that waits for an archive is flow_archived and writes nothing', async () => {
    const e = await env('organization');
    const id = await disabledFlow({ orgId: e.organization.id });
    let edit!: ReturnType<typeof call>;
    await getTestDb().transaction(async (tx) => {
      await tx.update(flows).set({ archivedAt: new Date() }).where(eq(flows.id, id));
      edit = call(e.token, 'PUT', `/${id}`, { document: { ...VALID, name: 'Changed' }, expectedVersion: 1 });
      await waiters(tx, 1);
    });
    expect(await edit).toEqual({ status: 409, body: { error: 'flow_archived' } });
    expect(await rowOf(id)).toMatchObject({ name: 'Archive me', definitionVersion: 1 });
  });

  // Each case starts a run while the flow is enabled, so a silent refusal afterwards means something.
  async function archivedAfterDisable(token: string, flowId: string): Promise<void> {
    expect((await call(token, 'POST', `/${flowId}/disable`)).status).toBe(200);
    expect((await call(token, 'POST', `/${flowId}/archive`)).status).toBe(200);
  }

  it('an event starts no run', async () => {
    const e = await env('organization');
    const orgId = e.organization.id;
    const { flowId } = await seedEnabledFlow({
      orgId, partnerId: e.partner.id, delegatorUserId: e.user.id, definition: triggered({ type: 'event', event: 'alert.triggered', filter: {} }), pins: [PIN],
    });
    const event = () => ({
      id: randomUUID(), type: 'alert.triggered', orgId, source: 'test', priority: 'normal',
      payload: { deviceId: randomUUID(), severity: 'critical' }, metadata: { timestamp: new Date().toISOString() },
    }) as BreezeEvent;
    await handleFlowEventTrigger(event());
    expect(await runsOf(flowId)).toHaveLength(1);
    await archivedAfterDisable(e.token, flowId);
    await handleFlowEventTrigger(event());
    expect(await runsOf(flowId)).toHaveLength(1);
  });

  it('a schedule starts no run', async () => {
    const e = await env('organization');
    const { flowId } = await seedEnabledFlow({
      orgId: e.organization.id, partnerId: e.partner.id, delegatorUserId: e.user.id,
      definition: triggered({ type: 'schedule', cron: '0 * * * *', timezone: 'UTC' }), pins: [PIN], enabledAt: new Date('2026-10-25T08:30:00Z'),
    });
    await processFlowScheduleTick(new Date('2026-10-25T10:00:20Z'));
    expect(await runsOf(flowId)).toHaveLength(1);
    await archivedAfterDisable(e.token, flowId);
    await processFlowScheduleTick(new Date('2026-10-25T11:00:20Z'));
    expect(await runsOf(flowId)).toHaveLength(1);
  });

  it('a signed webhook delivery gets the usual 401 and starts no run', async () => {
    process.env.APP_ENCRYPTION_KEY_ID = 'flow-archive';
    process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ 'flow-archive': 'flow-archive-key-material-0123456789' });
    const e = await env('organization');
    const { flowId } = await seedEnabledFlow({
      orgId: e.organization.id, partnerId: e.partner.id, delegatorUserId: e.user.id, definition: triggered({ type: 'webhook', auth: 'hmac' }), pins: [PIN],
    });
    const secret = `bwh_${randomBytes(32).toString('base64url')}`;
    await getTestDb().update(flows).set({
      webhookSecretEncrypted: encryptFlowWebhookSecret(flowId, secret), webhookSecretFingerprint: hmacFingerprint(secret), webhookSecretRotatedAt: new Date(),
    }).where(eq(flows.id, flowId));
    const deliver = (body: string) => {
      const ts = String(Math.floor(Date.now() / 1000));
      return ingestFlowWebhook({
        flowId, rawBody: body, receivedAt: new Date(), clientIp: '198.51.100.7',
        headers: new Headers({
          'content-type': 'application/json', 'x-breeze-timestamp': ts,
          'x-breeze-signature': `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`,
        }),
      });
    };
    expect((await deliver('{"n":1}')).http).toBe(202);
    await archivedAfterDisable(e.token, flowId);
    expect((await deliver('{"n":2}')).http).toBe(401);
    expect(await runsOf(flowId)).toHaveLength(1);
  });

  it('run creation itself refuses it (the last door of every trigger)', async () => {
    const e = await env('organization');
    const { flowId } = await seedEnabledFlow({
      orgId: e.organization.id, partnerId: e.partner.id, delegatorUserId: e.user.id, definition: triggered({ type: 'manual' }), pins: [PIN],
    });
    const start = () => createFlowRun({
      triggerKind: 'schedule', flowId, orgId: e.organization.id, scope: { firedAt: new Date().toISOString() }, inputs: {}, dedupeKey: `schedule:${randomUUID()}`,
    });
    expect(await start()).toMatchObject({ created: true });
    await archivedAfterDisable(e.token, flowId);
    expect(await start()).toEqual({ created: false, reason: 'not_enabled' });
  });
});

/** Resolves once `n` backends wait for a row lock; reads through the connection that holds it. */
async function waiters(tx: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> }, n: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const rows = await tx.execute(sql`SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`) as Array<{ n: number }>;
    if (rows[0]!.n >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${n} request(s) never waited for the row lock`);
}

describe('archive against enable at the same time', () => {
  it.each(['archive', 'enable'] as const)('%s first in the queue wins; the other is refused', async (first) => {
    const e = await env('organization');
    const id = await disabledFlow({ orgId: e.organization.id });
    const send = {
      archive: () => call(e.token, 'POST', `/${id}/archive`),
      enable: () => call(e.token, 'POST', `/${id}/enable`, { expectedVersion: 1, preApprovedStepIds: [] }),
    };
    const second = first === 'archive' ? 'enable' : 'archive';
    const answers: Partial<Record<'archive' | 'enable', ReturnType<typeof call>>> = {};
    // Both requests wait on the row, in a known order, until this transaction ends.
    await getTestDb().transaction(async (tx) => {
      await tx.select({ id: flows.id }).from(flows).where(eq(flows.id, id)).for('update');
      answers[first] = send[first]();
      await waiters(tx, 1);
      answers[second] = send[second]();
      await waiters(tx, 2);
    }).finally(() => Promise.allSettled(Object.values(answers))); // no request outlives the test
    const [won, lost] = [await answers[first]!, await answers[second]!];
    expect(won.status, JSON.stringify(won.body)).toBe(200);
    const row = await rowOf(id);
    if (first === 'archive') {
      expect(lost).toEqual({ status: 409, body: { error: 'flow_archived' } });
      expect(row).toMatchObject({ status: 'disabled', archivedAt: expect.any(Date) });
    } else {
      expect(lost).toEqual({ status: 409, body: { error: 'flow_not_disabled' } });
      expect(row).toMatchObject({ status: 'enabled', archivedAt: null });
    }
  });
});

describe('flows_archived_chk', () => {
  it('refuses an archived flow that is enabled or paused, in both directions, and an archiver without an archive', async () => {
    const e = await env('organization');
    const live = async (status: 'enabled' | 'paused') => {
      const { flowId } = await seedEnabledFlow({
        orgId: e.organization.id, partnerId: e.partner.id, delegatorUserId: e.user.id, definition: triggered({ type: 'manual' }), pins: [PIN],
      });
      if (status === 'paused') await getTestDb().update(flows).set({ status, pausedReason: 'drift' }).where(eq(flows.id, flowId));
      return flowId;
    };
    for (const status of ['enabled', 'paused'] as const) {
      const id = await live(status);
      await expectSqlState(() => getTestDb().update(flows).set({ archivedAt: new Date() }).where(eq(flows.id, id)), '23514');
    }
    const off = await disabledFlow({ orgId: e.organization.id }, { archivedAt: new Date() });
    await expectSqlState(() => getTestDb().update(flows).set({ status: 'enabled', enabledPublicationSeq: 1 }).where(eq(flows.id, off)), '23514');
    const plain = await disabledFlow({ orgId: e.organization.id });
    await expectSqlState(() => getTestDb().update(flows).set({ archivedByUserId: e.user.id }).where(eq(flows.id, plain)), '23514');
    // A draft may be archived.
    await seedFlow({ orgId: e.organization.id }, { archivedAt: new Date() });
  });

  it('deleting the user who archived it keeps the flow archived', async () => {
    const e = await env('organization');
    const gone = await createUser({ partnerId: e.partner.id, orgId: e.organization.id, email: `archiver-${randomUUID()}@example.com` });
    const id = await disabledFlow({ orgId: e.organization.id }, { archivedAt: new Date(), archivedByUserId: gone.id });
    await getTestDb().delete(users).where(eq(users.id, gone.id));
    expect(await rowOf(id)).toMatchObject({ archivedAt: expect.any(Date), archivedByUserId: null });
  });
});

describe('GET /flows', () => {
  it('leaves archived flows out unless asked; the total follows, also with a status, an organization and a page', async () => {
    const e = await env('partner');
    const orgId = e.organization.id;
    const live = await disabledFlow({ orgId });
    const draft = await seedFlow({ orgId });
    const archived = await disabledFlow({ orgId }, { archivedAt: new Date('2027-03-01T00:00:00Z') });
    const wideArchived = await disabledFlow({ partnerId: e.partner.id }, { archivedAt: new Date() });
    const list = async (query: string) => {
      const r = await call(e.token, 'GET', query);
      expect(r.status, query).toBe(200);
      return { ids: (r.body.flows as Array<{ id: string }>).map((f) => f.id).sort(), total: r.body.total as number };
    };
    expect(await list('')).toEqual({ ids: [live, draft].sort(), total: 2 });
    expect(await list('?archived=only')).toEqual({ ids: [archived, wideArchived].sort(), total: 2 });
    expect(await list('?archived=include')).toEqual({ ids: [live, draft, archived, wideArchived].sort(), total: 4 });
    expect(await list('?status=disabled')).toEqual({ ids: [live], total: 1 });
    expect(await list(`?archived=only&status=disabled&orgId=${orgId}`)).toEqual({ ids: [archived, wideArchived].sort(), total: 2 });
    const page = await call(e.token, 'GET', '?archived=include&limit=1');
    expect(page.body.flows).toHaveLength(1);
    expect(page.body.total).toBe(4);
    expect((await call(e.token, 'GET', '?archived=yes')).status).toBe(400);

    const rows = (await call(e.token, 'GET', '?archived=include')).body.flows as Array<{ id: string; archivedAt: string | null; archivedByUserId: string | null }>;
    expect(rows.find((f) => f.id === archived)).toMatchObject({ archivedAt: '2027-03-01T00:00:00.000Z', archivedByUserId: null });
    expect(rows.find((f) => f.id === live)).toMatchObject({ archivedAt: null, archivedByUserId: null });
  });
});

describe('POST /flows/bulk', () => {
  it('archive and unarchive give one result per flow; each change is audited with the batch id', async () => {
    const e = await env('organization');
    const other = await env('organization');
    const orgId = e.organization.id;
    const off = await disabledFlow({ orgId });
    const already = await disabledFlow({ orgId }, { archivedAt: new Date() });
    const draft = await seedFlow({ orgId });
    const on = await seedFlow({ orgId });
    const foreign = await disabledFlow({ orgId: other.organization.id });
    expect((await call(e.token, 'POST', `/${on}/enable`, { expectedVersion: 1, preApprovedStepIds: [] })).status).toBe(200);
    const bulk = async (body: unknown) => {
      const r = await call(e.token, 'POST', '/bulk', body);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const results = r.body.results as Array<{ id: string; outcome: string; code?: string }>;
      return { batchId: r.body.batchId as string, of: Object.fromEntries(results.map((x) => [x.id, x.code ? `${x.outcome}:${x.code}` : x.outcome])) };
    };
    const items = [off, already, draft, on, foreign].map((id) => ({ id }));

    const archived = await bulk({ action: 'archive', items });
    expect(archived.of).toEqual({
      [off]: 'succeeded', [already]: 'unchanged:ALREADY_ARCHIVED', [draft]: 'skipped:FLOW_HAS_NO_HISTORY', [on]: 'skipped:FLOW_NOT_DISABLED', [foreign]: 'skipped:NOT_FOUND',
    });
    expect((await audits(off, 'flow.archive', 1)).map((a) => (a.details as { batchId?: string }).batchId)).toEqual([archived.batchId]);
    expect((await bulk({ action: 'enable', items: [{ id: off, expectedVersion: 1 }] })).of).toEqual({ [off]: 'skipped:FLOW_ARCHIVED' });

    const back = await bulk({ action: 'unarchive', items });
    expect(back.of).toEqual({
      [off]: 'succeeded', [already]: 'succeeded', [draft]: 'unchanged:NOT_ARCHIVED', [on]: 'unchanged:NOT_ARCHIVED', [foreign]: 'skipped:NOT_FOUND',
    });
    const rows = await getTestDb().select({ status: flows.status, archivedAt: flows.archivedAt }).from(flows).where(inArray(flows.id, [off, already]));
    expect(rows).toEqual([{ status: 'disabled', archivedAt: null }, { status: 'disabled', archivedAt: null }]);

    await limitToSite(e);
    expect((await bulk({ action: 'archive', items: [{ id: off }] })).of).toEqual({ [off]: 'skipped:DELEGATION_SCOPE_RESTRICTED' });
  });
});

describe('the slug of an archived flow', () => {
  it('stays taken: a new flow that asks for it is slug_unavailable, one that only shares the name gets the next free slug', async () => {
    const e = await env('organization');
    const orgId = e.organization.id;
    await disabledFlow({ orgId }, { slug: 'archive_me', archivedAt: new Date() });
    await seedFlow({ orgId }, { slug: 'in_use' });
    const create = (slug?: string) => call(e.token, 'POST', '', { document: VALID, orgId, ...(slug ? { slug } : {}) });
    expect(await create('archive_me')).toMatchObject({ status: 409, body: { error: 'slug_unavailable' } });
    expect(await create()).toMatchObject({ status: 201, body: { flow: { slug: 'archive_me_2' } } });
    // A slug that a flow in use holds is counted up, as before.
    expect(await create('in_use')).toMatchObject({ status: 201, body: { flow: { slug: 'in_use_2' } } });
  });
});

describe('the assistant\'s flow tools', () => {
  it('list_flows leaves an archived flow out; get_flow, draft_flow and run_flow say that it is archived', async () => {
    const e = await env('organization');
    const live = await disabledFlow({ orgId: e.organization.id });
    const archived = await disabledFlow({ orgId: e.organization.id }, { archivedAt: new Date('2027-03-01T00:00:00Z') });
    const tools = new Map<string, AiTool>();
    registerFlowTools(tools);
    const auth = interactiveOrgAuth(e.organization.id, e.partner.id, e.user, e.role.id);
    const use = async (name: string, input: Record<string, unknown>, context?: unknown) =>
      JSON.parse(await withDbAccessContext(orgContext(e.organization.id, e.partner.id, e.user.id), () =>
        tools.get(name)!.handler(input, auth, context as never)) as string);
    const listed = await use('list_flows', {});
    expect(listed.flows.map((f: { id: string }) => f.id)).toEqual([live]);
    expect(listed.total).toBe(1);
    expect((await use('get_flow', { flowId: archived })).flow).toMatchObject({ status: 'disabled', archivedAt: '2027-03-01T00:00:00.000Z' });
    expect(await use('draft_flow', { flowId: archived, expectedVersion: 1, document: VALID })).toMatchObject({ saved: false, error: 'flow_archived' });
    expect(await use('run_flow', { flowId: archived }, { captureAnchor: { sessionId: randomUUID() } })).toEqual({ ok: false, error: 'flow_archived' });
    // The tool set did not grow.
    expect([...tools.keys()].filter((name) => /archive/.test(name))).toEqual([]);
  });
});

it('the suite runs as breeze_app without BYPASSRLS', async () => {
  const { db } = await import('../../db');
  const [row] = await withSystemDbAccessContext(() =>
    db.execute(sql`select current_user as role, (select rolbypassrls from pg_roles where rolname = current_user) as bypass`));
  expect(row).toMatchObject({ role: 'breeze_app', bypass: false });
});
