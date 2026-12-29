/**
 * #14571: one alert evaluation reads the device's policy once.
 *
 * The alert sweep evaluates every device with alert work once a minute, so a
 * statement here is a statement per device per minute. The first suite pins
 * the count; the second runs the real evaluator to show that what it read is
 * what it acts on, and that nothing is kept for the next evaluation. That the
 * answers equal the resolvers' own reads is
 * `alertEvaluationPolicyParity.integration.test.ts`.
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));

// Counts what the request pool sends; fixtures use the superuser test client or run while the recorder is off.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { and, eq, sql } from 'drizzle-orm';
import { alerts } from '../../db/schema';
import { evaluateDeviceAlerts } from '../../services/alertService';
import {
  alertDevice, alertMonitor, alertPolicy, alertTenant, ALWAYS_OPEN, NEVER_OPEN, orgOwned, reviewedGroup, staticGroup,
  type AlertTenant,
} from './alertEvaluationFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const POLICY_OR_GROUP_TABLE = /"(config_policy_\w+|configuration_policies|device_groups|device_group_memberships|device_group_admissions)"/;

/** The configuration-policy and device-group statements of one evaluation. */
async function policyStatements(deviceId: string): Promise<string[]> {
  recorder.statements = [];
  recorder.recording = true;
  try {
    await evaluateDeviceAlerts(deviceId);
  } finally {
    recorder.recording = false;
  }
  // The recorder saw the evaluation at all: its rule read is not a policy statement.
  expect(recorder.statements.filter((s) => s.includes('from "alert_rules"'))).toHaveLength(1);
  return recorder.statements.filter((s) => POLICY_OR_GROUP_TABLE.test(s)).map((s) => s.replace(/\s+/g, ' ').slice(0, 200));
}

describe('policy and group statements of one alert evaluation (#14571)', () => {
  // Before #14571: 6.
  runDb('no policy: the hierarchy and the policy set', async () => {
    const t = await alertTenant();
    expect(await policyStatements(await alertDevice(t))).toHaveLength(2);
  });

  // Before: 8.
  runDb('an org-level policy with a monitor and a window: those two and the attachments', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(orgOwned(t)) }] }, maintenance: NEVER_OPEN,
      assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    expect(await policyStatements(deviceId)).toHaveLength(3);
  });

  // Before: 8.
  runDb('a group-targeted policy: the same three', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(orgOwned(t)) }] },
      assignments: [{ level: 'device_group', targetId: await staticGroup(t, [deviceId]) }],
    });
    expect(await policyStatements(deviceId)).toHaveLength(3);
  });

  // Before: 12. A window or an acting monitor that arrives through a group
  // applies only where the device executes in the group; deciding that takes
  // two statements, and one decision serves both.
  runDb('a group-targeted policy with a window and a monitor that acts: one group judgement more', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t, 'pos-a');
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(orgOwned(t), 'runsScript') }] }, maintenance: NEVER_OPEN,
      assignments: [{ level: 'device_group', targetId: await reviewedGroup(t, { members: [deviceId], admitted: [deviceId] }) }],
    });
    expect(await policyStatements(deviceId)).toHaveLength(5);
  });
});

describe('the evaluator acts on what it read, for that evaluation only (#14571)', () => {
  /** A device reporting 95 % CPU: over the fixtures' 90 % monitor. */
  async function busyDevice(t: AlertTenant, hostname?: string): Promise<string> {
    const deviceId = await alertDevice(t, hostname);
    await getTestDb().execute(sql`
      INSERT INTO device_metrics (device_id, org_id, timestamp, cpu_percent, ram_percent, ram_used_mb, disk_percent, disk_used_gb)
      SELECT ${deviceId}::uuid, ${t.orgId}::uuid, now() - make_interval(secs => 30 * n), 95, 10, 100, 10, 10 FROM generate_series(0, 20) n
    `);
    return deviceId;
  }
  const openAlerts = async (deviceId: string) => (await getTestDb().select({ id: alerts.id }).from(alerts)
    .where(and(eq(alerts.deviceId, deviceId), eq(alerts.status, 'active')))).length;

  runDb('a window on a reviewed group silences an admitted device, not a proposed one', async () => {
    const t = await alertTenant();
    const [admitted, proposed] = [await busyDevice(t, 'pos-a'), await busyDevice(t, 'pos-p')];
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(orgOwned(t)) }] }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    await alertPolicy(orgOwned(t), {
      maintenance: { ...ALWAYS_OPEN },
      assignments: [{ level: 'device_group', targetId: await reviewedGroup(t, { members: [admitted, proposed], admitted: [admitted] }) }],
    });

    await evaluateDeviceAlerts(admitted);
    await evaluateDeviceAlerts(proposed);

    expect({ admitted: await openAlerts(admitted), proposed: await openAlerts(proposed) }).toEqual({ admitted: 0, proposed: 1 });
  });

  runDb('a device-level threshold override holds for its device only', async () => {
    const t = await alertTenant();
    const [overridden, sibling] = [await busyDevice(t), await busyDevice(t)];
    const monitorId = await alertMonitor(orgOwned(t));
    await alertPolicy(orgOwned(t), { monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: t.orgId }] });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId, overrides: { value: 97 } }] }, assignments: [{ level: 'device', targetId: overridden }],
    });

    await evaluateDeviceAlerts(overridden);
    await evaluateDeviceAlerts(sibling);

    expect({ overridden: await openAlerts(overridden), sibling: await openAlerts(sibling) }).toEqual({ overridden: 0, sibling: 1 });
  });

  runDb('a membership and an assignment written between two evaluations count in the second', async () => {
    const t = await alertTenant();
    const deviceId = await busyDevice(t);
    const groupId = await staticGroup(t, []);
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: await alertMonitor(orgOwned(t)) }] }, assignments: [{ level: 'device_group', targetId: groupId }],
    });
    const windowPolicy = await alertPolicy(orgOwned(t), {
      maintenance: { ...ALWAYS_OPEN }, assignments: [{ level: 'device', targetId: deviceId }],
    });

    await evaluateDeviceAlerts(deviceId);
    expect(await openAlerts(deviceId), 'in a window, and not in the group').toBe(0);

    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${deviceId}::uuid, ${groupId}::uuid, ${t.orgId}::uuid, 'manual')
    `);
    await evaluateDeviceAlerts(deviceId);
    expect(await openAlerts(deviceId), 'in the group, still in a window').toBe(0);

    await getTestDb().execute(sql`DELETE FROM config_policy_assignments WHERE config_policy_id = ${windowPolicy}::uuid`);
    await evaluateDeviceAlerts(deviceId);
    expect(await openAlerts(deviceId), 'in the group, no window').toBe(1);
  });
});
