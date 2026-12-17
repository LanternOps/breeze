/**
 * Integration test for #14401 (#13656 W2e): a command the API sends to an agent
 * because of a command result goes out only after the transaction that recorded
 * the result has committed, with no DB context held. Otherwise, with a second
 * API process, the relay refuses it and it waits for a heartbeat.
 *
 * Every follow-up a result can cause, on each transport that causes it:
 *   - an applied audit policy baseline: `collect_audit_policy` (HTTP and WebSocket)
 *   - a filesystem baseline with directories left: the next `filesystem_analysis` (HTTP and WebSocket)
 *   - a patch install that owes a restart: `schedule_reboot` (WebSocket)
 *
 * The result paths, the queue, the claim, the relay facade, the socket map and
 * Postgres are real; the socket is a fake one on that map. What the facade is
 * asked to send is recorded on the way in, with whether a DB context was held and
 * what another connection could see at that moment, and can be held back there.
 *
 * The `same command, payload and rows` cases hold the answers of the code
 * before this change: they passed on it unmodified.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, ne, sql } from 'drizzle-orm';
import { Hono } from 'hono';

interface Sent {
  agentId: string;
  frame: { id: string; type: string; payload: Record<string, unknown> };
  contextHeld: boolean;
  /** Read on another connection: the status of the result's own command, and of the follow-up. */
  resultStatus: string | undefined;
  followUpStatus: string | undefined;
}

const transport = vi.hoisted(() => ({
  sent: [] as unknown[],
  /** Whether the agent's socket takes frames. */
  open: true,
  /** Ids in the order their frames reached the agent. */
  written: [] as string[],
  /** Other API processes known to run. */
  peers: [] as string[],
  /** Holds a frame back on its way out. */
  hold: undefined as ((frame: { id: string; type: string }) => Promise<void> | undefined) | undefined,
  probe: undefined as ((frame: { id: string }) => Promise<{ resultStatus?: string; followUpStatus?: string }>) | undefined,
}));

vi.mock('../../services/agentCommandRelay', async (importActual) => {
  const actual = await importActual<typeof import('../../services/agentCommandRelay')>();
  const { hasDbAccessContext } = await import('../../db');
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: Parameters<typeof actual.dispatchCommandToAgent>[1]) => {
      const contextHeld = hasDbAccessContext();
      transport.sent.push({ agentId, frame, contextHeld, ...(await transport.probe?.(frame)) });
      await transport.hold?.(frame);
      return actual.dispatchCommandToAgent(agentId, frame);
    },
  };
});
vi.mock('../../services/instanceRegistry', async (importActual) => ({
  ...await importActual<typeof import('../../services/instanceRegistry')>(),
  provenPeerInstances: () => transport.peers,
}));

import './setup';
import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { createAgentWsHandlers, registerConnection } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { setAgentPresence } from '../../services/agentPresence';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { executeCommand, queueCommandForExecution } from '../../services/commandQueue';
import { commandResultHandlers } from '../../services/commandResultHandlers';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { executeReboot } from '../../services/patchRebootHandler';
import { deliverCancelCommand } from '../../services/scriptCancellation';
import { dispatchScriptToDevice } from '../../services/scriptDispatch';
import { dispatchWake } from '../../services/wakeOnLan';
import {
  auditPolicyStates, deviceCommands, deviceFilesystemScanState, deviceIpHistory, deviceNetwork, devices, patchJobResults, patchJobs, scripts,
} from '../../db/schema';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sent = () => transport.sent as Sent[];

/** A socket of the agent on the real map: command frames are recorded, everything else goes to `answers`. */
function agentSocket(answers: unknown[] = []) {
  return {
    get readyState() { return transport.open ? 1 : 3; },
    send: (data: string) => {
      const message = JSON.parse(data) as { type: string; id?: string };
      if (sent().some(({ frame }) => frame.id === message.id)) transport.written.push(message.id!);
      else answers.push(message);
    },
    close: () => {},
  } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
}

interface Fixture { orgId: string; partnerId: string; siteId: string; deviceId: string; agentId: string; userId: string }

