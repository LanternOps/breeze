/**
 * The schedule scan against real Postgres, with stored schedules whose time
 * zone `Intl` does not know: such a schedule is skipped and reported, for
 * standalone automations and for a policy's automation items (the item's own
 * columns and its trigger rows). The stored rows are left as they are.
 *
 * Mocked: BullMQ (the queue records its adds). All rows are synthetic.
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queueAdds } = vi.hoisted(() => ({
  queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }>,
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data });
      return { id: opts?.jobId ?? randomUUID() };
    };
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));

import { withSystemDbAccessContext } from '../../db';
import {
  automations,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { __testOnly } from '../../jobs/automationWorker';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const CRON = '0 * * * *';
const UNKNOWN_ZONE = 'Not/A_Zone';
const ZONES = ['UTC', UNKNOWN_ZONE, 'US/Mountain'];
const SCAN_AT = new Date('2027-03-01T10:00:20.000Z').toISOString();

const scan = () => processAtScanTime(
  (d: { scanAt: string }) => withSystemDbAccessContext(() => __testOnly.processScanSchedules(d.scanAt)),
  { scanAt: SCAN_AT },
);
const queuedIds = (name: string, field: string) => queueAdds.filter((add) => add.name === name).map((add) => add.data[field] as string).sort();

/** One organization with an assigned policy holding one item per zone. `triggerRows`: with trigger rows, or legacy columns only. */
async function seedPolicyItems(orgId: string, triggerRows: boolean): Promise<string[]> {
  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies).values({ orgId, name: `Zones ${randomUUID()}` }).returning();
  const [link] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'automation' }).returning();
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: orgId, priority: 0 });
  const ids: string[] = [];
  for (const [sortOrder, timezone] of ZONES.entries()) {
    const [item] = await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: `Item ${sortOrder}`, triggerType: 'schedule', cronExpression: CRON, timezone,
      actions: [{ type: 'execute_command', command: 'synthetic' }], sortOrder,
    }).returning();
    ids.push(item!.id);
    if (!triggerRows) continue;
    await db.insert(configPolicyAutomationTriggers).values({
      automationId: item!.id, featureLinkId: link!.id, triggerKey: randomUUID(), kind: 'schedule', cronExpression: CRON, timezone, sortOrder: 0,
    });
  }
  return ids;
}

describe('the schedule scan with an unknown stored time zone', () => {
  let error: ReturnType<typeof vi.spyOn>;
  let orgId: string;

  beforeEach(async () => {
    queueAdds.length = 0;
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const partner = await createPartner();
    orgId = (await createOrganization({ partnerId: partner.id })).id;
  });
  afterEach(() => error.mockRestore());

  const named = (id: string) => error.mock.calls.filter(([line]: unknown[]) => String(line).includes(id));

  runDb('queues the due automations and policy automations, and skips and names one with an unknown time zone', async () => {
    const db = getTestDb();
    const rows = await db.insert(automations).values(ZONES.map((timezone, i) => ({
      orgId, name: `Automation ${i}`, enabled: true, onFailure: 'stop' as const, conditions: {},
      trigger: { type: 'schedule', cronExpression: CRON, timezone },
      actions: [{ type: 'execute_command', command: 'synthetic' }],
      createdAt: new Date(Date.UTC(2027, 0, 1, 0, i)),
    }))).returning({ id: automations.id, trigger: automations.trigger });
    const items = await seedPolicyItems(orgId, true);

    await scan();
    expect(queuedIds('trigger-schedule', 'automationId')).toEqual([rows[0]!.id, rows[2]!.id].sort());
    expect(queuedIds('trigger-config-policy-schedule', 'configPolicyAutomationId')).toEqual([items[0]!, items[2]!].sort());

    await scan();
    expect(named(rows[1]!.id)).toHaveLength(1);
    expect(named(items[1]!)).toHaveLength(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain(UNKNOWN_ZONE);

    // The stored schedules are as they were.
    const after = await db.select({ id: automations.id, trigger: automations.trigger }).from(automations)
      .where(inArray(automations.id, rows.map((row) => row.id)));
    expect(new Map(after.map((row) => [row.id, row.trigger]))).toEqual(new Map(rows.map((row) => [row.id, row.trigger])));
  });

  runDb('does the same for policy items that have no trigger rows', async () => {
    const items = await seedPolicyItems(orgId, false);
    await scan();
    expect(queuedIds('trigger-config-policy-schedule', 'configPolicyAutomationId')).toEqual([items[0]!, items[2]!].sort());
    expect(named(items[1]!)).toHaveLength(1);
  });
});
