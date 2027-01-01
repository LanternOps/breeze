/**
 * Every path that hands a command to an agent records it first (#14621 W5a),
 * on real Redis and Postgres: the socket write (local, relayed, one-shot and
 * with one API process) and the claims a heartbeat or a command poll returns.
 * The record itself is commandDeliveryRecord.integration.test.ts.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandDeliveryHandOff.integration.test.ts
 */
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { AGENT_SESSION_HEADER } from '@breeze/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The statements of the API's own pool, while a test records them.
const recorder = vi.hoisted(() => ({ statements: null as string[] | null }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  const original = actual.default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => original(url, {
    ...options,
    ...(options?.connection?.application_name === 'breeze-api'
      ? { debug: (_connection: number, query: string) => { recorder.statements?.push(query); } }
      : {}),
  });
  return { ...actual, default: Object.assign(wrapped, original) };
});

import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices } from '../../db/schema';
import * as agentWs from '../../routes/agentWs';
import { processAgentCommandRelayJob } from '../../jobs/agentCommandRelayWorker';
import { setAgentPresence } from '../../services/agentPresence';
import { dispatchClaimedCommandOnce, dispatchCommandToAgent, pollRelayAck, sealRelayCommand } from '../../services/agentCommandRelay';
import { dispatch as routedDispatch, sendIfConnected } from '../../services/agentRouting';
import {
  COMMAND_DELIVERY_RECORD_WAIT_MS,
  deviceHasOpenSentCommands,
  readCommandDeliveries,
  recordedUnderClaim,
} from '../../services/commandDeliveryRecord';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { executeCommand } from '../../services/commandQueue';
import { getCommandTimeoutMs } from '../../services/commandTimeouts';
import { dispatchDeviceCommandWithSystemPrecheck } from '../../services/dispatchDeviceCommand';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { getRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

const HOUR = 3_600_000;
const ORG = '11111111-aaaa-4111-8111-111111111111';
const OTHER_ORG = '22222222-bbbb-4222-8222-222222222222';
const SESSION = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const EPOCH = 1_790_000_000_000_123;
/** The claim the commands below go out under, made with the switch on. */
const CLAIM = { recordUnder: new Date('2027-03-01T10:00:00.123Z') };

let agentId: string;
let frames: string[];
/** What Redis held for the command at the moment `ws.send` ran. */
let recordedAtSend: Array<Promise<string[]>>;

const deliveryKey = (id: string) => `cmd-reconcile:delivery:${id}`;
const command = (over: Partial<agentWs.AgentCommand> = {}): agentWs.AgentCommand =>
  ({ id: randomUUID(), type: 'time_resync', payload: {}, ...over });

function openSocket(over: { orgId?: string; agentSessionId?: string | null; presenceEpoch?: number; connectionToken?: string; send?: (data: string) => void } = {}) {
  const socket = {
    readyState: 1,
    send: over.send ?? ((data: string) => {
      frames.push(data);
      // Issued on another connection before any later command of this process can arrive.
      recordedAtSend.push(getTestRedis().lrange(deliveryKey(JSON.parse(data).id), 0, -1));
    }),
    close: vi.fn(),
  };
  agentWs.registerConnection(agentId, socket, {
    partnerId: 'partner', trustState: 'trusted',
    connectionToken: over.connectionToken ?? 'token-1',
    presenceEpoch: over.presenceEpoch ?? EPOCH,
    agentSessionId: over.agentSessionId === undefined ? SESSION : over.agentSessionId,
    identity: { deviceId: 'd', orgId: over.orgId ?? ORG, siteId: null, partnerId: 'partner' } as never,
  });
  return socket;
}

/** Runs `act` and returns the names of the Redis commands it sent on the shared client. */
async function redisCommandsOf<T>(act: () => Promise<T> | T): Promise<{ result: T; commands: string[] }> {
  const spy = vi.spyOn(getRedis()!, 'sendCommand');
  try {
    const result = await act();
    return { result, commands: spy.mock.calls.map(([c]) => c.name) };
  } finally {
    spy.mockRestore();
  }
}

/** The delivery script fails (or never answers); every other command passes. */
function breakRecords(how: 'fail' | 'hang'): void {
  const client = getRedis()!;
  const original = client.eval.bind(client);
  vi.spyOn(client, 'eval').mockImplementation(((...args: unknown[]) => {
    if (args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:'))) {
      return how === 'fail' ? Promise.reject(new Error('injected Redis error')) : new Promise(() => {});
    }
    return (original as (...a: unknown[]) => unknown)(...args);
  }) as never);
}

/** Every record waits for `release`, and is then written. `waiting` resolves when the first one does. */
function holdRecords(): { release: () => void; waiting: Promise<void> } {
  const client = getRedis()!;
  const original = client.eval.bind(client);
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
    if (args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:'))) {
      started();
      await held;
    }
    return (original as (...a: unknown[]) => unknown)(...args);
  }) as never);
  return { release, waiting };
}