async function makeFixture(): Promise<Fixture> {
  const env = await setupTestEnvironment();
  const agentId = `agent-14401-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId: env.organization.id,
      siteId: env.site.id,
      agentId,
      hostname: `follow-up-${agentId}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
      enrolledAt: new Date(),
    })
    .returning({ id: devices.id });
  registerConnection(agentId, agentSocket(), { partnerId: env.partner.id, trustState: 'trusted', connectionToken: agentId });
  return {
    orgId: env.organization.id, partnerId: env.partner.id, siteId: env.site.id,
    deviceId: device!.id, agentId, userId: env.user.id,
  };
}

async function seedSent(fx: Fixture, type: string, payload: Record<string, unknown>): Promise<string> {
  const [row] = await getTestDb()
    .insert(deviceCommands)
    .values({ deviceId: fx.deviceId, type, payload, status: 'sent', targetRole: 'agent', createdBy: fx.userId, executedAt: new Date() })
    .returning({ id: deviceCommands.id });
  return row!.id;
}

async function rowStatus(id: string): Promise<string | undefined> {
  const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, id));
  return row?.status;
}

/** Every command of the device but the one the result answers: as committed, or as `executor` sees it. */
function followUpRows(fx: Fixture, resultCommandId: string, executor: Pick<typeof db, 'select'> = getTestDb() as never) {
  return executor
    .select({
      id: deviceCommands.id, type: deviceCommands.type, payload: deviceCommands.payload, status: deviceCommands.status,
      createdBy: deviceCommands.createdBy, submittedOrgId: deviceCommands.submittedOrgId, executedAt: deviceCommands.executedAt,
    })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, fx.deviceId), ne(deviceCommands.id, resultCommandId)));
}

/** One frame to the real socket handler; resolves with what the agent was answered. */
async function postWs(fx: Fixture, commandId: string, body: Record<string, unknown>): Promise<unknown[]> {
  const answers: unknown[] = [];
  const ws = agentSocket(answers);
  const handlers = createAgentWsHandlers(fx.agentId, {
    agentId: fx.agentId, siteId: fx.siteId, installIncarnation: 1, deviceId: fx.deviceId, orgId: fx.orgId, partnerId: fx.partnerId,
  });
  await handlers.onOpen({}, ws);
  answers.length = 0;
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, ws);
  return answers;
}

const orgContext = (fx: Fixture) => ({
  scope: 'organization' as const, orgId: fx.orgId, accessibleOrgIds: [fx.orgId], accessiblePartnerIds: [], currentPartnerId: fx.partnerId,
});

/** The real HTTP route under the request-long org context agentAuthMiddleware opens. `beforeCommit` runs in that transaction after the handler. */
async function postHttp(fx: Fixture, commandId: string, body: Record<string, unknown>, beforeCommit?: () => Promise<void>): Promise<unknown[]> {
  const app = new Hono();
  app.onError((_err, c) => c.json({ error: 'request transaction failed' }, 500));
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1, deviceId: fx.deviceId, agentId: fx.agentId, orgId: fx.orgId, partnerId: fx.partnerId, siteId: fx.siteId, role: 'agent',
    });
    await withDbAccessContext(orgContext(fx), async () => {
      await next();
      await beforeCommit?.();
    });
  });
  app.route('/agents', commandsRoutes);
  const res = await app.request(`/agents/${fx.agentId}/commands/${commandId}/result`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return [res.status, await res.json()];
}

interface Site {
  name: string;
  transport: 'HTTP' | 'WebSocket';
  type: string;
  /** Seeds what the result answers; returns that command's id and the follow-up's exact payload, type and author. */
  seed: (fx: Fixture) => Promise<{ commandId: string; followUp: { type: string; payload: unknown; createdBy: string | null } }>;
  body: Record<string, unknown>;
}

const PENDING_DIRS = [{ path: 'D:\\big', depth: 2 }, { path: 'D:\\bigger', depth: 3 }];

async function seedFilesystem(fx: Fixture) {
  const payload = { path: 'D:\\', scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 1, maxDepth: 12 };
  return {
    commandId: await seedSent(fx, 'filesystem_analysis', payload),
    followUp: {
      type: 'filesystem_analysis',
      payload: { ...payload, checkpoint: { pendingDirs: PENDING_DIRS }, resumeAttempt: 2 },
      createdBy: fx.userId,
    },
  };
}

