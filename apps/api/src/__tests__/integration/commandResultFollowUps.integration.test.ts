/**
 * Integration test for #14401 (#13656 W2e): a command the API sends to an agent
 * because of a command result goes out only after the transaction that recorded
 * the result has committed, with no DB context held. Otherwise, with a second
 * API process, the relay refuses it and it waits for a heartbeat.
 *
 * Every follow-up a result can cause, on each transport that causes it:
 *   - an applied audit policy baseline: `collect_audit_policy` (HTTP)
 *   - a filesystem baseline with directories left: the next `filesystem_analysis` (HTTP and WebSocket)
 *   - a patch install that owes a restart: `schedule_reboot` (WebSocket)
 *
 * The result paths, the queue, the claim and Postgres are real. Only the
 * transport is replaced: it records what it was asked to send, whether a DB
 * context was held, and what another connection could see at that moment.
 *
 * The `same command, payload and rows` cases hold the answers of the code
 * before this change: they passed on it unmodified.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, ne } from 'drizzle-orm';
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
  outcome: { status: 'sent', via: 'local' } as { status: string; via?: string },
  gate: undefined as Promise<void> | undefined,
  probe: undefined as ((frame: { id: string }) => Promise<{ resultStatus?: string; followUpStatus?: string }>) | undefined,
}));

vi.mock('../../services/agentCommandRelay', async (importActual) => {
  const actual = await importActual<typeof import('../../services/agentCommandRelay')>();
  const { hasDbAccessContext } = await import('../../db');
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: { id: string }) => {
      const contextHeld = hasDbAccessContext();
      transport.sent.push({ agentId, frame, contextHeld, ...(await transport.probe?.(frame)) });
      await transport.gate;
      return transport.outcome;
    },
  };
});

import './setup';
import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { withDbAccessContext } from '../../db';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { commandResultHandlers } from '../../services/commandResultHandlers';
import { deviceCommands, deviceFilesystemScanState, devices, patchJobResults, patchJobs } from '../../db/schema';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sent = () => transport.sent as Sent[];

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

/** Every command of the device but the one the result answers. */
function followUpRows(fx: Fixture, resultCommandId: string) {
  return getTestDb()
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
  const ws = { send: (data: string) => answers.push(JSON.parse(data)) } as unknown as Parameters<
    ReturnType<typeof createAgentWsHandlers>['onMessage']
  >[1];
  const handlers = createAgentWsHandlers(fx.agentId, {
    agentId: fx.agentId, siteId: fx.siteId, installIncarnation: 1, deviceId: fx.deviceId, orgId: fx.orgId, partnerId: fx.partnerId,
  });
  await handlers.onOpen({}, ws);
  answers.length = 0;
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, ws);
  await handlers.onClose({}, ws);
  return answers;
}

/** The real HTTP route under the request-long org context agentAuthMiddleware opens. `rollBack` fails that transaction after the handler. */
async function postHttp(fx: Fixture, commandId: string, body: Record<string, unknown>, rollBack = false): Promise<unknown[]> {
  const app = new Hono();
  app.onError((_err, c) => c.json({ error: 'request transaction failed' }, 500));
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1, deviceId: fx.deviceId, agentId: fx.agentId, orgId: fx.orgId, partnerId: fx.partnerId, siteId: fx.siteId, role: 'agent',
    });
    await withDbAccessContext(
      { scope: 'organization', orgId: fx.orgId, accessibleOrgIds: [fx.orgId], accessiblePartnerIds: [], currentPartnerId: fx.partnerId },
      async () => {
        await next();
        if (rollBack) throw new Error('the request transaction does not commit');
      },
    );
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

const SITES: Site[] = [
  {
    name: 'applied audit policy baseline', transport: 'HTTP', type: 'apply_audit_policy_baseline',
    seed: async (fx) => ({
      commandId: await seedSent(fx, 'apply_audit_policy_baseline', { settings: {} }),
      followUp: { type: 'collect_audit_policy', payload: {}, createdBy: null },
    }),
    body: { status: 'completed', exitCode: 0, stdout: '{}' },
  },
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
const accepted = (site: Site, commandId: string) =>
  (site.transport === 'HTTP' ? [200, { success: true }] : [{ type: 'ack', commandId }]);
const label = (site: Site) => `${site.name} (${site.transport})`;

describe('a command that follows a command result (#14401)', () => {
  beforeEach(() => {
    transport.sent.length = 0;
    transport.outcome = { status: 'sent', via: 'local' };
    transport.gate = undefined;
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

        if (site.transport === 'HTTP') {
          expect(await postHttp(fx, commandId, site.body, true)).toEqual([500, { error: 'request transaction failed' }]);
          expect(await rowStatus(commandId)).toBe('sent');
        } else {
          const real = commandResultHandlers[site.type]!;
          vi.spyOn(commandResultHandlers, site.type).mockImplementationOnce(async (input) => {
            await real(input);
            throw new Error('a later write of the same transaction fails');
          });
          expect(await postWs(fx, commandId, site.body)).toMatchObject([{ type: 'error', code: 'RESULT_PROCESSING_FAILED' }]);
          expect(await rowStatus(commandId)).toBe('failed');
        }

        await new Promise((resolve) => { setTimeout(resolve, 300); });
        expect(sent()).toEqual([]);
        expect(await followUpRows(fx, commandId)).toEqual([]);
      });

      runDb('the agent is answered without waiting for the delivery', async () => {
        const fx = await makeFixture();
        const { commandId } = await site.seed(fx);
        let release!: () => void;
        transport.gate = new Promise((resolve) => { release = resolve; });
        try {
          const answer = await Promise.race([
            post(site, fx, commandId),
            new Promise((resolve) => { setTimeout(() => resolve('still waiting for the delivery'), 3_000); }),
          ]);
          expect(answer).toEqual(accepted(site, commandId));
          await vi.waitFor(() => expect(sent()).toHaveLength(1), { timeout: 10_000 });
        } finally {
          release();
        }
      });

      runDb('a push that reaches no socket leaves the follow-up for the heartbeat; the result stands', async () => {
        const fx = await makeFixture();
        const { commandId, followUp } = await site.seed(fx);
        transport.outcome = { status: 'offline' };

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
});
