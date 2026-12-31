/**
 * Webhook deliveries recorded before deliveries carried the webhook's approval
 * generation have NULL `webhook_generation`. The backfill decides each such row
 * that is still waiting to be sent (pending, scheduled or retrying):
 *
 * - its webhook was changed after the row was recorded: the row is closed as
 *   superseded, in the form the delivery worker writes, and is never sent to a
 *   configuration it was not recorded for;
 * - otherwise: the row is pinned to the webhook's current generation and sent.
 *
 * Rows in a final state (delivered, failed) and rows that already carry a
 * generation are left exactly as they are.
 */
import './setup';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { createOrganization, createPartner } from './db-utils';
import { configureWebhookDeliveryExecution, processWebhookAttemptJob } from '../../workers/webhookDelivery';
import { claimDeliveryForExecution, recordDeliveryOutcome, releaseDeliveryClaim } from '../../services/webhookDeliveryRecord';
import { closeWebhookDeliveryQueue } from '../../jobs/webhookDeliveryQueue';
import { closeRedis, getRedisConnection } from '../../services/redis';
import * as urlSafety from '../../services/urlSafety';
import { drainLegacyWebhookQueues } from '../../jobs/webhookLegacyQueueCutover';

const MIGRATION = '2027-02-16-210000-webhook-deliveries-generation-backfill.sql';
const SUPERSEDED = 'superseded_by_edit: webhook was edited or disabled after this delivery was queued';
const runDb = it.runIf(!!process.env.DATABASE_URL);

type Row = Record<string, unknown>;
const rows = (r: unknown) => r as unknown as Row[];
const sys = <T,>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

const notices: string[] = [];
const adminSql = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: (n) => { notices.push(String(n.message)); } });
afterAll(async () => {
  await adminSql.end({ timeout: 5 });
  await closeWebhookDeliveryQueue();
  await closeRedis();
});

async function runMigration(): Promise<string[]> {
  const migrationSql = readFileSync(join(__dirname, '../../../migrations', MIGRATION), 'utf8');
  notices.length = 0;
  await adminSql.unsafe(migrationSql);
  return notices.filter((m) => m.startsWith('backfilled'));
}

const RECORDED_AT = '2027-01-05 00:00:00';

async function seedWebhook(orgId: string, name: string, updatedAt: string): Promise<string> {
  return rows(await db.execute(sql`
    INSERT INTO webhooks (org_id, name, url, events, approval_generation, created_at, updated_at)
    VALUES (${orgId}::uuid, ${name}, 'https://hooks.example.test/in', ARRAY['device.online'], 7,
            '2027-01-01 00:00:00', ${updatedAt}::timestamp)
    RETURNING id`))[0]!.id as string;
}

async function seed() {
  return sys(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    // Not changed since it was created, so before every delivery below.
    const unchanged = await seedWebhook(org.id, 'unchanged', '2027-01-01 00:00:00');
    // Edited after the deliveries below were recorded.
    const edited = await seedWebhook(org.id, 'edited', '2027-01-10 00:00:00');
    const insert = async (webhookId: string, status: string, generation: number | null, errorMessage: string | null = null) =>
      rows(await db.execute(sql`
        INSERT INTO webhook_deliveries (webhook_id, org_id, event_type, event_id, payload, status, webhook_generation,
                                        attempts, error_message, next_retry_at, created_at)
        VALUES (${webhookId}::uuid, ${org.id}::uuid, 'device.online', ${`evt-${status}-${Math.random()}`}, '{}'::jsonb,
                ${status}::webhook_delivery_status, ${generation}, 0, ${errorMessage},
                ${status === 'pending' ? null : '2027-01-06 00:00:00'}::timestamp, ${RECORDED_AT}::timestamp)
        RETURNING id`))[0]!.id as string;
    return {
      org: org.id,
      unchanged: {
        webhook: unchanged,
        pending: await insert(unchanged, 'pending', null),
        scheduled: await insert(unchanged, 'scheduled', null),
        retrying: await insert(unchanged, 'retrying', null),
        failed: await insert(unchanged, 'failed', null, 'HTTP 503'),
        delivered: await insert(unchanged, 'delivered', null),
      },
      edited: {
        webhook: edited,
        pending: await insert(edited, 'pending', null),
        scheduled: await insert(edited, 'scheduled', null),
        retrying: await insert(edited, 'retrying', null),
        failed: await insert(edited, 'failed', null, 'HTTP 503'),
        delivered: await insert(edited, 'delivered', null),
        pinned: await insert(edited, 'scheduled', 3),
      },
    };
  });
}

async function rowOf(id: string): Promise<Row> {
  return sys(async () => rows(await db.execute(sql`
    SELECT status::text AS status, webhook_generation, error_message, failed_at, next_retry_at, attempts,
           delivered_at, response_status
      FROM webhook_deliveries WHERE id = ${id}::uuid`))[0]!);
}

async function snapshot(ids: string[]): Promise<Row[]> {
  return Promise.all(ids.map(rowOf));
}