const FILESYSTEM_BODY = {
  status: 'completed', exitCode: 0,
  stdout: JSON.stringify({ path: 'D:\\', partial: true, summary: { filesScanned: 3 }, checkpoint: { pendingDirs: PENDING_DIRS } }),
};

const appliedAuditBaseline = (transport: Site['transport']): Site => ({
  name: 'applied audit policy baseline', transport, type: 'apply_audit_policy_baseline',
  seed: async (fx) => ({
    commandId: await seedSent(fx, 'apply_audit_policy_baseline', { settings: {} }),
    followUp: { type: 'collect_audit_policy', payload: {}, createdBy: null },
  }),
  body: { status: 'completed', exitCode: 0, stdout: '{}' },
});

const SITES: Site[] = [
  appliedAuditBaseline('HTTP'),
  appliedAuditBaseline('WebSocket'),
  { name: 'filesystem baseline with a checkpoint', transport: 'HTTP', type: 'filesystem_analysis', seed: seedFilesystem, body: FILESYSTEM_BODY },
  { name: 'filesystem baseline with a checkpoint', transport: 'WebSocket', type: 'filesystem_analysis', seed: seedFilesystem, body: FILESYSTEM_BODY },
  {
    name: 'patch install that owes a restart', transport: 'WebSocket', type: 'install_patches',
    seed: async (fx) => {
      const [job] = await getTestDb()
        .insert(patchJobs)
        .values({
          orgId: fx.orgId, name: 'follow-up', status: 'running', devicesTotal: 1, devicesPending: 0, devicesQueued: 1,
          targets: { deployment: { rebootPolicy: 'always' } },
        })
        .returning({ id: patchJobs.id });
      await getTestDb().insert(patchJobResults).values({ jobId: job!.id, deviceId: fx.deviceId, patchId: null, status: 'queued' });
      return {
        commandId: await seedSent(fx, 'install_patches', { patchJobId: job!.id, patches: [] }),
        followUp: {
          type: 'schedule_reboot',
          payload: expect.objectContaining({ reason: 'Reboot policy is always', source: 'patch_job', patchJobId: job!.id }),
          createdBy: null,
        },
      };
    },
    body: {
      status: 'completed', exitCode: 0,
      stdout: JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: true, results: [] }),
    },
  },
];

const post = (site: Site, fx: Fixture, commandId: string) =>
  (site.transport === 'HTTP' ? postHttp(fx, commandId, site.body) : postWs(fx, commandId, site.body));

/** Posts the result with `probe` run at the end of its transaction, before the commit. */
async function postProbed(site: Site, fx: Fixture, commandId: string, probe: () => Promise<void>) {
  if (site.transport === 'HTTP') return postHttp(fx, commandId, site.body, probe);
  const real = commandResultHandlers[site.type]!;
  vi.spyOn(commandResultHandlers, site.type).mockImplementationOnce(async (input) => {
    const outcome = await real(input);
    await probe();
    return outcome;
  });
  return postWs(fx, commandId, site.body);
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Resolves once another connection sees the result recorded, as an observer of it would. */
async function observeRecorded(commandId: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    if (await rowStatus(commandId) === 'completed') return;
  }
  throw new Error(`the result of ${commandId} was never recorded`);
}

/** A request of the device's tenant that issues a command and pushes it at once. */
const issueCommand = (fx: Fixture) =>
  withDbAccessContext(orgContext(fx), () => queueCommandForExecution(fx.deviceId, 'list_processes', {}, { userId: fx.userId, preferHeartbeat: false }));

