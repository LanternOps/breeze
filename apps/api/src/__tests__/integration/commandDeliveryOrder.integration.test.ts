/**
 * The order in which an agent gets its commands while delivery records fail
 * (#14621). An agent keeps the last restart schedule it receives, so an older
 * command must never arrive after a newer one because its record timed out.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandDeliveryOrder.integration.test.ts
 */
import './setup';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { devices } from '../../db/schema';
import * as agentWs from '../../routes/agentWs';
import { COMMAND_DELIVERY_RECORD_WAIT_MS } from '../../services/commandDeliveryRecord';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { getRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let agentId: string;
let deviceId: string;
let installIncarnation: number;
/** Opens the agent's socket; one that is open already is replaced, as by a reconnect. */
let connect: (connectionToken: string) => void;
/** What reached the agent, in order: over the socket, then by heartbeat. */
let received: string[];

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const partner = await createPartner({});
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  deviceId = (await insertDevice(org.id, site.id)).id;
  const [row] = await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId)).returning();
  agentId = row!.agentId!;
  installIncarnation = row!.installIncarnation;
  received = [];
  connect = (connectionToken) => {
    agentWs.registerConnection(agentId, {
      readyState: 1,
      send: (frame: string) => { received.push(JSON.parse(frame).payload.n); },
      close: vi.fn(),
    } as never, {
      partnerId: partner.id, trustState: 'trusted', connectionToken, presenceEpoch: 5,
      identity: { deviceId, orgId: org.id, siteId: site.id, partnerId: partner.id } as never,
    });
  };
  connect('token-1');
  await getRedis()!.ping();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** As a route does it: the row commits, then the push goes out. */
async function scheduleRestart(n: string): Promise<string> {
  const queued = await withSystemDbAccessContext(() => dispatchDeviceCommand({
    deviceId, type: 'schedule_reboot', payload: { n, delayMinutes: 5 }, deferDelivery: true,
  }));
  if (!queued.ok) throw new Error(queued.error);
  const delivered = queued.deliver ? await queued.deliver() : queued;
  return delivered.ok ? delivered.delivery : delivered.code;
}

async function heartbeat(): Promise<void> {
  const claimed = await withSystemDbAccessContext(() =>
    claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation }, 10, 'agent'));
  received.push(...claimed.map(({ payload }) => (payload as { n: string }).n));
}

/** The first record to be written waits for `go`. */
function holdFirstRecord(): { reached: Promise<void>; go: () => void } {
  const client = getRedis()!;
  const evalScript = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let go!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  let first = true;
  vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
    if (first && args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:'))) {
      first = false;
      reach();
      await gate;
    }
    return evalScript(...args);
  }) as never);
  return { reached, go };
}

/** Queued and claimed; `write` sends it on the socket, and gives the claim back when nothing was sent, as a relay does. */
async function claimRestart(n: string) {
  const queued = await withSystemDbAccessContext(() => dispatchDeviceCommand({
    deviceId, type: 'schedule_reboot', payload: { n, delayMinutes: 5 }, deferDelivery: true,
  }));
  if (!queued.ok) throw new Error(queued.error);
  const { id } = queued.command;
  const claim = await withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
  if (claim.status !== 'claimed') throw new Error(claim.status);
  return async (stillWanted?: () => boolean, beforeRelease?: () => Promise<void>) => {
    const written = await agentWs.writeCommandToLocalSocket(
      agentId, { id, type: 'schedule_reboot', payload: { n } }, { recordUnder: claim.recordUnder, stillWanted });
    await beforeRelease?.();
    if (written !== 'written') await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(id, claim.executedAt));
    return written;
  };
}

describe('two restart schedules while Redis stalls longer than a record waits', () => {
  it.each(['off', 'on'])('the agent gets the older one first, switch %s', async (stage) => {
    vi.stubEnv('COMMAND_RECONCILE', stage);
    await getTestRedis().call('CLIENT', 'PAUSE', String(COMMAND_DELIVERY_RECORD_WAIT_MS + 200), 'ALL');
    const older = scheduleRestart('older');
    await sleep(COMMAND_DELIVERY_RECORD_WAIT_MS - 150); // its record would be back in time
    const newer = scheduleRestart('newer');
    await Promise.all([older, newer]);
    await sleep(300);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('one queued just after the older record failed, before its claim was given back, waits too', async () => {
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    const client = getRedis()!;
    const evalScript = client.eval.bind(client);
    let failOnce = true;
    vi.spyOn(client, 'eval').mockImplementation(((...args: unknown[]) => {
      if (failOnce && args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:'))) {
        failOnce = false;
        return Promise.reject(new Error('injected Redis error'));
      }
      return (evalScript as (...a: unknown[]) => unknown)(...args);
    }) as never);
    // The newer one is written straight to the socket: its device read and claim
    // ran while the older row was still claimed.
    const older = scheduleRestart('older');
    await vi.waitFor(() => expect(failOnce).toBe(false), { interval: 1 });
    const newer = await agentWs.writeCommandToLocalSocket(agentId, {
      id: '11111111-1111-4111-8111-111111111111', type: 'schedule_reboot', payload: { n: 'newer' },
    }, { recordUnder: new Date() });
    expect(newer).toBe('not_recorded');
    await older;
    await heartbeat();
    expect(received).toEqual(['older']);
  });
});

describe('a restart schedule whose deadline passes while its record is written', () => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', 'on'); });

  it('one that was already waiting behind it goes with it to the heartbeat', async () => {
    const [writeOlder, writeNewer] = [await claimRestart('older'), await claimRestart('newer')];
    const record = holdFirstRecord();
    let inTime = true;
    const older = writeOlder(() => inTime);
    await record.reached;
    const newer = writeNewer();
    inTime = false;
    record.go();
    expect(await Promise.all([older, newer])).toEqual(['withdrawn', 'not_recorded']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('one that comes before its claim was given back does too', async () => {
    const [writeOlder, writeNewer] = [await claimRestart('older'), await claimRestart('newer')];
    let newer: string | undefined;
    const older = await writeOlder(() => false, async () => { newer = await writeNewer(); });
    expect([older, newer]).toEqual(['withdrawn', 'not_recorded']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });
});

describe('two restart schedules when the socket is replaced while the older one waits for its record', () => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', 'on'); });

  it('the newer one, sent meanwhile on the new socket, goes with the older one to the heartbeat', async () => {
    const record = holdFirstRecord();
    const older = scheduleRestart('older');
    await record.reached;
    connect('token-2');
    const newer = scheduleRestart('newer');
    await sleep(100); // it has reached the new socket
    record.go();
    expect(await Promise.all([older, newer])).toEqual(['queued_live', 'queued_live']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('so does one that comes before the claim of the older one was given back', async () => {
    const [writeOlder, writeNewer] = [await claimRestart('older'), await claimRestart('newer')];
    const record = holdFirstRecord();
    let newer: string | undefined;
    const older = writeOlder(undefined, async () => { newer = await writeNewer(); });
    await record.reached;
    connect('token-2');
    record.go();
    expect([await older, newer]).toEqual(['not_connected', 'not_recorded']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });
});
