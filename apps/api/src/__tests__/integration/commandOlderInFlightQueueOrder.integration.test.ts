/**
 * Commands queued together reach the device in the order they were queued
 * (#16022, device_commands.queue_seq), on real Postgres. `ctid`, which decided
 * before, is the place of a row: a place that was freed is used again, so a
 * later command can lie before an earlier one.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandOlderInFlightQueueOrder.integration.test.ts
 */
import './setup';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices } from '../../db/schema';
import { registerCommandRevalidation } from '../../services/commandClaimEligibility';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { queueCommand } from '../../services/commandQueue';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

const client = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => {} });
afterAll(() => client.end({ timeout: 5 }));

let deviceId: string;
let otherDeviceId: string;
let agentId: string;
let installIncarnation: number;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const partner = await createPartner({});
  const orgId = (await createOrganization({ partnerId: partner.id })).id;
  const siteId = (await createSite({ orgId })).id;
  otherDeviceId = (await insertDevice(orgId, siteId)).id;
  deviceId = (await insertDevice(orgId, siteId)).id;
  const [row] = await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId)).returning();
  agentId = row!.agentId!;
  installIncarnation = row!.installIncarnation;
});
afterEach(() => { vi.restoreAllMocks(); });

const push = (id: string) => withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
const heartbeat = async (limit = 10): Promise<number[]> => (await withSystemDbAccessContext(() => claimPendingCommandsForDevice(
  { deviceId, agentId, installIncarnation }, limit, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
))).map(({ payload }) => (payload as { n: number }).n);

/** Finished commands of another device over many pages, with one taken away here and there: a gap for a small command, not for a large one. */
async function freePlaces(): Promise<void> {
  await client`VACUUM (INDEX_CLEANUP ON) device_commands`; // what the test before left
  await client`
    INSERT INTO device_commands (device_id, type, payload, status, completed_at)
    SELECT ${otherDeviceId}::uuid, 'refresh_inventory', jsonb_build_object('i', i, 'fill', repeat('x', 300)), 'completed', now()
      FROM generate_series(1, 400) i`;
  await client`DELETE FROM device_commands WHERE device_id = ${otherDeviceId}::uuid AND (payload->>'i')::int % 16 = 0`;
  await client`VACUUM (INDEX_CLEANUP ON) device_commands`;
}

const inPlaceOrder = async (): Promise<number[]> => (await client<{ n: number }[]>`
  SELECT (payload->>'n')::int AS n FROM device_commands WHERE device_id = ${deviceId}::uuid ORDER BY ctid`).map(({ n }) => n);

const numbers = (count: number) => Array.from({ length: count }, (_, n) => n);
/**
 * A stop and the start after it, again and again. The first is too large for a
 * gap and goes to the end of the table; the others follow it there until the page
 * is full, and then fill the gaps before it.
 */
const command = (n: number) => ({ type: n % 2 ? 'start_service' : 'stop_service', payload: { n, fill: 'y'.repeat(n ? 300 : 900) } });