/** Senders that claim their own row, outside the queue's seam. `prepare` runs before the result; what it returns sends, and answers with the command's id. */
const SELF_CLAIMING: Array<{ name: string; type: string; prepare: (fx: Fixture) => Promise<() => Promise<string>> }> = [
  {
    name: 'a script', type: 'script',
    prepare: async (fx) => {
      const [device] = await getTestDb().select().from(devices).where(eq(devices.id, fx.deviceId));
      const [script] = await getTestDb().insert(scripts)
        .values({ orgId: fx.orgId, name: 'later', osTypes: ['windows'], language: 'powershell', content: 'Get-Date', runAs: 'system', timeoutSeconds: 60 })
        .returning();
      return async () => {
        const sentScript = await withSystemDbAccessContext(() =>
          dispatchScriptToDevice({ device: device!, source: { kind: 'saved', script: script! }, triggerType: 'manual' }));
        if (!sentScript.ok) throw new Error(sentScript.error);
        return sentScript.commandId;
      };
    },
  },
  {
    name: 'a script cancel', type: 'script_cancel',
    prepare: async (fx) => async () => {
      const [row] = await getTestDb().insert(deviceCommands)
        .values({ deviceId: fx.deviceId, type: 'script_cancel', payload: { executionId: 'running' }, status: 'pending', targetRole: 'agent' })
        .returning({ id: deviceCommands.id });
      expect(await deliverCancelCommand(row!.id, fx.deviceId)).toBe(true);
      return row!.id;
    },
  },
  {
    // With one API process agentRouting writes a wake to the socket itself, so only the several-process path is ordered.
    name: 'a Wake-on-LAN packet, several API processes known', type: 'wake_on_lan',
    prepare: async (fx) => {
      transport.peers = ['another-process'];
      const [target] = await getTestDb().insert(devices).values({
        orgId: fx.orgId, siteId: fx.siteId, agentId: `${fx.agentId}-asleep`, hostname: 'asleep', osType: 'windows', osVersion: '11',
        architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'offline', enrolledAt: new Date(),
      }).returning({ id: devices.id });
      await getTestDb().insert(deviceNetwork)
        .values({ deviceId: target!.id, orgId: fx.orgId, interfaceName: 'eth0', macAddress: '02:00:00:00:00:01' });
      for (const [deviceId, ipAddress] of [[target!.id, '192.0.2.20'], [fx.deviceId, '192.0.2.9']] as const) {
        await getTestDb().insert(deviceIpHistory).values({
          deviceId, orgId: fx.orgId, interfaceName: 'eth0', ipAddress, ipType: 'ipv4', isActive: true, subnetMask: '255.255.255.0',
        });
      }
      return async () => {
        const wake = await withSystemDbAccessContext(() => dispatchWake(target!.id, fx.userId));
        if (!wake.ok) throw new Error(wake.message);
        expect(await wake.deliver()).toMatchObject({ ok: true });
        return wake.commandId;
      };
    },
  },
];

const accepted = (site: Site, commandId: string) =>
  (site.transport === 'HTTP' ? [200, { success: true }] : [{ type: 'ack', commandId }]);
const label = (site: Site) => `${site.name} (${site.transport})`;

