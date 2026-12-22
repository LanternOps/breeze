/**
 * What the statements of command reconcile read (#14948), on real Postgres:
 * the rows of the devices they are about, however much the rest of the fleet
 * has done. The statements are the ones the service sent, planned again here.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandReconcilePlans.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Sent = { query: string; params: unknown[] };
const sent = vi.hoisted(() => {
  // Read once, when the database module loads: every statement is prepared from its first run on.
  process.env.DB_AUTO_PREPARE = 'on';
  process.env.DB_AUTO_PREPARE_MIN_HITS = '1';
  return [] as Array<{ query: string; params: unknown[] }>;
});
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  const original = actual.default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => original(url, {
    ...options,
    ...(options?.connection?.application_name === 'breeze-api'
      ? { debug: (_connection: number, query: string, params: unknown[]) => { sent.push({ query, params }); } }
      : {}),
  });
  return { ...actual, default: Object.assign(wrapped, original) };
});

import { getProcessAutoPrepareAdmission, startAutoPrepareCounting, stopAutoPrepareLog } from '../../db/autoPrepare';
import { deviceCommands } from '../../db/schema';
import { sweepReconcileConnections } from '../../routes/agentWsReconcile';
import { COMMAND_RECONCILE_POLICY_REGISTRY, typesSupersedingRedelivery } from '../../services/commandReconcilePolicy';
import { connectAgent, lostCommand, rowOf, seedDevice, type AgentSocket, type Seeded } from './commandReconcileFixtures';
import { getTestDb } from './setup';

const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });

let device: Seeded;
let session: string;
let socket: AgentSocket | undefined;

beforeEach(async () => {
  vi.stubEnv('COMMAND_RECONCILE', 'on');
  vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  startAutoPrepareCounting(() => {});
  device = await seedDevice();
  session = randomUUID();
  socket = undefined;
});

afterEach(async () => {
  await socket?.close();
  stopAutoPrepareLog();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(() => client.end({ timeout: 5 }));

/** What the service sends that starts with `start`, while `act` runs. */
async function sentBy(start: string, act: () => Promise<unknown>): Promise<Sent> {
  sent.length = 0;
  await act();
  const found = sent.filter(({ query }) => query.startsWith(start));
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** Whether the statement is prepared on the server when it is sent again. It may then get a plan that no partial index fits. */
const isPrepared = ({ query, params }: Sent) => {
  const admission = getProcessAutoPrepareAdmission()!;
  expect(admission.snapshot()).toMatchObject({ counting: true, statementCapReached: false }); // else nothing new is
  return admission.admit(query, params);
};

/** The index each read of `device_commands` uses, which its name says; "Seq Scan" when none. */
async function readsOf({ query, params }: Sent): Promise<string[]> {
  type Plan = { 'Relation Name'?: string; 'Node Type': string; 'Index Name'?: string; Plans?: Plan[] };
  const [row] = await client.unsafe(`EXPLAIN (FORMAT JSON) ${query}`, params as never[]);
  const reads: string[] = [];
  const visit = (node: Plan): void => {
    if (node['Index Name']?.includes('device_commands')) reads.push(node['Index Name']);
    else if (node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'device_commands') reads.push('Seq Scan');
    node.Plans?.forEach(visit);
  };
  visit((row!['QUERY PLAN'] as [{ Plan: Plan }])[0].Plan);
  return reads;
}

/** Another device's finished commands of the type, all newer than `since`. */
async function finishedElsewhere(type: string, since: Date): Promise<void> {
  const other = await seedDevice();
  await getTestDb().execute(sql`
    INSERT INTO device_commands (device_id, type, payload, status, created_at, executed_at, completed_at)
    SELECT ${other.deviceId}::uuid, ${type}, '{}', 'completed', t, t, t
      FROM (SELECT ${since.toISOString()}::timestamp + i * interval '1 minute' AS t FROM generate_series(1, 20000) i) AS times`);
  await getTestDb().execute(sql`ANALYZE device_commands`);
}

const DEVICE_SCOPED = [
  'device_commands_pkey',
  'idx_device_commands_device_open',
  'idx_device_commands_keep_newest',
  'idx_device_commands_latest_wins',
  'idx_device_commands_set_log_level_device_completed',
];

describe('the look for a newer command before a re-send', () => {
  it.each(Object.keys(COMMAND_RECONCILE_POLICY_REGISTRY).filter((type) => typesSupersedingRedelivery(type).length > 0))(
    '%s: reads only the device\'s own commands', async (type) => {
      const id = await lostCommand(device, session, type);
      socket = await connectAgent(device, session);
      await socket.hello();
      const request = await socket.request();
      // Queued a month ago for a device that was away.
      const createdAt = new Date(Date.now() - 30 * 24 * 3_600_000);
      await getTestDb().update(deviceCommands).set({ createdAt }).where(eq(deviceCommands.id, id));
      await finishedElsewhere(type, createdAt);

      const take = await sentBy('update "device_commands" set "redelivered_at"', () => socket!.answer(request, 'never_accepted'));
      expect((await rowOf(id)).redeliveredAt).not.toBeNull();
      const reads = await readsOf(take);
      expect(reads.length).toBeGreaterThan(1);
      expect(reads.filter((read) => !DEVICE_SCOPED.includes(read))).toEqual([]);
      expect(isPrepared(take)).toBe(false);
    },
  );
});

describe('the read of the open commands', () => {
  const READ = 'select "devices"."id"';

  it('is never prepared on a connect', async () => {
    await lostCommand(device, session);
    socket = await connectAgent(device, session);
    const read = await sentBy(READ, async () => { await socket!.hello(); await socket!.request(); });
    expect(read.query).toContain('"open_commands"');
    expect(isPrepared(read)).toBe(false);
  });

  it('is never prepared in the sweep', async () => {
    socket = await connectAgent(device, session);
    await socket.hello();
    const read = await sentBy(READ, () => sweepReconcileConnections());
    expect(read.query).toContain('"open_commands"');
    expect(isPrepared(read)).toBe(false);
  });
});
