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

runDb('switching off and saving at the same time keep both changes', async () => {
  const client = await createIntegrationTestClient(app, { scope: 'organization', sessionWithSecondFactor: true });
  const [monitor] = await getTestDb().insert(monitorDefinitions).values({
    orgId: client.env.organization.id, partnerId: null, name: 'Before', kind: 'cpu',
    condition: { operator: 'gt', value: 90 }, severity: 'high', enabled: true,
  }).returning();
  const patch = (body: unknown) => client.patch(`/monitor-definitions/${monitor!.id}`, body);

  let answers!: Promise<Response[]>;
  // The row is held until both requests have read it and wait to write.
  await getTestDb().transaction(async (tx) => {
    await tx.select({ id: monitorDefinitions.id }).from(monitorDefinitions).where(eq(monitorDefinitions.id, monitor!.id)).for('update');
    answers = Promise.all([patch({ enabled: false }), patch({ name: 'After', severity: 'low' })]);
    for (let i = 0; i < 100 && await waiting() < 2; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await waiting()).toBeGreaterThanOrEqual(2);
  });

  expect((await answers).map((res) => res.status)).toEqual([200, 200]);
  const [stored] = await getTestDb().select().from(monitorDefinitions).where(eq(monitorDefinitions.id, monitor!.id));
  expect(stored).toMatchObject({ enabled: false, name: 'After', severity: 'low' });
});