describe('queued in one transaction, into places that were freed', () => {
  it.each([
    ['one by one', async () => {
      for (const n of numbers(30)) await queueCommand(deviceId, command(n).type, command(n).payload);
    }],
    ['in one statement', async () => {
      await db.insert(deviceCommands).values(numbers(30).map((n) => ({ deviceId, ...command(n) })));
    }],
  ])('%s: a heartbeat takes them in the order they were queued', async (_name, queue) => {
    await freePlaces();
    await withSystemDbAccessContext(queue);
    // Else this shows nothing: the places are not in the order of writing.
    expect(await inPlaceOrder()).not.toEqual(numbers(30));
    expect(await heartbeat(30)).toEqual(numbers(30));
  });

  it('the commands an agent keeps the last of go in that order too, with the others', async () => {
    const types = ['stop_service', 'set_auto_update', 'schedule_reboot', 'set_auto_update', 'start_service', 'set_auto_update'];
    for (let round = 0; round < 10; round++) {
      await withSystemDbAccessContext(async () => {
        for (const [n, type] of types.entries()) await queueCommand(deviceId, type, { n, delayMinutes: 15 });
      });
      expect(await heartbeat()).toEqual(numbers(types.length));
      await getTestDb().delete(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    }
  });

  it('pushed, the later one waits for the earlier one, whatever their ids', async () => {
    for (let round = 0; round < 10; round++) {
      const [first, last] = await withSystemDbAccessContext(async () => [
        await queueCommand(deviceId, 'set_auto_update', { n: 0 }),
        await queueCommand(deviceId, 'set_auto_update', { n: 1 }),
      ] as const);
      expect(await push(last.id)).toMatchObject({ status: 'held', reason: 'behind_older_command' });
      expect(await push(first.id)).toMatchObject({ status: 'claimed' });
      await getTestDb().delete(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    }
  });
});

describe('more commands of one transaction than the claim prepares', () => {
  it('those it takes first are among the prepared ones', async () => {
    const type = 'queue_order_test';
    registerCommandRevalidation<ReadonlySet<string>>(
      type,
      async (_reader, row, prepared) => (prepared?.has(row.id) ? null : { hold: 'revalidation_unprepared' }),
      async (_reader, rows) => new Set(rows.map(({ id }) => id)),
    );
    await client`VACUUM (INDEX_CLEANUP ON) device_commands`; // no free place from the test before
    await withSystemDbAccessContext(() => db.insert(deviceCommands).values(numbers(130).map((n) => ({ deviceId, type, payload: { n } }))));
    // An update writes the row anew, behind all the others.
    await client`UPDATE device_commands SET progress_stage = 'moved' WHERE device_id = ${deviceId}::uuid AND (payload->>'n')::int < 10`;
    expect((await inPlaceOrder()).slice(0, 100).filter((n) => n < 10)).toEqual([]);
    expect(await heartbeat()).toEqual(numbers(10));
  });
});

describe('queued in several transactions', () => {
  it('those of the transaction that began first go first, also when it wrote last, and each keeps its own order', async () => {
    const add = (tx: postgres.TransactionSql, n: number) => tx`
      INSERT INTO device_commands (device_id, type, payload) VALUES (${deviceId}::uuid, ${command(n).type}, ${tx.json({ n })})`;
    await client.begin(async (early) => {
      await early`SELECT now()`;
      await client.begin(async (late) => { for (const n of [3, 4, 5]) await add(late, n); });
      for (const n of [0, 1, 2]) await add(early, n);
    });
    expect(await heartbeat()).toEqual(numbers(6));
  });
});

describe('written before the column was there', () => {
  const createdAt = new Date(Date.now() - 60_000);
  const old = (n: number, type: string, values: Partial<typeof deviceCommands.$inferInsert> = {}) =>
    getTestDb().insert(deviceCommands).values({ deviceId, type, payload: { n, delayMinutes: 15 }, createdAt, queueSeq: null, ...values });

  it('they keep the order they had: by age, the last-one-wins types by id after the others', async () => {
    await old(4, 'set_auto_update', { id: '00000000-0000-4000-8000-000000000002' });
    await old(3, 'set_auto_update', { id: '00000000-0000-4000-8000-000000000001' });
    await old(1, 'stop_service');
    await old(2, 'start_service');
    await old(0, 'refresh_inventory', { createdAt: new Date(createdAt.getTime() - 1) });
    expect(await heartbeat()).toEqual(numbers(5));
  });

  it('they go before every newer one, and a newer one of the same kind waits for them', async () => {
    await old(0, 'set_auto_update', { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
    const [sameTime] = await getTestDb().insert(deviceCommands)
      .values({ id: '00000000-0000-4000-8000-000000000001', deviceId, type: 'set_auto_update', payload: { n: 1 }, createdAt }).returning();
    const { id } = await withSystemDbAccessContext(() => queueCommand(deviceId, 'set_auto_update', { n: 2 }));
    for (const newer of [sameTime!.id, id]) expect(await push(newer)).toMatchObject({ status: 'held' });
    expect(await heartbeat()).toEqual([0, 1, 2]);
  });
});

describe('the migration', () => {
  const read = () => readFileSync(path.resolve(__dirname, '../../../migrations/2027-03-05-150000-device-commands-queue-seq.sql'), 'utf8');

  it('leaves the rows and their file as they are, numbers only what is written after it, and can run again', async () => {
    const file = read();
    await getTestDb().insert(deviceCommands).values({ deviceId, type: 'stop_service', payload: { n: 0 } });
    const rollback = new Error('rolled back');
    await client.begin(async (tx) => {
      const place = async () => (await tx`SELECT pg_relation_filenode('device_commands') AS node, min(xmin::text) AS writer FROM device_commands`)[0];
      const defaults = async () => (await tx`
        SELECT pg_get_expr(d.adbin, d.adrelid) AS def, a.attnotnull FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = 'device_commands'::regclass AND a.attname = 'queue_seq'`)[0];
      const installed = await defaults();
      await tx`ALTER TABLE device_commands DROP COLUMN queue_seq`;
      const before = await place();
      await tx.unsafe(file);
      expect(await place()).toEqual(before);
      expect(await defaults()).toEqual(installed);
      expect(installed).toMatchObject({ def: "nextval('device_commands_queue_seq_seq'::regclass)", attnotnull: false });
      await tx`INSERT INTO device_commands (device_id, type, payload) VALUES (${deviceId}::uuid, 'start_service', '{"n": 1}')`;
      const rows = () => tx<{ n: number; numbered: boolean }[]>`SELECT (payload->>'n')::int AS n, queue_seq IS NOT NULL AS numbered FROM device_commands ORDER BY 1`;
      expect([...await rows()]).toEqual([{ n: 0, numbered: false }, { n: 1, numbered: true }]);
      await tx.unsafe(file);
      expect(await place()).toEqual(before);
      expect([...await rows()]).toEqual([{ n: 0, numbered: false }, { n: 1, numbered: true }]);
      throw rollback;
    }).catch((error: unknown) => { if (error !== rollback) throw error; });
  });

  it('numbers grow with every row that is written, by the role the API uses', async () => {
    await withSystemDbAccessContext(async () => { for (const n of numbers(5)) await queueCommand(deviceId, 'refresh_inventory', { n }); });
    const rows = await getTestDb().select({ payload: deviceCommands.payload, seq: deviceCommands.queueSeq }).from(deviceCommands)
      .where(eq(deviceCommands.deviceId, deviceId)).orderBy(asc(deviceCommands.queueSeq));
    expect(rows.map(({ payload }) => (payload as { n: number }).n)).toEqual(numbers(5));
    expect(new Set(rows.map(({ seq }) => seq)).size).toBe(5);
  });
});