/** Runs the relay owner's job for a command, as it arrives from another process. */
const relay = async (cmd: agentWs.AgentCommand, recordUnder: Date | null = CLAIM.recordUnder) => {
  await setAgentPresence(agentId, { instanceId: INSTANCE_ID, connectionToken: 'token-1' } as never);
  const relayId = randomUUID();
  const expiresAt = Date.now() + 10_000;
  const sealedCommand = sealRelayCommand(cmd, { agentId, commandId: cmd.id, targetInstanceId: INSTANCE_ID, expiresAt });
  await processAgentCommandRelayJob({
    name: 'relay-send',
    data: { relayId, agentId, commandId: cmd.id, targetInstanceId: INSTANCE_ID, connectionToken: 'token-1', expiresAt, sealedCommand, ...(recordUnder ? { recordUnderMs: recordUnder.getTime() } : {}) },
  } as never);
  return pollRelayAck(relayId, 1_000);
};

beforeEach(() => {
  agentId = `agent-handoff-${randomUUID().slice(0, 8)}`;
  frames = [];
  recordedAtSend = [];
  vi.stubEnv('COMMAND_RECONCILE', 'on');
  vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the socket write', () => {
  it('records the connection\'s session and epoch, before the frame is written', async () => {
    openSocket();
    const cmd = command();
    expect(await agentWs.writeCommandToLocalSocket(agentId, cmd, CLAIM)).toBe('written');

    expect(frames).toEqual([JSON.stringify(cmd)]);
    expect(await recordedAtSend[0]).toHaveLength(1);
    expect(await readCommandDeliveries(cmd.id)).toEqual([
      { sessionId: SESSION, epoch: EPOCH, transport: 'ws', claimedAtMs: CLAIM.recordUnder.getTime(), atMs: expect.any(Number) },
    ]);
    expect(await getTestRedis().hkeys(`cmd-reconcile:session:${agentId}:${SESSION}`)).toEqual([`open:${EPOCH}`]);
  });

  it('the record expires at the command\'s deadline plus one hour', async () => {
    openSocket();
    const cmd = command({ type: 'script', payload: { timeoutSeconds: 600 } });
    await agentWs.writeCommandToLocalSocket(agentId, cmd, CLAIM);
    const expected = getCommandTimeoutMs('script', { timeoutSeconds: 600 }) + HOUR;
    const ttl = await getTestRedis().pttl(deliveryKey(cmd.id));
    expect(ttl).toBeGreaterThan(expected - 60_000);
    expect(ttl).toBeLessThanOrEqual(expected);
  });

  it('a connection without the session header records sessionId null', async () => {
    openSocket({ agentSessionId: null });
    const cmd = command();
    expect(await agentWs.writeCommandToLocalSocket(agentId, cmd, CLAIM)).toBe('written');
    expect(await readCommandDeliveries(cmd.id)).toEqual([
      { sessionId: null, epoch: EPOCH, transport: 'ws', claimedAtMs: CLAIM.recordUnder.getTime(), atMs: expect.any(Number) },
    ]);
  });

  it('a second write appends a second delivery', async () => {
    const cmd = command();
    openSocket();
    await agentWs.writeCommandToLocalSocket(agentId, cmd, CLAIM);
    const next = randomUUID();
    openSocket({ agentSessionId: next, presenceEpoch: EPOCH + 5 });
    await agentWs.writeCommandToLocalSocket(agentId, cmd, CLAIM);
    expect((await readCommandDeliveries(cmd.id))!.map((d) => [d.sessionId, d.epoch])).toEqual([[SESSION, EPOCH], [next, EPOCH + 5]]);
  });

  it.each(['fail', 'hang'] as const)('a record that cannot be written (%s) writes no frame, within the bound', async (how) => {
    const socket = openSocket();
    breakRecords(how);
    const started = performance.now();
    expect(await agentWs.writeCommandToLocalSocket(agentId, command(), CLAIM)).toBe('not_recorded');
    expect(performance.now() - started).toBeLessThan(COMMAND_DELIVERY_RECORD_WAIT_MS + 1_000);
    expect(frames).toEqual([]);
    expect(socket.close).not.toHaveBeenCalled();
    expect(agentWs.isAgentConnected(agentId)).toBe(true);
  });

  it.each([
    ['closing', (socket: { readyState: number }) => { socket.readyState = 2; }],
    ['replaced by a newer socket', () => { openSocket({ connectionToken: 'token-2', agentSessionId: randomUUID() }); }],
  ])('a socket %s while the record was written gets no frame', async (_name, change) => {
    const socket = openSocket();
    const pending = agentWs.writeCommandToLocalSocket(agentId, command(), CLAIM);
    change(socket);
    expect(await pending).toBe('not_connected');
    expect(frames).toEqual([]);
  });

  it('one whose socket was replaced can be tried again at once on the new socket; one that waited behind it cannot', async () => {
    openSocket({ connectionToken: 'token-0' });
    const { release, waiting } = holdRecords();
    const [first, second] = [command(), command()];
    const pending = [first, second].map((cmd) => agentWs.writeCommandToLocalSocket(agentId, cmd, CLAIM));
    await waiting;
    openSocket();
    release();
    expect(await Promise.all(pending)).toEqual(['not_connected', 'not_recorded']);
    expect(await agentWs.writeCommandToLocalSocket(agentId, second, CLAIM)).toBe('not_recorded');
    expect(await agentWs.writeCommandToLocalSocket(agentId, first, CLAIM)).toBe('written');
    expect(await agentWs.writeCommandToLocalSocket(agentId, second, CLAIM)).toBe('not_recorded');
    expect(frames.map((frame) => JSON.parse(frame).id)).toEqual([first.id]);
  });

  describe('while a command given back waits for the heartbeat', () => {
    const write = (type: string) => agentWs.writeCommandToLocalSocket(agentId, command({ type }), CLAIM);
    /** The agent reconnects while the first of these waits for its record; the others are queued behind it. */
    async function givenBack(...types: string[]): Promise<agentWs.LocalCommandWrite[]> {
      openSocket({ connectionToken: 'token-0' });
      const { release, waiting } = holdRecords();
      const written = types.map(async (type) => write(type));
      await waiting;
      openSocket();
      release();
      const answers = await Promise.all(written);
      vi.mocked(getRedis()!.eval).mockRestore();
      return answers;
    }

    it.each([
      ['refresh_inventory', 'list_processes', 'a read holds up nothing'],
      ['refresh_inventory', 'refresh_inventory', 'a read holds up nothing'],
      ['refresh_inventory', 'schedule_reboot', 'a read holds up nothing'],
      ['schedule_reboot', 'file_list', 'nothing holds up a read'],
      ['script', 'file_list', 'nothing holds up a read'],
      ['set_auto_update', 'script', 'a setting holds up only itself'],
      ['set_auto_update', 'apply_browser_policy', 'a setting holds up only itself'],
      ['script', 'set_auto_update', 'a setting is held up only by itself'],
    ])('after %s, %s is written: %s', async (first, next) => {
      expect(await givenBack(first)).toEqual(['not_connected']);
      expect(await write(next)).toBe('written');
    });

    it.each([
      ['schedule_reboot', 'schedule_reboot'],
      ['set_auto_update', 'set_auto_update'],
      ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
      // Not of one type, but the later one is wrong without the earlier one before it.
      ['script', 'script_cancel'],
      ['software_install', 'schedule_reboot'],
      ['stop_service', 'start_service'],
      ['a_type_of_tomorrow', 'script'],
    ])('after %s, %s waits too, whether it was behind it or comes now', async (first, next) => {
      expect(await givenBack(first, 'file_list', next)).toEqual(['not_connected', 'not_connected', 'not_recorded']);
      expect(await write(next)).toBe('not_recorded');
      expect(frames).toEqual([]);
    });
  });

  it('a caller that gave up while the record was written gets no frame', async () => {
    openSocket();
    let wanted = true;
    const pending = agentWs.writeCommandToLocalSocket(agentId, command(), { ...CLAIM, stillWanted: () => wanted });
    wanted = false;
    expect(await pending).toBe('withdrawn');
    expect(frames).toEqual([]);
  });

  it('a frame with no row (a backup or discovery job) makes no record and never waits for one', async () => {
    openSocket();
    breakRecords('hang');
    // Its id is a UUID too: only the claim says there is a row.
    const job = command({ type: 'backup_run', payload: { jobId: randomUUID() } });
    const { commands } = await redisCommandsOf(() => {
      expect(agentWs.writeCommandToLocalSocket(agentId, job)).toBe('written'); // in the caller's tick
    });
    expect(commands).toEqual([]);
    await expect(dispatchCommandToAgent(agentId, job)).resolves.toEqual({ status: 'sent', via: 'local' });
    await expect(routedDispatch(agentId, job)).resolves.toEqual({ status: 'sent', via: 'local' });
    expect(await relay(job, null)).toMatchObject({ status: 'sent' });
    expect(agentWs.sendCommandToAgent(agentId, job)).toBe(true);
    expect(frames).toHaveLength(5);
    expect(await readCommandDeliveries(job.id)).toBeNull();
  });

  it('session-bound frames and probes are written at once, with no record', async () => {
    openSocket();
    const { result, commands } = await redisCommandsOf(() => agentWs.sendCommandToAgent(agentId, { id: 'term-1', type: 'terminal_data', payload: {} }));
    expect(result).toBe(true);
    expect(commands).toEqual([]);
  });

  it('a command claimed with the switch off reaches the socket in the caller\'s tick, with nothing written to Redis', async () => {
    openSocket();
    breakRecords('hang');
    const cmd = command();
    const { result, commands } = await redisCommandsOf(() => {
      const written = agentWs.writeCommandToLocalSocket(agentId, cmd);
      expect(written).toBe('written'); // not a promise
      return written;
    });
    expect(result).toBe('written');
    expect(commands).toEqual([]);
    expect(frames).toHaveLength(1);
    expect(await readCommandDeliveries(cmd.id)).toBeNull();
  });
});