describe('a command that follows a command result (#14401)', () => {
  beforeEach(() => {
    transport.peers = [];
    transport.sent.length = 0;
    transport.open = true;
    transport.written.length = 0;
    transport.hold = undefined;
    transport.probe = undefined;
  });
  afterEach(() => { vi.restoreAllMocks(); });

  for (const site of SITES) {
    describe(label(site), () => {
      runDb('one process: same command, payload and rows as before', async () => {
        const fx = await makeFixture();
        const { commandId, followUp } = await site.seed(fx);

        expect(await post(site, fx, commandId)).toEqual(accepted(site, commandId));

        await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
        const [delivery] = sent();
        expect(delivery).toMatchObject({ agentId: fx.agentId, frame: { type: followUp.type, payload: followUp.payload } });
        // `executed_at` is the claim's; a push that was written keeps it.
        const rows = await followUpRows(fx, commandId);
        expect(rows).toEqual([{
          id: delivery!.frame.id, ...followUp, status: 'sent', submittedOrgId: fx.orgId, executedAt: expect.any(Date),
        }]);
        expect(await rowStatus(commandId)).toBe('completed');
        if (site.type === 'filesystem_analysis') {
          const [state] = await getTestDb().select({ generation: deviceFilesystemScanState.scanGeneration })
            .from(deviceFilesystemScanState).where(eq(deviceFilesystemScanState.deviceId, fx.deviceId));
          expect(state?.generation).toBe(delivery!.frame.id);
        }
        // Nothing sends it a second time.
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        expect(sent()).toHaveLength(1);
      });

      runDb('no DB context is held at dispatch, and the result and the follow-up are committed', async () => {
        const fx = await makeFixture();
        const { commandId } = await site.seed(fx);
        transport.probe = async (frame) => ({ resultStatus: await rowStatus(commandId), followUpStatus: await rowStatus(frame.id) });

        await post(site, fx, commandId);

        await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
        expect(sent()[0]).toMatchObject({ contextHeld: false, resultStatus: 'completed', followUpStatus: 'sent' });
      });

      runDb('a rolled-back result sends nothing and leaves no follow-up', async () => {
        const fx = await makeFixture();
        const { commandId } = await site.seed(fx);
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const answer = await postProbed(site, fx, commandId, async () => { throw new Error('a later write of the same transaction fails'); });
        if (site.transport === 'HTTP') {
          expect(answer).toEqual([500, { error: 'request transaction failed' }]);
          expect(await rowStatus(commandId)).toBe('sent');
        } else {
          expect(answer).toMatchObject([{ type: 'error', code: 'RESULT_PROCESSING_FAILED' }]);
          expect(await rowStatus(commandId)).toBe('failed');
        }

        await new Promise((resolve) => { setTimeout(resolve, 300); });
        expect(sent()).toEqual([]);
        expect(await followUpRows(fx, commandId)).toEqual([]);
      });

      // The process can die at any moment after the commit; what is in the table then is what the heartbeat finds.
      runDb('the follow-up is written in the transaction that records the result', async () => {
        const fx = await makeFixture();
        const { commandId, followUp } = await site.seed(fx);
        let inTransaction: unknown[] = [];
        let committed: unknown[] = ['not read'];
        await postProbed(site, fx, commandId, async () => {
          inTransaction = await followUpRows(fx, commandId, db);
          committed = await followUpRows(fx, commandId);
        });
        expect(inTransaction).toMatchObject([{ ...followUp, status: 'pending', submittedOrgId: fx.orgId, executedAt: null }]);
        expect(committed).toEqual([]);
      });

      runDb('a command issued once the result is recorded reaches the agent after the follow-up', async () => {
        const fx = await makeFixture();
        const { commandId } = await site.seed(fx);
        transport.hold = (frame) => (frame.type === 'list_processes' ? undefined : sleep(400));

        const answered = post(site, fx, commandId);
        await observeRecorded(commandId);
        const later = await issueCommand(fx);
        await answered;

        await vi.waitFor(() => expect(transport.written).toHaveLength(2), { timeout: 10_000 });
        expect(transport.written[1]).toBe(later.command!.id);
      });

      runDb.each(SELF_CLAIMING)('$name sent once the result is recorded reaches the agent after the follow-up', async ({ type, prepare }) => {
        const fx = await makeFixture();
        const { commandId, followUp } = await site.seed(fx);
        const send = await prepare(fx);
        transport.hold = (frame) => (frame.type === followUp.type ? sleep(400) : undefined);

        const answered = post(site, fx, commandId);
        await observeRecorded(commandId);
        const later = await send();
        // The send returned, so its frame is out: the follow-up was before it.
        const types = () => transport.written.map((id) => sent().find((each) => each.frame.id === id)!.frame.type);
        expect(types()).toEqual([followUp.type, type]);
        expect(transport.written[1]).toBe(later);
        await answered;
        expect(types()).toHaveLength(2);
      });

      if (site.transport === 'WebSocket') {
        runDb('the agent is acknowledged after the delivery', async () => {
          const fx = await makeFixture();
          const { commandId } = await site.seed(fx);
          let release!: () => void;
          const held = new Promise<void>((resolve) => { release = resolve; });
          transport.hold = () => held;
          try {
            const answered = post(site, fx, commandId);
            await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
            expect(await Promise.race([answered, sleep(500).then(() => 'still waiting')])).toBe('still waiting');
            release();
            expect(await answered).toEqual(accepted(site, commandId));
          } finally {
            release();
          }
        });
      } else {
        // The request transaction is the middleware's and commits after the route has answered.
        runDb('the agent is answered without waiting for the delivery', async () => {
          const fx = await makeFixture();
          const { commandId } = await site.seed(fx);
          let release!: () => void;
          const held = new Promise<void>((resolve) => { release = resolve; });
          transport.hold = () => held;
          try {
            expect(await Promise.race([post(site, fx, commandId), sleep(3_000).then(() => 'still waiting')])).toEqual(accepted(site, commandId));
            await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
          } finally {
            release();
          }
        });
      }

      runDb('a push that reaches no socket leaves the follow-up for the heartbeat; the result stands', async () => {
        const fx = await makeFixture();
        const { commandId, followUp } = await site.seed(fx);
        transport.open = false;

        expect(await post(site, fx, commandId)).toEqual(accepted(site, commandId));

        await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
        await vi.waitFor(async () => expect(await followUpRows(fx, commandId)).toMatchObject([
          { type: followUp.type, status: 'pending', executedAt: null },
        ]), { timeout: 10_000 });
        expect(await rowStatus(commandId)).toBe('completed');
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        expect(sent()).toHaveLength(1);
      });
    });
  }

  describe('order towards one agent', () => {
    const patchInstall = SITES.find((site) => site.type === 'install_patches')!;
    const reasons = () => transport.written.map((id) => sent().find((each) => each.frame.id === id)!.frame.payload.reason);
    const jobs = () => transport.written.map((id) => sent().find((each) => each.frame.id === id)!.frame.payload.patchJobId);

    // The agent keeps the last schedule it receives.
    runDb('a restart scheduled after the one an install owes arrives after it', async () => {
      const fx = await makeFixture();
      const { commandId } = await patchInstall.seed(fx);
      transport.hold = (frame) => (sent().find((each) => each.frame.id === frame.id)!.frame.payload.reason === 'newer' ? undefined : sleep(400));

      const answered = post(patchInstall, fx, commandId);
      await observeRecorded(commandId);
      expect(await executeReboot(fx.deviceId, 'newer', { expectedOrgId: fx.orgId, commitBeforeDelivery: true })).toMatchObject({ success: true });
      await answered;

      expect(reasons()).toEqual(['Reboot policy is always', 'newer']);
    });

    runDb('the restarts of two installs arrive in the order their results were recorded', async () => {
      const fx = await makeFixture();
      const first = await patchInstall.seed(fx);
      const second = await patchInstall.seed(fx);
      const jobOf = async (id: string) =>
        ((await getTestDb().select({ payload: deviceCommands.payload }).from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!.payload as { patchJobId: string }).patchJobId;
      const expected = [await jobOf(first.commandId), await jobOf(second.commandId)];
      transport.hold = (frame) => (sent().find((each) => each.frame.id === frame.id)!.frame.payload.patchJobId === expected[0] ? sleep(400) : undefined);

      const answers = [post(patchInstall, fx, first.commandId)];
      await observeRecorded(first.commandId);
      answers.push(post(patchInstall, fx, second.commandId));
      await Promise.all(answers);

      expect(jobs()).toEqual(expected);
    });

    runDb('a command that waits for its answer (executeCommand) also goes after the follow-up', async () => {
      const fx = await makeFixture();
      const site = SITES[0]!;
      const { commandId } = await site.seed(fx);
      transport.hold = (frame) => (frame.type === 'list_processes' ? undefined : sleep(400));
      await setAgentPresence(fx.agentId, { instanceId: INSTANCE_ID, connectionToken: 'connected' });

      const answered = post(site, fx, commandId);
      await observeRecorded(commandId);
      const answer = await withDbAccessContext(orgContext(fx), () =>
        executeCommand(fx.deviceId, 'list_processes', {}, { userId: fx.userId, timeoutMs: 1_000 }));
      expect(answer).toMatchObject({ status: 'timeout' });
      await answered;

      expect(transport.written).toHaveLength(2);
      expect(sent().find((each) => each.frame.id === transport.written[1])!.frame.type).toBe('list_processes');
    });

    runDb('another agent\'s command does not wait', async () => {
      const [fx, other] = [await makeFixture(), await makeFixture()];
      const { commandId } = await patchInstall.seed(fx);
      transport.hold = (frame) => (frame.type === 'list_processes' ? undefined : sleep(1_500));

      const answered = post(patchInstall, fx, commandId);
      await observeRecorded(commandId);
      const later = await issueCommand(other);
      expect(transport.written).toEqual([later.command!.id]);
      await answered;
    });
  });

  describe('limits of the order', () => {
    const patchInstall = SITES.find((site) => site.type === 'install_patches')!;

    runDb('a delivery that does not end holds a later send for 7 s, then that goes out', async () => {
      const fx = await makeFixture();
      const { commandId, followUp } = await patchInstall.seed(fx);
      const send = await SELF_CLAIMING[0]!.prepare(fx);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      transport.hold = (frame) => (frame.type === followUp.type ? held : undefined);

      const answered = post(patchInstall, fx, commandId);
      try {
        await observeRecorded(commandId);
        const from = Date.now();
        const later = await send();
        expect(transport.written).toEqual([later]);
        expect(Date.now() - from).toBeGreaterThan(5_500);
        expect(Date.now() - from).toBeLessThan(12_000);
        expect(await rowStatus(later)).toBe('sent');
      } finally {
        release();
      }
      await answered;
    }, 30_000);

    runDb('a heartbeat in the window claims the follow-up before a later command', async () => {
      const fx = await makeFixture();
      const { commandId, followUp } = await patchInstall.seed(fx);
      const real = commandResultHandlers[patchInstall.type]!;
      vi.spyOn(commandResultHandlers, patchInstall.type).mockImplementationOnce(async (input) => {
        await real(input); // the push has not started
      });
      await post(patchInstall, fx, commandId);
      const later = await withDbAccessContext(orgContext(fx), () =>
        queueCommandForExecution(fx.deviceId, 'refresh_inventory', {}, { preferHeartbeat: true }));
      // Rewritten, so it is stored after the later row: only its creation time puts it first.
      await getTestDb().update(deviceCommands).set({ payload: sql`${deviceCommands.payload}` })
        .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, followUp.type)));

      const claimed = await withDbAccessContext(orgContext(fx), () =>
        claimPendingCommandsForDevice({ deviceId: fx.deviceId, agentId: fx.agentId, installIncarnation: 1 }, 10, 'agent'));
      expect(claimed.map(({ type }) => type)).toEqual([followUp.type, 'refresh_inventory']);
      expect(claimed[1]!.id).toBe(later.command!.id);
      expect(sent()).toEqual([]);
    });
  });

  describe('the audit policy collection', () => {
    runDb.each(['HTTP', 'WebSocket'] as const)('is claimed by the heartbeat when the process ended before delivering it (%s)', async (transportName) => {
      const site = appliedAuditBaseline(transportName);
      const fx = await makeFixture();
      const { commandId, followUp } = await site.seed(fx);
      const real = commandResultHandlers[site.type];
      vi.spyOn(commandResultHandlers, site.type).mockImplementationOnce(async (input) => {
        const outcome = await real!(input);
        if (outcome?.kind !== 'afterCommit') throw new Error('no delivery was returned');
        return { ...outcome, run: async () => {} };
      });

      expect(await post(site, fx, commandId)).toEqual(accepted(site, commandId));

      expect(sent()).toEqual([]);
      const claimed = await withDbAccessContext(orgContext(fx), () =>
        claimPendingCommandsForDevice({ deviceId: fx.deviceId, agentId: fx.agentId, installIncarnation: 1 }, 10, 'agent'));
      expect(claimed).toMatchObject([{ type: followUp.type, status: 'sent' }]);
    });

    /** Commits the device's move to another organization, on another connection. */
    const moveDevice = async (fx: Fixture) => {
      const other = await setupTestEnvironment();
      await getTestDb().update(devices).set({ orgId: other.organization.id, siteId: other.site.id }).where(eq(devices.id, fx.deviceId));
    };

    // The queued row holds the device row's key lock, so the move itself waits for the commit.
    runDb.each(['HTTP', 'WebSocket'] as const)('a device that changes organization before the result commits gets none under the new one (%s)', async (transportName) => {
      const site = appliedAuditBaseline(transportName);
      const fx = await makeFixture();
      const { commandId } = await site.seed(fx);

      let moved: Promise<void> | undefined;
      await postProbed(site, fx, commandId, async () => {
        moved = moveDevice(fx);
        await Promise.race([moved, sleep(1_000)]);
      });
      await moved;

      await sleep(500);
      expect((await followUpRows(fx, commandId)).map(({ submittedOrgId }) => submittedOrgId)).toEqual([fx.orgId]);
    });

    runDb.each(['HTTP', 'WebSocket'] as const)('nor one that changes organization before the collection is queued (%s)', async (transportName) => {
      const site = appliedAuditBaseline(transportName);
      const fx = await makeFixture();
      const { commandId } = await site.seed(fx);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const real = commandResultHandlers[site.type];
      let queued = false;
      vi.spyOn(commandResultHandlers, site.type).mockImplementationOnce(async (input) => {
        await moveDevice(fx);
        queued = true;
        return real!(input);
      });

      expect(await post(site, fx, commandId)).toEqual(accepted(site, commandId));

      await sleep(500);
      expect(queued).toBe(true);
      expect(sent()).toEqual([]);
      expect(await followUpRows(fx, commandId)).toEqual([]);
      expect(await rowStatus(commandId)).toBe('completed');
    });
  });

  // The agent reports every result on both transports, in no fixed order.
  describe('a result that arrives on both transports', () => {
    const postOn = { HTTP: postHttp, WebSocket: postWs };
    const ORDERS: Array<{ name: string; order: Array<keyof typeof postOn> }> = [
      { name: 'HTTP alone', order: ['HTTP'] },
      { name: 'WebSocket alone', order: ['WebSocket'] },
      { name: 'WebSocket, then HTTP', order: ['WebSocket', 'HTTP'] },
      { name: 'HTTP, then WebSocket', order: ['HTTP', 'WebSocket'] },
    ];
    const collected = {
      status: 'completed', exitCode: 0,
      stdout: JSON.stringify({ osType: 'windows', settings: { 'auditpol:logon': 'success_and_failure' }, raw: { lines: 1 } }),
    };
    const statesOf = (fx: Fixture) => getTestDb()
      .select({ orgId: auditPolicyStates.orgId, settings: auditPolicyStates.settings, raw: auditPolicyStates.raw })
      .from(auditPolicyStates).where(eq(auditPolicyStates.deviceId, fx.deviceId));

    runDb.each(ORDERS)('a collected audit policy is recorded once ($name)', async ({ order }) => {
      const fx = await makeFixture();
      const commandId = await seedSent(fx, 'collect_audit_policy', {});
      for (const name of order) await postOn[name](fx, commandId, collected);
      expect(await statesOf(fx)).toEqual([
        { orgId: fx.orgId, settings: { 'auditpol:logon': 'success_and_failure' }, raw: { lines: 1 } },
      ]);
    });

    runDb('a collected audit policy is recorded once (both at the same time)', async () => {
      const fx = await makeFixture();
      const commandId = await seedSent(fx, 'collect_audit_policy', {});
      await Promise.all([postWs(fx, commandId, collected), postHttp(fx, commandId, collected)]);
      expect(await statesOf(fx)).toHaveLength(1);
    });

    runDb.each(ORDERS)('an applied baseline is followed by one collection ($name)', async ({ order }) => {
      const fx = await makeFixture();
      const { commandId } = await SITES[0]!.seed(fx);
      for (const name of order) await postOn[name](fx, commandId, SITES[0]!.body);
      await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
      await sleep(200);
      expect(sent()).toMatchObject([{ frame: { type: 'collect_audit_policy' }, contextHeld: false }]);
      expect(await followUpRows(fx, commandId)).toHaveLength(1);
    });

    runDb('a failed collection records no policy', async () => {
      const fx = await makeFixture();
      const commandId = await seedSent(fx, 'collect_audit_policy', {});
      await postWs(fx, commandId, { ...collected, status: 'failed', exitCode: 1, error: 'auditpol failed' });
      expect(await statesOf(fx)).toEqual([]);
      expect(await rowStatus(commandId)).toBe('failed');
    });
  });
});