describe('webhook delivery generation backfill', () => {
  beforeEach(() => {
    configureWebhookDeliveryExecution({ claim: claimDeliveryForExecution, recordOutcome: recordDeliveryOutcome, releaseClaim: releaseDeliveryClaim });
  });

  runDb('closes unsent rows on a webhook edited after they were recorded, and pins the rest', async () => {
    const ids = await seed();
    const untouched = [ids.unchanged.failed, ids.unchanged.delivered, ids.edited.failed, ids.edited.delivered, ids.edited.pinned];
    const before = await snapshot(untouched);

    const reported = await runMigration();

    for (const id of [ids.edited.pending, ids.edited.scheduled, ids.edited.retrying]) {
      expect(await rowOf(id)).toMatchObject({
        status: 'failed', webhook_generation: null, error_message: SUPERSEDED, next_retry_at: null, attempts: 0,
      });
      expect((await rowOf(id)).failed_at).not.toBeNull();
    }
    expect(await rowOf(ids.unchanged.pending)).toMatchObject({ status: 'pending', webhook_generation: 7, error_message: null, failed_at: null });
    expect(await rowOf(ids.unchanged.scheduled)).toMatchObject({ status: 'scheduled', webhook_generation: 7, failed_at: null });
    expect((await rowOf(ids.unchanged.scheduled)).next_retry_at).not.toBeNull();
    expect(await rowOf(ids.unchanged.retrying)).toMatchObject({ status: 'retrying', webhook_generation: 7 });
    // Final rows and rows that already carry a generation are not touched.
    expect(await snapshot(untouched)).toEqual(before);
    expect(reported).toEqual(['backfilled webhook_deliveries.webhook_generation: 3 pinned, 3 closed as superseded']);
  });

  runDb('a closed row is not sent; a pinned row is sent', async () => {
    const ids = await seed();
    await runMigration();
    const post = vi.spyOn(urlSafety, 'safeFetch').mockResolvedValue(new Response('ok'));
    try {
      // The legacy job carried the generation from before the edit.
      await processWebhookAttemptJob({ data: { deliveryId: ids.edited.pending, webhookId: ids.edited.webhook, generation: 6, attemptsMade: 0 } } as never);
      expect(post).not.toHaveBeenCalled();
      expect(await rowOf(ids.edited.pending)).toMatchObject({ status: 'failed', error_message: SUPERSEDED });

      await processWebhookAttemptJob({ data: { deliveryId: ids.unchanged.pending, webhookId: ids.unchanged.webhook, generation: 7, attemptsMade: 0 } } as never);
      expect(post).toHaveBeenCalledTimes(1);
      expect(String(post.mock.calls[0]![0])).toBe('https://hooks.example.test/in');
      expect(await rowOf(ids.unchanged.pending)).toMatchObject({ status: 'delivered', webhook_generation: 7 });
    } finally { post.mockRestore(); }
  });

  runDb('changes nothing on a second run', async () => {
    const ids = await seed();
    await runMigration();
    const all = [...Object.values(ids.unchanged), ...Object.values(ids.edited)].filter((id) => id !== ids.unchanged.webhook && id !== ids.edited.webhook);
    const after = await snapshot(all);

    expect(await runMigration()).toEqual([]);
    expect(await snapshot(all)).toEqual(after);
  });
});

// webhooks.updated_at is the API's UTC wall clock. A delivery recorded through
// the column default carries the session time zone's wall clock (now() has
// microsecond precision); one recorded by the test-send or retry route carries
// the API's UTC clock (whole milliseconds). On a database whose time zone is
// not UTC the two readings differ by the offset, and every edit below falls
// inside it (Denver is UTC-7 and Tokyo UTC+9 in January).
const ZONES = ['America/Denver', 'Asia/Tokyo', 'UTC'] as const;
type Zone = typeof ZONES[number];
const LEGACY_KEYS = ['breeze:webhooks:delivery', 'breeze:webhooks:dlq', 'breeze:webhooks:delivery:cutover-processing',
  'breeze:webhooks:dlq:cutover-processing', 'breeze:webhooks:legacy-cutover:complete'];

async function seedAtZone(orgId: string, zone: Zone, editedHoursFromNow: number, writer: 'default' | 'api', status: string, attempts = 0): Promise<{ webhook: string; delivery: string }> {
  const webhook = rows(await db.execute(sql`
    INSERT INTO webhooks (org_id, name, url, events, approval_generation, created_at, updated_at)
    VALUES (${orgId}::uuid, ${`w-${Math.random()}`}, 'https://hooks.example.test/in', ARRAY['device.online'], 7,
            (now() AT TIME ZONE 'UTC') - interval '1 day',
            (now() AT TIME ZONE 'UTC') + make_interval(secs => ${editedHoursFromNow * 3600}))
    RETURNING id`))[0]!.id as string;
  const recordedAt = writer === 'default'
    ? sql`date_trunc('milliseconds', now() AT TIME ZONE ${zone}) + interval '457 microseconds'`
    : sql`date_trunc('milliseconds', now() AT TIME ZONE 'UTC')`;
  const delivery = rows(await db.execute(sql`
    INSERT INTO webhook_deliveries (webhook_id, org_id, event_type, event_id, payload, status, webhook_generation,
                                    attempts, error_message, created_at)
    VALUES (${webhook}::uuid, ${orgId}::uuid, 'device.online', ${`evt-${Math.random()}`}, '{}'::jsonb,
            ${status}::webhook_delivery_status, NULL, ${attempts}, ${status === 'failed' ? 'HTTP 503' : null}, ${recordedAt})
    RETURNING id`))[0]!.id as string;
  return { webhook, delivery };
}