describe('a write bound to one connection (a reconcile re-send)', () => {
  const resend = (confirm: () => Promise<boolean>, over: { connectionToken?: string } = {}) => {
    const cmd = { ...command(), redeliveryOf: randomUUID() };
    return { cmd, written: agentWs.writeCommandToLocalSocket(agentId, cmd, { ...CLAIM, only: { connectionToken: 'token-1', confirm, ...over } }) };
  };

  it('is confirmed after its delivery is on record, and then written', async () => {
    openSocket();
    let recorded: unknown;
    const { cmd, written } = resend(async () => { recorded = await readCommandDeliveries(cmd.id); return true; });
    expect(await written).toBe('written');
    expect(recorded).toHaveLength(1);
    expect(frames.map((frame) => JSON.parse(frame))).toEqual([cmd]);
  });

  it('is not written without the word: a no, and an error, which is reported', async () => {
    openSocket();
    expect(await resend(async () => false).written).toBe('withdrawn');
    expect(await resend(async () => { throw new Error('injected'); }).written).toBe('withdrawn');
    expect(frames).toEqual([]);
    expect(vi.mocked(console.error).mock.calls.filter(([message]) => String(message).includes('last check before the re-send'))).toHaveLength(1);
  });

  it('a word that does not come counts as a no, and one that comes too late is reported', async () => {
    openSocket();
    let say!: (yes: boolean) => void;
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => { asked = resolve; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { cmd, written } = resend(() => { asked(); return new Promise((resolve) => { say = resolve; }); });
      await reached;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await written).toBe('withdrawn');
      say(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(frames).toEqual([]);
      expect(vi.mocked(console.error).mock.calls.some(([message]) => String(message).includes(`${cmd.id} was marked as re-sent too late`))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['closed', (socket: { readyState: number }) => { socket.readyState = 2; }],
    ['was replaced', () => { openSocket({ connectionToken: 'token-2' }); }],
  ])('a socket that %s while the word was awaited gets no frame, and neither does another', async (_name, change) => {
    const socket = openSocket();
    expect(await resend(async () => { change(socket); return true; }).written).toBe('not_connected');
    expect(frames).toEqual([]);
  });

  it('is not even asked for on another connection, or without a claim to record it under', async () => {
    openSocket();
    const confirm = vi.fn(async () => true);
    expect(await resend(confirm, { connectionToken: 'token-2' }).written).toBe('not_connected');
    expect(await agentWs.writeCommandToLocalSocket(agentId, command(), { only: { connectionToken: 'token-1', confirm } })).toBe('not_recorded');
    expect(confirm).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
  });

  it.each([
    ['its record failed', () => breakRecords('fail'), async () => true, 'not_recorded'],
    ['its connection was replaced', () => {}, async () => { openSocket({ connectionToken: 'token-2' }); return true; }, 'not_connected'],
    ['the word was no', () => {}, async () => false, 'withdrawn'],
  ])('holds up no other command when %s: its own row stays as it is', async (_name, before, confirm, why) => {
    openSocket();
    before();
    expect(await resend(confirm).written).toBe(why);
    vi.restoreAllMocks();
    expect(await agentWs.writeCommandToLocalSocket(agentId, command(), CLAIM)).toBe('written');
  });

  it('is not held up by a command that was given back when the connection before this one ended', async () => {
    openSocket({ connectionToken: 'token-0' });
    const { release, waiting } = holdRecords();
    const lost = agentWs.writeCommandToLocalSocket(agentId, command(), CLAIM);
    await waiting;
    openSocket();
    const behind = resend(async () => true);
    const behindBoth = agentWs.writeCommandToLocalSocket(agentId, command(), CLAIM);
    release();
    expect(await Promise.all([lost, behind.written, behindBoth])).toEqual(['not_connected', 'written', 'not_recorded']);
    const after = resend(async () => true);
    expect(await after.written).toBe('written');
    expect(await agentWs.writeCommandToLocalSocket(agentId, command(), CLAIM)).toBe('not_recorded');
    expect(frames.map((frame) => JSON.parse(frame).id)).toEqual([behind.cmd.id, after.cmd.id]);
  });

  it('a command behind it waits for the word, so it never overtakes', async () => {
    openSocket();
    let say!: (yes: boolean) => void;
    const { cmd, written } = resend(() => new Promise((resolve) => { say = resolve; }));
    const next = command();
    const behind = agentWs.writeCommandToLocalSocket(agentId, next, CLAIM);
    await vi.waitFor(() => expect(say).toBeDefined());
    await vi.waitFor(async () => expect(await readCommandDeliveries(next.id)).toHaveLength(1));
    expect(frames).toEqual([]);
    say(true);
    expect(await Promise.all([written, behind])).toEqual(['written', 'written']);
    expect(frames.map((frame) => JSON.parse(frame).id)).toEqual([cmd.id, next.id]);
  });
});

describe('the paths to the socket write', () => {
  it('the facade: a failed record is an infrastructure error, nothing sent', async () => {
    openSocket();
    const cmd = command();
    await expect(dispatchCommandToAgent(agentId, cmd, CLAIM)).resolves.toEqual({ status: 'sent', via: 'local' });
    expect(await recordedAtSend[0]).toHaveLength(1);
    breakRecords('fail');
    await expect(dispatchCommandToAgent(agentId, command(), CLAIM)).resolves.toMatchObject({ status: 'infrastructure_error' });
    expect(frames).toHaveLength(1);
  });

  it('one API process: the routed sends record too', async () => {
    openSocket();
    const [routed, connected] = [command(), command()];
    await expect(routedDispatch(agentId, routed, CLAIM)).resolves.toEqual({ status: 'sent', via: 'local' });
    await expect(sendIfConnected(agentId, connected, CLAIM)).resolves.toBe('delivered');
    expect(await readCommandDeliveries(routed.id)).toHaveLength(1);
    expect(await readCommandDeliveries(connected.id)).toHaveLength(1);
    breakRecords('fail');
    await expect(routedDispatch(agentId, command(), CLAIM)).resolves.toMatchObject({ status: 'infrastructure_error' });
    await expect(sendIfConnected(agentId, command(), CLAIM)).resolves.toBe('not_delivered');
    expect(frames).toHaveLength(2);
  });

  it('the relay owner records with its own connection; a failed record is an infrastructure error and gives the claim back', async () => {
    openSocket();
    const sent = command();
    expect(await relay(sent)).toMatchObject({ status: 'sent' });
    expect(await recordedAtSend[0]).toHaveLength(1);
    expect((await readCommandDeliveries(sent.id))![0]).toMatchObject({ sessionId: SESSION, epoch: EPOCH, claimedAtMs: CLAIM.recordUnder.getTime() });

    breakRecords('fail');
    const refused = command();
    expect(await relay(refused)).toMatchObject({ status: 'infrastructure_error' });
    expect(frames).toHaveLength(1);
    expect(await getTestRedis().exists(`agent-relay-claim:${agentId}:${refused.id}`)).toBe(0);
    vi.mocked(getRedis()!.eval).mockRestore();
    // For a moment nothing else goes out before it. It can go itself.
    expect(await relay(command())).toMatchObject({ status: 'infrastructure_error' });
    expect(await relay(refused)).toMatchObject({ status: 'sent' });
    expect(frames.map((frame) => JSON.parse(frame).id)).toEqual([sent.id, refused.id]);
  });

  it('a one-shot makes no record, so its command can never be sent again, and an outage does not stop it', async () => {
    openSocket();
    await setAgentPresence(agentId, { instanceId: INSTANCE_ID, connectionToken: 'token-1' } as never);
    breakRecords('hang');
    const sent = command({ type: 'restart_service', payload: { name: 'x' } });
    await expect(dispatchClaimedCommandOnce(
      { agentId, instanceId: INSTANCE_ID, connectionToken: 'token-1', deadlineAt: Date.now() + 60_000 }, sent,
    )).resolves.toEqual({ kind: 'written', via: 'local' });
    expect(await readCommandDeliveries(sent.id)).toBeNull();
  });
});

async function seed(types: string[] = ['time_resync'], targetRole: 'agent' | 'watchdog' = 'agent') {
  const partner = await createPartner({});
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await insertDevice(org.id, site.id);
  const [row] = await getTestDb().select().from(devices).where(eq(devices.id, device.id));
  const ids: string[] = [];
  for (const type of types) {
    const [inserted] = await getTestDb().insert(deviceCommands)
      .values({ deviceId: device.id, type, payload: {}, status: 'pending', targetRole, deviceIncarnation: row!.installIncarnation })
      .returning({ id: deviceCommands.id });
    ids.push(inserted!.id);
  }
  const claim = (agentSessionId: string | null = SESSION, role: 'agent' | 'watchdog' = 'agent') =>
    withSystemDbAccessContext(() => claimPendingCommandsForDevice(
      { deviceId: device.id, agentId: row!.agentId, installIncarnation: row!.installIncarnation, agentSessionId }, 10, role,
    ));
  const statuses = async () => (await getTestDb().select({ status: deviceCommands.status, executedAt: deviceCommands.executedAt })
    .from(deviceCommands).where(eq(deviceCommands.deviceId, device.id)));
  return { orgId: org.id, deviceId: device.id, agentId: row!.agentId, ids, claim, statuses };
}

describe('the HTTP claims', () => {
  it('records the session from the request for every claimed command', async () => {
    const t = await seed(['time_resync', 'refresh_inventory']);
    const claimed = await t.claim();
    expect(claimed.map((c) => c.id).sort()).toEqual([...t.ids].sort());
    for (const { id, executedAt } of claimed) {
      expect(await readCommandDeliveries(id)).toEqual([
        { sessionId: SESSION, epoch: null, transport: 'heartbeat', claimedAtMs: executedAt!.getTime(), atMs: expect.any(Number) },
      ]);
    }
  });

  it('a second claim after a release to pending appends a second delivery', async () => {
    const t = await seed();
    const [first] = await t.claim();
    await releaseClaimedCommandDelivery(first!.id, first!.executedAt!, 'later');
    const next = randomUUID();
    await t.claim(next);
    expect((await readCommandDeliveries(t.ids[0]!))!.map((d) => d.sessionId)).toEqual([SESSION, next]);
  });

  it.each(['fail', 'hang'] as const)('a record that cannot be written (%s) returns no command; the claims are released and can be taken again', async (how) => {
    const t = await seed(['time_resync', 'refresh_inventory']);
    breakRecords(how);
    const started = performance.now();
    expect(await t.claim()).toEqual([]);
    expect(performance.now() - started).toBeLessThan(COMMAND_DELIVERY_RECORD_WAIT_MS + 3_000);
    expect(await t.statuses()).toEqual([{ status: 'pending', executedAt: null }, { status: 'pending', executedAt: null }]);
    for (const id of t.ids) expect(await readCommandDeliveries(id)).toBeNull();
    vi.mocked(getRedis()!.eval).mockRestore();
    expect(await t.claim()).toHaveLength(2);
  });

  it('a beat with nothing to deliver makes no record call', async () => {
    const t = await seed([]);
    const { result, commands } = await redisCommandsOf(() => t.claim());
    expect(result).toEqual([]);
    expect(commands).toEqual([]);
  });

  it('the watchdog\'s commands are not recorded, so a Redis outage never holds them back', async () => {
    const t = await seed(['restart_agent'], 'watchdog');
    breakRecords('fail');
    expect((await t.claim(SESSION, 'watchdog')).map((c) => c.id)).toEqual(t.ids);
    expect(await readCommandDeliveries(t.ids[0]!)).toBeNull();
  });

  it('with the switch off, or another organization listed, nothing is recorded and a Redis outage changes no delivery', async () => {
    for (const [stage, orgs] of [['off', ''], ['canary', OTHER_ORG]] as const) {
      vi.stubEnv('COMMAND_RECONCILE', stage);
      vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', orgs);
      const t = await seed();
      breakRecords('hang');
      expect(await t.claim()).toHaveLength(1);
      vi.mocked(getRedis()!.eval).mockRestore();
      expect(await readCommandDeliveries(t.ids[0]!)).toBeNull();
    }
  });

  it('with canary the device\'s own organization decides', async () => {
    const t = await seed();
    vi.stubEnv('COMMAND_RECONCILE', 'canary');
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', t.orgId);
    expect(await t.claim()).toHaveLength(1);
    expect(await readCommandDeliveries(t.ids[0]!)).toHaveLength(1);
  });

  it('the push claim released for want of a record can be claimed again', async () => {
    const t = await seed();
    const claimed = await claimPendingCommandForDelivery(t.ids[0]!);
    if (claimed.status !== 'claimed') throw new Error(`not claimed: ${claimed.status}`);
    agentId = claimed.agentId;
    openSocket({ orgId: t.orgId });
    breakRecords('fail');
    expect(await dispatchCommandToAgent(agentId, command({ id: claimed.id }), { recordUnder: claimed.recordUnder })).toMatchObject({ status: 'infrastructure_error' });
    await releaseClaimedCommandDelivery(claimed.id, claimed.executedAt, 'later');
    vi.mocked(getRedis()!.eval).mockRestore();
    expect(await readCommandDeliveries(claimed.id)).toBeNull();
    expect((await t.claim()).map((c) => c.id)).toEqual([claimed.id]);
  });
});

describe('whether a claim\'s deliveries are recorded is settled once, when it is made', () => {
  // The agent moved while its command was being recorded: the claiming process relays it to the next one, which may
  // still run with another switch. Unrecorded there, the first record would speak for a delivery it knows nothing of.
  it('a command claimed with the switch on is recorded by a process that has it off', async () => {
    const t = await seed(['refresh_inventory']);
    const claimed = await claimPendingCommandForDelivery(t.ids[0]!);
    if (claimed.status !== 'claimed') throw new Error(claimed.status);
    expect(claimed.recordUnder).toEqual(claimed.executedAt);
    agentId = t.agentId;
    openSocket({ orgId: t.orgId });
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    expect(await relay(command({ id: claimed.id }), claimed.recordUnder!)).toMatchObject({ status: 'sent' });
    expect(recordedUnderClaim((await readCommandDeliveries(claimed.id))!, claimed.executedAt)).toBe(true);
  });

  it.each([['off', ''], ['canary', OTHER_ORG]])('one claimed with %s for its organization is recorded nowhere', async (stage, orgs) => {
    vi.stubEnv('COMMAND_RECONCILE', stage);
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', orgs);
    const t = await seed(['refresh_inventory']);
    const claimed = await claimPendingCommandForDelivery(t.ids[0]!);
    if (claimed.status !== 'claimed') throw new Error(claimed.status);
    expect(claimed.recordUnder).toBeUndefined();
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    agentId = t.agentId;
    openSocket({ orgId: t.orgId });
    expect(await relay(command({ id: claimed.id }), claimed.recordUnder ?? null)).toMatchObject({ status: 'sent' });
    expect(await readCommandDeliveries(claimed.id)).toBeNull();
  });

  it('with canary the device\'s own organization decides, not the one its socket was opened under', async () => {
    const t = await seed(['refresh_inventory']);
    vi.stubEnv('COMMAND_RECONCILE', 'canary');
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', t.orgId);
    agentId = t.agentId;
    openSocket({ orgId: OTHER_ORG }); // it moved since
    const claimed = await claimPendingCommandForDelivery(t.ids[0]!);
    if (claimed.status !== 'claimed') throw new Error(claimed.status);
    await dispatchCommandToAgent(agentId, command({ id: claimed.id }), { recordUnder: claimed.recordUnder });
    expect(await readCommandDeliveries(claimed.id)).toHaveLength(1);
  });
});

it('executeCommand, which waits for the answer, tries again when the agent reconnected while the record was written', async () => {
  const t = await seed([]);
  await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, t.deviceId));
  agentId = t.agentId;
  openSocket({ orgId: t.orgId, connectionToken: 'token-0' });
  const { release, waiting } = holdRecords();
  const answered = withSystemDbAccessContext(() => executeCommand(t.deviceId, 'list_services', {}, { timeoutMs: 1 }));
  await waiting;
  openSocket({ orgId: t.orgId });
  release();
  await answered;
  expect(frames.map((frame) => JSON.parse(frame).type)).toEqual(['list_services']);
});

