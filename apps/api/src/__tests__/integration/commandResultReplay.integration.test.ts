/**
 * #14621 W1 — the server tolerance an agent relies on when it keeps a command
 * result until it is acknowledged and replays it on reconnect. Pins behaviour
 * that already exists; no production code changed with it.
 *
 * Real Postgres, the real socket handler and the real REST result route (only
 * agentAuthMiddleware's token half is stubbed; its org DB context is
 * reproduced). The one mock counts calls of the filesystem result handler, which
 * both transports reach, and passes them through.
 */
import './setup';

import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const filesystemHandler = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../routes/agents/helpers', async (importActual) => {
  const actual = await importActual<typeof import('../../routes/agents/helpers')>();
  return {
    ...actual,
    handleFilesystemAnalysisCommandResult: (
      ...args: Parameters<typeof actual.handleFilesystemAnalysisCommandResult>
    ) => {
      filesystemHandler.calls.push(args[0].id);
      return actual.handleFilesystemAnalysisCommandResult(...args);
    },
  };
});

import { withDbAccessContext } from '../../db';
import {
  deviceCommands,
  deviceFilesystemScanState,
  deviceFilesystemSnapshots,
  devices,
} from '../../db/schema';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { commandResultHandlers } from '../../services/commandResultHandlers';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Fixture {
  orgId: string;
  partnerId: string;
  siteId: string;
  deviceId: string;
  agentId: string;
  userId: string;
}

async function makeFixture(): Promise<Fixture> {
  const env = await setupTestEnvironment();
  const agentId = `agent-replay-${randomUUID()}`;
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId: env.organization.id,
      siteId: env.site.id,
      agentId,
      hostname: `replay-${agentId.slice(-8)}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
      enrolledAt: new Date(),
    })
    .returning({ id: devices.id });
  if (!device) throw new Error('fixture: no device');
  return {
    orgId: env.organization.id,
    partnerId: env.partner.id,
    siteId: env.site.id,
    deviceId: device.id,
    agentId,
    userId: env.user.id,
  };
}

async function seedSent(fx: Fixture, type: string, payload: Record<string, unknown> = {}): Promise<string> {
  const [row] = await getTestDb()
    .insert(deviceCommands)
    .values({
      deviceId: fx.deviceId,
      type,
      payload,
      status: 'sent',
      targetRole: 'agent',
      createdBy: fx.userId,
      executedAt: new Date(),
    })
    .returning({ id: deviceCommands.id });
  return row!.id;
}

const PENDING_DIRS = [{ path: 'D:\\big', depth: 2 }];

/** A baseline scan whose result writes a snapshot and scan state, and queues the next scan. */
const seedScan = (fx: Fixture) =>
  seedSent(fx, 'filesystem_analysis', {
    path: 'D:\\', scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 1, maxDepth: 12,
  });

const scanResult = (filesScanned: number, pendingDirs = PENDING_DIRS) => ({
  status: 'completed',
  exitCode: 0,
  stdout: JSON.stringify({ path: 'D:\\', partial: true, summary: { filesScanned }, checkpoint: { pendingDirs } }),
});

const RESTART_RESULT = { status: 'completed', exitCode: 0, stdout: 'service restarted', durationMs: 1200 };

const rowsOfDevice = (fx: Fixture) =>
  getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, fx.deviceId));

async function row(commandId: string) {
  const [found] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, commandId));
  return found!;
}

/** Everything a scan result touches: every command row of the device, its snapshots and its scan state. */
async function scanEffects(fx: Fixture) {
  const commands = await rowsOfDevice(fx);
  return {
    // A queued follow-up may be claimed by a socket that opens later; its delivery state is not the point.
    commands: commands
      .map((c) => ({
        id: c.id,
        type: c.type,
        payload: c.payload,
        result: c.result,
        completedAt: c.completedAt,
        status: c.status === 'completed' || c.status === 'failed' ? c.status : 'open',
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    snapshots: await getTestDb()
      .select()
      .from(deviceFilesystemSnapshots)
      .where(eq(deviceFilesystemSnapshots.deviceId, fx.deviceId)),
    scanState: await getTestDb()
      .select()
      .from(deviceFilesystemScanState)
      .where(eq(deviceFilesystemScanState.deviceId, fx.deviceId)),
  };
}

type Answer = { type: string; code?: string; commandId?: string };

/** A socket of the agent through the real handlers. `send` resolves with the frames that answer it. */
async function openSocket(fx: Fixture) {
  const frames: Answer[] = [];
  const ws = {
    readyState: 1,
    send: (data: string) => { frames.push(JSON.parse(data) as Answer); },
    close: () => {},
  } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(fx.agentId, {
    agentId: fx.agentId,
    siteId: fx.siteId,
    installIncarnation: 1,
    deviceId: fx.deviceId,
    orgId: fx.orgId,
    partnerId: fx.partnerId,
  });
  await handlers.onOpen({}, ws);
  openSockets.push(async () => { await handlers.onClose({}, ws); });
  return {
    async send(commandId: string, body: Record<string, unknown>): Promise<Answer[]> {
      frames.length = 0;
      await handlers.onMessage(
        { data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent,
        ws,
      );
      return frames.filter((frame) => frame.type === 'ack' || frame.type === 'error');
    },
  };
}
const openSockets: Array<() => Promise<void>> = [];

const ack = (commandId: string) => [{ type: 'ack', commandId }];

async function postRest(
  fx: Fixture,
  commandId: string,
  body: Record<string, unknown>,
  installIncarnation = 1,
): Promise<[number, unknown]> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation,
      deviceId: fx.deviceId,
      agentId: fx.agentId,
      orgId: fx.orgId,
      partnerId: fx.partnerId,
      siteId: fx.siteId,
      role: 'agent',
    });
    await withDbAccessContext(
      {
        scope: 'organization',
        orgId: fx.orgId,
        accessibleOrgIds: [fx.orgId],
        accessiblePartnerIds: [],
        currentPartnerId: fx.partnerId,
      },
      () => next(),
    );
  });
  app.route('/agents', commandsRoutes);
  const res = await app.request(`/agents/${fx.agentId}/commands/${commandId}/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return [res.status, await res.json()];
}

