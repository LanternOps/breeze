/**
 * Two PATCH /monitor-definitions/:id at the same time on real Postgres. Both read the same record before
 * either writes; the one that writes later must not put back a field that it did not name.
 */
import './setup';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { monitorDefinitions } from '../../db/schema';
import { monitorDefinitionRoutes } from '../../routes/monitorDefinitions';
import { createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/monitor-definitions', monitorDefinitionRoutes);

const waiting = async () => {
  const rows = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`);
  return rows[0]!.n;
};

/** Sends both requests while the record is held, so that each has read it before either writes; `first` writes first. */
async function atTheSameTime(id: string, first: () => Promise<Response>, second: () => Promise<Response>): Promise<Response[]> {
  let answers!: Promise<Response[]>;
  await getTestDb().transaction(async (tx) => {
    await tx.select({ id: monitorDefinitions.id }).from(monitorDefinitions).where(eq(monitorDefinitions.id, id)).for('update');
    const untilWaiting = async (n: number) => {
      for (let i = 0; i < 100 && await waiting() < n; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await waiting()).toBeGreaterThanOrEqual(n);
    };
    const one = first();
    await untilWaiting(1);
    const two = second();
    answers = Promise.all([one, two]);
    await untilWaiting(2);
  });
  return answers;
}

runDb('switching off and saving at the same time keep both changes', async () => {
  const client = await createIntegrationTestClient(app, { scope: 'organization', sessionWithSecondFactor: true });
  const [monitor] = await getTestDb().insert(monitorDefinitions).values({
    orgId: client.env.organization.id, partnerId: null, name: 'Before', kind: 'cpu',
    condition: { operator: 'gt', value: 90 }, severity: 'high', enabled: true,
  }).returning();
  const patch = (body: unknown) => client.patch(`/monitor-definitions/${monitor!.id}`, body);

  const answers = await atTheSameTime(monitor!.id, () => patch({ enabled: false }), () => patch({ name: 'After', severity: 'low' }));

  expect(answers.map((res) => res.status)).toEqual([200, 200]);
  const [stored] = await getTestDb().select().from(monitorDefinitions).where(eq(monitorDefinitions.id, monitor!.id));
  expect(stored).toMatchObject({ enabled: false, name: 'After', severity: 'low' });
});

const LOG = { kind: 'event_log', condition: { category: 'application', level: 'error', countThreshold: 1, windowMinutes: 15 } };
const OFFLINE = { kind: 'offline', condition: { durationMinutes: 5 } };
const RECOVERY = { autoResolveConditions: { category: 'application', level: 'info', countThreshold: 1, windowMinutes: 15 } };

runDb.each([
  ['the kind is changed first', { first: OFFLINE, second: RECOVERY }, { kind: 'offline', autoResolveConditions: null }],
  ['the recovery condition is changed first', { first: RECOVERY, second: OFFLINE }, { kind: 'event_log', ...RECOVERY }],
])('a recovery condition is never stored for a kind that does not know it: %s', async (_name, { first, second }, kept) => {
  const client = await createIntegrationTestClient(app, { scope: 'organization', sessionWithSecondFactor: true });
  const [monitor] = await getTestDb().insert(monitorDefinitions).values({
    orgId: client.env.organization.id, partnerId: null, name: 'One', severity: 'high', enabled: true, ...LOG,
  } as typeof monitorDefinitions.$inferInsert).returning();
  const patch = (body: unknown) => client.patch(`/monitor-definitions/${monitor!.id}`, body);

  const answers = await atTheSameTime(monitor!.id, () => patch(first), () => patch(second));

  expect(answers.map((res) => res.status)).toEqual([200, 400]);
  expect(JSON.stringify(await answers[1]!.json())).toContain('autoResolveConditions');
  const [stored] = await getTestDb().select().from(monitorDefinitions).where(eq(monitorDefinitions.id, monitor!.id));
  expect(stored).toMatchObject(kept);
});
