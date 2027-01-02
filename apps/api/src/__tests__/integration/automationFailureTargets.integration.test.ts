/**
 * Clearing who is told when a job fails, through the automation route against
 * real Postgres and reading the row back: an empty value stores "no targets",
 * a save without the key keeps the stored ones, and a job whose only stored
 * channel was deleted can be saved once its targets are cleared.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { automations, notificationChannels } from '../../db/schema';
import { automationRoutes } from '../../routes/automations';
import { createIntegrationTestClient } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function setUp() {
  const app = new Hono();
  app.route('/automations', automationRoutes);
  const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
  const orgId = client.env.organization.id;

  const job = async (channelIds: string[]) => {
    const [row] = await withSystemDbAccessContext(() => db.insert(automations).values({
      orgId, name: `Failure targets ${randomUUID().slice(0, 8)}`, trigger: { type: 'manual' }, conditions: { type: 'all' },
      actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }],
      onFailure: 'notify', notificationTargets: { channelIds },
    }).returning({ id: automations.id }));
    return row!.id;
  };
  const stored = async (id: string) => {
    const [row] = await withSystemDbAccessContext(() => db.select({
      onFailure: automations.onFailure,
      targets: automations.notificationTargets,
      isSqlNull: sql<boolean>`${automations.notificationTargets} IS NULL`,
    }).from(automations).where(eq(automations.id, id)));
    return row!;
  };
  const boundChannels = async (id: string) => (await withSystemDbAccessContext(() => db.execute(sql`
    SELECT resource_id FROM automation_resource_bindings
    WHERE automation_id = ${id}::uuid AND resource_kind = 'notification_channel'
  `)) as unknown as Array<{ resource_id: string }>).map((row) => row.resource_id).sort();
  const save = async (id: string, body: Record<string, unknown>) => {
    const res = await client.put(`/automations/${id}`, body);
    return { status: res.status, text: await res.text() };
  };

  return { orgId, job, stored, boundChannels, save };
}

describe('clearing the failure targets of a job', () => {
  runDb('an empty value stores no targets and takes the channel bindings away; no key keeps both', async () => {
    const { orgId, job, stored, boundChannels, save } = await setUp();
    const channels = (await withSystemDbAccessContext(() => db.insert(notificationChannels).values(
      ['First', 'Second'].map((name) => ({ orgId, name, type: 'webhook' as const })),
    ).returning({ id: notificationChannels.id }))).map((row) => row.id);
    const targets = { channelIds: channels };

    for (const empty of [null, {}, [], { channelIds: [] }]) {
      const label = JSON.stringify(empty);
      const id = await job(channels);

      const renamed = await save(id, { name: 'Renamed' });
      expect(renamed.status, renamed.text).toBe(200);
      expect((await stored(id)).targets, 'a save without the key').toEqual(targets);
      expect(await boundChannels(id)).toEqual([...channels].sort());

      const cleared = await save(id, { onFailure: 'stop', notificationTargets: empty });
      expect(cleared.status, `${label}: ${cleared.text}`).toBe(200);
      expect(await stored(id), label).toEqual({ onFailure: 'stop', targets: null, isSqlNull: true });
      expect(await boundChannels(id), label).toEqual([]);
    }
  });

  runDb('a job whose only channel was deleted is saved, and stays savable, once cleared', async () => {
    const { job, stored, save } = await setUp();
    const id = await job([randomUUID()]);
    expect((await save(id, { onFailure: 'stop' })).status).toBe(400);

    const cleared = await save(id, { onFailure: 'stop', notificationTargets: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect((await stored(id)).targets).toBeNull();

    const later = await save(id, { name: 'Later' });
    expect(later.status, later.text).toBe(200);
  });
});