async function migrateAtZone(zone: Zone): Promise<void> {
  const client = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {}, connection: { TimeZone: zone } });
  try {
    expect((await client`SHOW TimeZone`)[0]!.TimeZone).toBe(zone);
    await client.unsafe(readFileSync(join(__dirname, '../../../migrations', MIGRATION), 'utf8'));
  } finally { await client.end({ timeout: 5 }); }
}

const pinned = { status: 'pending', webhook_generation: 7, error_message: null };
const closed = { status: 'failed', webhook_generation: null, error_message: SUPERSEDED };

describe('webhook delivery generation backfill on a database whose time zone is not UTC', () => {
  runDb.each(ZONES)('in a %s session, the row is judged by the time it was recorded', async (zone) => {
    const r = await sys(async () => {
      const org = (await createOrganization({ partnerId: (await createPartner()).id })).id;
      return {
        // Webhook last edited an hour before the row was recorded.
        unchanged: await seedAtZone(org, zone, -1, 'default', 'pending'),
        // Webhook edited an hour after the row was recorded.
        edited: await seedAtZone(org, zone, 1, 'default', 'pending'),
        apiEdited: await seedAtZone(org, zone, 1, 'api', 'pending'),
        apiUnchanged: await seedAtZone(org, zone, -1, 'api', 'pending'),
      };
    });

    await migrateAtZone(zone);

    expect(await rowOf(r.unchanged.delivery)).toMatchObject(pinned);
    expect(await rowOf(r.edited.delivery)).toMatchObject(closed);
    expect(await rowOf(r.apiEdited.delivery)).toMatchObject(closed);
    // A row written from the API's clock cannot be told apart from one whose
    // default-clock time happens to fall on a whole millisecond. East of UTC
    // the session reading puts it before the edit, so it is closed: in doubt,
    // a row is never sent to a configuration it may not have been recorded for.
    expect(await rowOf(r.apiUnchanged.delivery)).toMatchObject(zone === 'Asia/Tokyo' ? closed : pinned);
  });

  runDb.each(ZONES)('in a %s session, an edit up to a second before the recorded time counts as after it', async (zone) => {
    const second = 1 / 3600;
    const r = await sys(async () => {
      const org = (await createOrganization({ partnerId: (await createPartner()).id })).id;
      return {
        // Edited half a second before the row was recorded: within clock tolerance.
        justBefore: await seedAtZone(org, zone, -0.5 * second, 'default', 'pending'),
        apiJustBefore: await seedAtZone(org, zone, -0.5 * second, 'api', 'pending'),
        // Edited two seconds before the row was recorded: outside it.
        wellBefore: await seedAtZone(org, zone, -2 * second, 'default', 'pending'),
      };
    });

    await migrateAtZone(zone);

    expect(await rowOf(r.justBefore.delivery)).toMatchObject(closed);
    expect(await rowOf(r.apiJustBefore.delivery)).toMatchObject(closed);
    expect(await rowOf(r.wellBefore.delivery)).toMatchObject(pinned);
  });

  runDb.each(ZONES)('in a %s session, the list cut-over re-arms a failed row only when its webhook was not edited after it', async (zone) => {
    const redis = getRedisConnection();
    await redis.del(...LEGACY_KEYS);
    try {
      const { result, r } = await sys(async () => {
        await db.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
        const org = (await createOrganization({ partnerId: (await createPartner()).id })).id;
        const r = {
          unchanged: await seedAtZone(org, zone, -1, 'default', 'failed', 2),
          edited: await seedAtZone(org, zone, 1, 'default', 'failed', 2),
          apiEdited: await seedAtZone(org, zone, 1, 'api', 'failed', 2),
        };
        for (const s of [r.unchanged, r.edited, r.apiEdited]) {
          await redis.lpush('breeze:webhooks:delivery', JSON.stringify({ id: s.delivery, webhookId: s.webhook, attempts: 2 }));
        }
        return { result: await drainLegacyWebhookQueues(), r };
      });

      expect(result).toMatchObject({ drained: 1, drainResolved: 2, drainRowGone: 0, failed: 0 });
      expect(await rowOf(r.unchanged.delivery)).toMatchObject({ status: 'scheduled', webhook_generation: 7 });
      for (const s of [r.edited, r.apiEdited]) {
        expect(await rowOf(s.delivery)).toMatchObject({ status: 'failed', webhook_generation: null, error_message: 'HTTP 503' });
      }
    } finally { await redis.del(...LEGACY_KEYS); }
  });
});