describe('a push names the claim it goes out under', () => {
  it.each(['dispatchDeviceCommand', 'executeCommand'])('%s', async (path) => {
    const t = await seed([]);
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, t.deviceId));
    agentId = t.agentId;
    openSocket({ orgId: t.orgId });
    if (path === 'dispatchDeviceCommand') await dispatchDeviceCommandWithSystemPrecheck({ deviceId: t.deviceId, expectedOrgId: t.orgId, type: 'refresh_inventory' });
    else await withSystemDbAccessContext(() => executeCommand(t.deviceId, 'list_services', {}, { timeoutMs: 1 }));

    const id = JSON.parse(frames[0]!).id as string;
    const [row] = await getTestDb().select({ executedAt: deviceCommands.executedAt }).from(deviceCommands).where(eq(deviceCommands.id, id));
    const deliveries = (await readCommandDeliveries(id))!;
    expect(deliveries).toHaveLength(1);
    expect(recordedUnderClaim(deliveries, row!.executedAt!)).toBe(true);
  });
});

describe('a real connection', () => {
  /** Connects through the real route and handlers; the stub upgrade hands them back. */
  async function connect(t: Awaited<ReturnType<typeof seed>>, header?: string, api = agentWs) {
    const token = `brz_${randomUUID()}`;
    await getTestDb().update(devices).set({ agentTokenHash: createHash('sha256').update(token).digest('hex') }).where(eq(devices.id, t.deviceId));
    let handlers!: ReturnType<typeof agentWs.createAgentWsHandlers>;
    const app = api.createAgentWsRoutes((factory: (c: unknown) => typeof handlers) => (c: unknown) => {
      handlers = factory(c);
      return new Response('ok');
    });
    const res = await app.request(`/${t.agentId}/ws`, {
      headers: { Authorization: `Bearer ${token}`, ...(header === undefined ? {} : { [AGENT_SESSION_HEADER]: header }) },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const raw = { readyState: 1, send: (data: string) => { frames.push(data); }, close: () => { raw.readyState = 3; } };
    const ws = raw as never;
    const statements = await statementsOf(() => handlers.onOpen({}, ws));
    return {
      statements,
      pong: () => handlers.onMessage({ data: JSON.stringify({ type: 'pong', timestamp: Date.now() }) } as MessageEvent, ws),
      error: () => { raw.readyState = 3; handlers.onError({}, ws); },
      close: async () => { raw.readyState = 3; await handlers.onClose({}, ws); },
    };
  }

  async function statementsOf(act: () => unknown): Promise<string[]> {
    const statements: string[] = [];
    recorder.statements = statements;
    try {
      await act();
    } finally {
      recorder.statements = null;
    }
    return statements;
  }

  const markers = async (agent: string, session: string) => (await getTestRedis().hkeys(`cmd-reconcile:session:${agent}:${session}`)).sort();

  it('takes the session from the upgrade header, in lower case, and marks it open and closed with its epoch', async () => {
    const t = await seed([]);
    const socket = await connect(t, SESSION.toUpperCase());
    const epoch = agentWs.getAgentPresenceEpoch(t.agentId);
    expect(epoch).toEqual(expect.any(Number));
    await vi.waitFor(async () => expect(await markers(t.agentId, SESSION)).toEqual([`open:${epoch}`]));

    const cmd = command();
    await expect(dispatchCommandToAgent(t.agentId, cmd, CLAIM)).resolves.toMatchObject({ status: 'sent' });
    expect(await readCommandDeliveries(cmd.id)).toEqual([{ sessionId: SESSION, epoch, transport: 'ws', claimedAtMs: CLAIM.recordUnder.getTime(), atMs: expect.any(Number) }]);

    await socket.close();
    await vi.waitFor(async () => expect(await markers(t.agentId, SESSION)).toEqual([`closed:${epoch}`, `open:${epoch}`]));
  });

  it('a connection that ends in an error is marked closed too', async () => {
    const t = await seed([]);
    const socket = await connect(t, SESSION);
    const epoch = agentWs.getAgentPresenceEpoch(t.agentId);
    socket.error();
    await vi.waitFor(async () => expect(await markers(t.agentId, SESSION)).toEqual([`closed:${epoch}`, `open:${epoch}`]));
  });

  it('a Redis that never answers a marker holds up neither the connect nor the close', async () => {
    const t = await seed([]);
    const client = getRedis()!;
    const original = client.eval.bind(client);
    const unanswered: string[] = [];
    vi.spyOn(client, 'eval').mockImplementation(((...args: unknown[]) => {
      const marker = args.find((arg) => typeof arg === 'string' && /^(open|closed):/.test(arg));
      if (marker === undefined) return (original as (...a: unknown[]) => unknown)(...args);
      unanswered.push(String(marker).split(':')[0]!);
      return new Promise(() => {});
    }) as never);
    const status = async () => (await getTestDb().select({ status: devices.status }).from(devices).where(eq(devices.id, t.deviceId)))[0]!.status;
    const socket = await connect(t, SESSION);
    await vi.waitFor(async () => expect(await status()).toBe('online'));
    await socket.close();
    await vi.waitFor(async () => expect(await status()).toBe('offline'));
    await vi.waitFor(() => expect(unanswered).toEqual(expect.arrayContaining(['open', 'closed'])));
  });

  it.each([undefined, '', 'not-a-uuid', `${SESSION}, ${SESSION}`])('a header of %j is an unknown session', async (header) => {
    const t = await seed([]);
    const socket = await connect(t, header);
    const cmd = command();
    await dispatchCommandToAgent(t.agentId, cmd, CLAIM);
    expect((await readCommandDeliveries(cmd.id))![0]!.sessionId).toBeNull();
    await socket.close();
    expect(await getTestRedis().keys('cmd-reconcile:session:*')).toEqual([]);
  });

  it('with the switch off no marker is written and the device read is unchanged', async () => {
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    const t = await seed(['time_resync']);
    const socket = await connect(t, SESSION);
    expect(socket.statements.some((s) => /device_commands/.test(s))).toBe(false);
    await socket.close();
    expect(await getTestRedis().keys('cmd-reconcile:*')).toEqual([]);
  });

  it('the connect path\'s single device read carries hasOpenSentCommands, with no extra statement', async () => {
    const t = await seed(['time_resync']);
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    const off = await connect(t, SESSION);
    await off.close();
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    const on = await connect(t, SESSION);
    await on.close();
    expect(on.statements.length).toBe(off.statements.length);
    const reads = on.statements.filter((s) => /device_commands/.test(s));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/from "devices"/i);
    expect(reads[0]).toMatch(/backup_jobs/);
  });

  it('hasOpenSentCommands is true only for a sent command of the agent, and uses the open-rows partial index', async () => {
    const t = await seed(['time_resync']);
    const query = () => getTestDb().select({ has: deviceHasOpenSentCommands() }).from(devices).where(eq(devices.id, t.deviceId));
    expect(await query()).toEqual([{ has: false }]);
    await t.claim();
    expect(await query()).toEqual([{ has: true }]);
    await getTestDb().update(deviceCommands).set({ targetRole: 'watchdog' }).where(eq(deviceCommands.deviceId, t.deviceId));
    expect(await query()).toEqual([{ has: false }]);
    await getTestDb().update(deviceCommands).set({ targetRole: 'agent', status: 'completed' }).where(eq(deviceCommands.deviceId, t.deviceId));
    expect(await query()).toEqual([{ has: false }]);

    const plan = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`); // the test table is too small to prefer an index
      await tx.execute(sql`DROP INDEX idx_device_commands_device`); // ties with the partial index on a table this small
      const explained = JSON.stringify(await tx.execute(sql`EXPLAIN (FORMAT JSON) ${query().getSQL()}`));
      await tx.execute(sql`ROLLBACK AND CHAIN`); // the index is back
      return explained;
    });
    expect(plan).toContain('idx_device_commands_device_open');
  });

  // Last: a second module graph stands in for the other process, and later dynamic imports would resolve to it.
  it('one session connected to two API processes has not ended until both sockets have closed, whichever closes first', async () => {
    const t = await seed([]);
    const here = await connect(t, SESSION);
    vi.resetModules();
    const other = await import('../../routes/agentWs');
    const there = await connect(t, SESSION, other);
    const [older, newer] = [agentWs.getAgentPresenceEpoch(t.agentId)!, other.getAgentPresenceEpoch(t.agentId)!];
    expect(newer).toBeGreaterThan(older);

    // The older socket learns of the newer one while a record is written: still open, but not written to.
    frames = [];
    const { release } = holdRecords();
    const cmd = command();
    const pending = agentWs.writeCommandToLocalSocket(t.agentId, cmd, CLAIM);
    await here.pong();
    await vi.waitFor(() => expect(agentWs.writeCommandToLocalSocket(t.agentId, command(), CLAIM)).toBe('superseded'));
    release();
    expect(await pending).toBe('superseded');
    expect(frames.filter((frame) => frame.includes(cmd.id))).toEqual([]);

    await here.close(); // the older socket's close arrives after the newer one's open
    await vi.waitFor(async () => expect(await markers(t.agentId, SESSION)).toEqual([`closed:${older}`, `open:${newer}`, `open:${older}`].sort()));
    await there.close();
    await vi.waitFor(async () => expect(await markers(t.agentId, SESSION)).toEqual([`closed:${older}`, `closed:${newer}`, `open:${newer}`, `open:${older}`].sort()));
    await (await import('../../services/redis')).closeRedis();
  });
});