const OK: [number, unknown] = [200, { success: true }];

describe('a command result the agent replays (#14621 W1)', () => {
  beforeEach(() => { filesystemHandler.calls.length = 0; });
  afterEach(async () => {
    for (const close of openSockets.splice(0)) await close();
    vi.restoreAllMocks();
  });

  runDb('the same command_result twice on one socket records one terminal row and answers ack both times', async () => {
    const fx = await makeFixture();
    const commandId = await seedSent(fx, 'restart_service', { name: 'spooler' });
    const socket = await openSocket(fx);

    expect(await socket.send(commandId, RESTART_RESULT)).toEqual(ack(commandId));
    const recorded = await row(commandId);
    expect(recorded.status).toBe('completed');

    expect(await socket.send(commandId, RESTART_RESULT)).toEqual(ack(commandId));
    expect(await rowsOfDevice(fx)).toEqual([recorded]);
  });

  runDb('a result for a row already terminal is acked and changes nothing, runs no per-type handler and queues no follow-up', async () => {
    for (const transport of ['ws', 'rest'] as const) {
      filesystemHandler.calls.length = 0;
      const fx = await makeFixture();
      const commandId = await seedScan(fx);
      const socket = transport === 'ws' ? await openSocket(fx) : undefined;
      const deliver = async (body: Record<string, unknown>) =>
        expect(socket ? await socket.send(commandId, body) : await postRest(fx, commandId, body))
          .toEqual(socket ? ack(commandId) : OK);

      // Positive control: the first result runs the handler, which writes and queues the next scan.
      await deliver(scanResult(3));
      expect(filesystemHandler.calls).toEqual([commandId]);
      const first = await scanEffects(fx);
      expect(first.commands).toHaveLength(2);
      expect(first.commands.find((c) => c.id === commandId)!.status).toBe('completed');
      expect(first.commands.find((c) => c.id !== commandId)).toMatchObject({ type: 'filesystem_analysis', status: 'open' });
      expect(first.snapshots).toHaveLength(1);
      expect(first.scanState).toHaveLength(1);

      // A second success with other content, then a failure: neither is applied.
      await deliver(scanResult(999, [{ path: 'D:\\other', depth: 4 }]));
      await deliver({ status: 'failed', exitCode: 9, stdout: 'should not win', error: 'should not win' });

      expect(filesystemHandler.calls).toEqual([commandId]);
      expect(await scanEffects(fx)).toEqual(first);
    }
  });

  runDb('the REST result twice answers 200 twice and records one terminal row', async () => {
    const fx = await makeFixture();
    const commandId = await seedSent(fx, 'restart_service', { name: 'spooler' });

    expect(await postRest(fx, commandId, RESTART_RESULT)).toEqual(OK);
    const recorded = await row(commandId);
    expect(recorded.status).toBe('completed');

    expect(await postRest(fx, commandId, RESTART_RESULT)).toEqual(OK);
    expect(await rowsOfDevice(fx)).toEqual([recorded]);
  });

  runDb("a REST result for an earlier incarnation's row answers 200 {success:true}", async () => {
    const fx = await makeFixture();
    const commandId = await seedScan(fx);
    await getTestDb().execute(sql`
      UPDATE devices
         SET install_incarnation = install_incarnation + 1,
             incarnation_started_at = now(),
             last_reattached_at = now()
       WHERE id = ${fx.deviceId}::uuid`);
    const before = await scanEffects(fx);
    const rowBefore = await row(commandId);
    expect(rowBefore).toMatchObject({ status: 'sent', deviceIncarnation: 1 });

    // Both the new install (incarnation 2) and a request authenticated before the advance.
    expect(await postRest(fx, commandId, scanResult(3), 2)).toEqual(OK);
    expect(await postRest(fx, commandId, scanResult(3), 1)).toEqual(OK);

    expect(await row(commandId)).toEqual(rowBefore);
    expect(await scanEffects(fx)).toEqual(before);
    expect(filesystemHandler.calls).toEqual([]);
  });

  runDb('a REST result for an unknown id answers 404', async () => {
    const fx = await makeFixture();
    // The agent drops the stored result on this exact text (commandNotFoundError
    // in agent/internal/heartbeat/heartbeat.go); a bare proxy 404 does not count.
    expect(await postRest(fx, randomUUID(), RESTART_RESULT)).toEqual([404, { error: 'Command not found' }]);
    expect(await rowsOfDevice(fx)).toEqual([]);
  });

  runDb('two identical results on two sockets of one agent record one terminal row', async () => {
    // A copied disk: two installs with one identity. The newer socket owns the agent.
    const fx = await makeFixture();
    const commandId = await seedScan(fx);
    const older = await openSocket(fx);
    const newer = await openSocket(fx);

    // The superseded socket gets no answer at all, and nothing is recorded from it.
    expect(await older.send(commandId, scanResult(3))).toEqual([]);
    expect((await row(commandId)).status).toBe('sent');
    expect(filesystemHandler.calls).toEqual([]);

    expect(await newer.send(commandId, scanResult(3))).toEqual(ack(commandId));
    const recorded = await scanEffects(fx);
    expect(recorded.commands.find((c) => c.id === commandId)!.status).toBe('completed');

    expect(await older.send(commandId, scanResult(3))).toEqual([]);
    // The other order: the result is recorded, then a newer socket replays it.
    const newest = await openSocket(fx);
    expect(await newest.send(commandId, scanResult(3))).toEqual(ack(commandId));

    expect(await scanEffects(fx)).toEqual(recorded);
    expect(filesystemHandler.calls).toEqual([commandId]);
  });

  runDb.each(['ws', 'rest'] as const)('one result on both transports (%s first) records one terminal row and runs the handler once', async (firstTransport) => {
    const fx = await makeFixture();
    const commandId = await seedScan(fx);
    const socket = await openSocket(fx);
    const viaWs = async () => expect(await socket.send(commandId, scanResult(3))).toEqual(ack(commandId));
    const viaRest = async () => expect(await postRest(fx, commandId, scanResult(3))).toEqual(OK);
    const [first, second] = firstTransport === 'ws' ? [viaWs, viaRest] : [viaRest, viaWs];

    await first();
    const recorded = await scanEffects(fx);
    expect(recorded.commands).toHaveLength(2);
    await second();

    expect(await scanEffects(fx)).toEqual(recorded);
    expect(filesystemHandler.calls).toEqual([commandId]);
  });

  // The exception to "no per-type handler": cleanup evidence supplements a
  // terminal run, on every replay, without touching the command row.
  runDb('a replayed cleanup result leaves the terminal row alone but runs the cleanup evidence handler again', async () => {
    const handler = vi.spyOn(commandResultHandlers, 'system_cleanup_run').mockResolvedValue(undefined);
    const fx = await makeFixture();
    const commandId = await seedSent(fx, 'system_cleanup_run', { runId: randomUUID() });
    const socket = await openSocket(fx);

    expect(await socket.send(commandId, RESTART_RESULT)).toEqual(ack(commandId));
    const recorded = await row(commandId);
    expect(handler).toHaveBeenCalledTimes(1);

    expect(await socket.send(commandId, RESTART_RESULT)).toEqual(ack(commandId));
    expect(await postRest(fx, commandId, RESTART_RESULT)).toEqual(OK);
    expect(handler).toHaveBeenCalledTimes(3);
    expect(await row(commandId)).toEqual(recorded);
  });
});
