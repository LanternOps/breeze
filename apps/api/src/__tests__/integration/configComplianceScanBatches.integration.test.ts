/**
 * #13957 — the scheduled configuration-policy compliance scan must not hold one
 * pooled connection for the whole due fleet.
 *
 * The scan used to evaluate every due device inside ONE system transaction
 * (policyEvaluationWorker `commitThenEnqueue`), so its length grew with the
 * fleet and nothing it wrote was visible until the last device finished. It
 * now reads the due set in one short transaction and evaluates the devices in
 * batches, each in its own transaction that commits before the next starts.
 *
 * Driven through the real job body against live Postgres + Redis:
 *  1. Transactions are bounded: a fleet of 2 batches + 3 devices opens one
 *     planning transaction plus one per batch, no batch commits more than
 *     CONFIG_COMPLIANCE_SCAN_BATCH_SIZE devices, and the first batch's events
 *     go out once that batch has committed, not after the whole fleet.
 *  2. Results are unchanged: the same rows, statuses, rule results and events
 *     as the one-transaction scan (the path the worker ran before).
 *  3. Two overlapping scans evaluate each due check once, not twice.
 *  4. A device another scan evaluated after this scan read the due set is
 *     skipped, not evaluated again.
 *  5. Under `enforce`, each failing device gets one remediation run per scan,
 *     enqueued only once the run row has committed (#7347), as before.
 *  6. A middle batch whose COMMIT really fails keeps nothing and hands nothing
 *     on; the batches around it commit, and the next scan redoes only it.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Outermost system transactions opened while `recording`, and the rows each committed. */
const txLog = vi.hoisted(() => ({
  recording: false,
  countRows: null as null | (() => Promise<number>),
  transactions: [] as Array<{ label: string | undefined; ms: number; rowsCommitted: number }>,
}));

/** Every remediation enqueue, and whether its run row was committed by then. */
const enqueued = vi.hoisted(() => ({
  calls: [] as Array<{ runId: string; deviceId: string; committed: boolean }>,
  isCommitted: null as null | ((runId: string) => Promise<boolean>),
}));

vi.mock('../../jobs/automationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/automationWorker')>()),
  enqueueAutomationRun: async (runId: string, deviceIds: string[]) => {
    enqueued.calls.push({ runId, deviceId: deviceIds[0]!, committed: await enqueued.isCommitted!(runId) });
  },
}));

vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return {
    ...actual,
    withSystemDbAccessContext: async <T>(fn: () => Promise<T>, label?: string): Promise<T> => {
      if (!txLog.recording || actual.hasDbAccessContext() || !txLog.countRows) {
        return actual.withSystemDbAccessContext(fn, label);
      }
      const before = await txLog.countRows();
      const started = performance.now();
      try {
        return await actual.withSystemDbAccessContext(fn, label);
      } finally {
        const ms = performance.now() - started;
        txLog.transactions.push({ label, ms, rowsCommitted: (await txLog.countRows()) - before });
      }
    },
  };
});

import { db, withSystemDbAccessContext } from '../../db';
import {
  automations,
  configPolicyAssignments,
  configPolicyComplianceRules,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceSoftware,
  devices,
  scripts,
} from '../../db/schema';
import { __processConfigPolicyComplianceScan } from '../../jobs/policyEvaluationWorker';
import {
  CONFIG_COMPLIANCE_SCAN_BATCH_SIZE,
  scanAndEvaluateConfigPolicyCompliance,
  scanAndEvaluateConfigPolicyComplianceInBatches,
} from '../../services/policyEvaluationService';
import {
  _resetEventSubscriberRegistryForTests,
  registerEventSubscriber,
} from '../../services/eventSubscriberRegistry';
import { createOrganization, createPartner, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// Bypasses RLS and never goes through the wrapped context helper, so counting
// and blocking from here neither shows up in txLog nor needs a tenant scope.
const adminSql = postgres(process.env.DATABASE_URL ?? '', { max: 5, onnotice: () => {} });

type SeenEvent = { type: string; deviceId: string; ruleId: string; status: string };
const seen: SeenEvent[] = [];
let onEvaluated: ((event: SeenEvent) => Promise<void>) | null = null;

beforeAll(() => {
  _resetEventSubscriberRegistryForTests();
  // Registered under the bridge's id (ids are a closed set); it only records
  // what the scan published. The real bridge is not registered here.
  registerEventSubscriber({
    id: 'policy-alert-bridge',
    eventTypes: ['policy.evaluated', 'policy.violation', 'policy.compliant'],
    handler: async (event) => {
      const payload = event.payload as { deviceId: string; configPolicyComplianceRuleId: string; status: string };
      const record = { type: event.type, deviceId: payload.deviceId, ruleId: payload.configPolicyComplianceRuleId, status: payload.status };
      seen.push(record);
      if (event.type === 'policy.evaluated' && onEvaluated) await onEvaluated(record);
    },
  });
});

afterAll(async () => {
  _resetEventSubscriberRegistryForTests();
  await adminSql.end();
});

beforeEach(() => {
  enqueued.calls.length = 0;
  enqueued.isCommitted = async (runId) => {
    const [row] = await adminSql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM automation_runs WHERE id = ${runId}`;
    return row!.n === 1;
  };
  seen.length = 0;
  onEvaluated = null;
  txLog.recording = false;
  txLog.transactions.length = 0;
  txLog.countRows = async () => {
    const [row] = await adminSql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM automation_policy_compliance`;
    return row!.n;
  };
});

type RuleItem = {
  name: string;
  rules: Array<Record<string, unknown>>;
  enforcementLevel: 'monitor' | 'warn' | 'enforce';
  checkIntervalMinutes: number;
  remediationScriptId?: string;
};

const REQUIRED: RuleItem = {
  name: 'Keep Contoso Agent installed',
  rules: [{ type: 'required_software', softwareName: 'Contoso Agent', versionOperator: 'any' }],
  enforcementLevel: 'warn',
  checkIntervalMinutes: 60,
};
const PROHIBITED: RuleItem = {
  name: 'No Fabrikam Toolbar',
  rules: [{ type: 'prohibited_software', softwareName: 'Fabrikam Toolbar' }],
  enforcementLevel: 'monitor',
  checkIntervalMinutes: 60,
};

async function seedOrg() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org!.id });
  return { orgId: org!.id, siteId: site!.id };
}

async function seedDevices(orgId: string, siteId: string, count: number) {
  return withSystemDbAccessContext(() => db
    .insert(devices)
    .values(Array.from({ length: count }, () => ({
      orgId,
      siteId,
      agentId: `csb-agent-${randomUUID()}`,
      hostname: `csb-host-${randomUUID().slice(0, 8)}`,
      osType: 'windows' as const,
      osVersion: '10.0.19045',
      architecture: 'amd64',
      agentVersion: '1.0.0',
      status: 'online' as const,
    })))
    .returning({ id: devices.id }));
}

/** An org-owned policy carrying `items`, assigned at `level` to `targetId`. */
async function seedPolicy(orgId: string, items: RuleItem[], level: 'organization' | 'site', targetId: string) {
  return withSystemDbAccessContext(async () => {
    const [policy] = await db
      .insert(configurationPolicies)
      .values({ orgId, partnerId: null, name: `csb policy ${randomUUID()}`, status: 'active' })
      .returning();
    const [link] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'compliance', inlineSettings: { items } })
      .returning();
    await db.insert(configPolicyComplianceRules).values(
      items.map((item, sortOrder) => ({ featureLinkId: link!.id, ...item, sortOrder })),
    );
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  });
}

async function install(deviceIds: string[], name: string) {
  if (deviceIds.length === 0) return;
  await withSystemDbAccessContext(() => db
    .insert(deviceSoftware)
    .values(deviceIds.map((deviceId) => ({ deviceId, name, version: '1.0' }))));
}

async function makeEverythingDue() {
  await adminSql`UPDATE automation_policy_compliance SET last_checked_at = now() - interval '2 hours'`;
}

/** What the scan persisted, minus its timestamps. */
async function persisted() {
  const rows = await adminSql<Array<{ device_id: string; config_policy_id: string; config_item_name: string; status: string; passed: boolean; rule_results: unknown; enforcement: string }>>`
    SELECT device_id, config_policy_id, config_item_name, status,
           (details->>'passed')::boolean AS passed,
           details->'ruleResults' AS rule_results,
           details->>'enforcementLevel' AS enforcement
      FROM automation_policy_compliance
     ORDER BY device_id, config_policy_id, config_item_name`;
  return rows.map((r) => ({ ...r }));
}

function eventsByDevice(events: SeenEvent[]) {
  const byDevice = new Map<string, string[]>();
  for (const e of events) {
    const list = byDevice.get(e.deviceId) ?? [];
    list.push(`${e.type}:${e.ruleId}:${e.status}`);
    byDevice.set(e.deviceId, list);
  }
  return Object.fromEntries([...byDevice.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

describe('the scheduled compliance scan evaluates in bounded transactions (#13957)', () => {
  runDb('opens one planning transaction plus one per batch, and hands each batch on after it commits', async () => {
    const fleet = CONFIG_COMPLIANCE_SCAN_BATCH_SIZE * 2 + 3;
    const { orgId, siteId } = await seedOrg();
    await seedDevices(orgId, siteId, fleet);
    await seedPolicy(orgId, [REQUIRED], 'organization', orgId);

    let committedAtFirstEvent: number | null = null;
    onEvaluated = async () => {
      if (committedAtFirstEvent === null) committedAtFirstEvent = await txLog.countRows!();
    };

    txLog.recording = true;
    const scan = await __processConfigPolicyComplianceScan();
    txLog.recording = false;

    expect(scan).toMatchObject({ rulesScanned: 1, devicesEvaluated: fleet, devicesFailed: 0, ruleSetsFailed: 0 });
    expect(await txLog.countRows!()).toBe(fleet);

    // One planning transaction (writes nothing) and three batches: 25, 25, 3.
    expect(txLog.transactions.map((t) => t.rowsCommitted)).toEqual([
      0,
      CONFIG_COMPLIANCE_SCAN_BATCH_SIZE,
      CONFIG_COMPLIANCE_SCAN_BATCH_SIZE,
      3,
    ]);
    // The first batch's events go out as soon as it commits, before the rest
    // of the fleet is evaluated.
    expect(committedAtFirstEvent).toBe(CONFIG_COMPLIANCE_SCAN_BATCH_SIZE);
    expect(seen.filter((e) => e.type === 'policy.evaluated')).toHaveLength(fleet);
  });

  runDb('persists the same results and publishes the same events as the one-transaction scan', async () => {
    const a = await seedOrg();
    const b = await seedOrg();
    const fleetA = (await seedDevices(a.orgId, a.siteId, 30)).map((d) => d.id);
    const fleetB = (await seedDevices(b.orgId, b.siteId, 30)).map((d) => d.id);
    await seedPolicy(a.orgId, [REQUIRED, PROHIBITED], 'organization', a.orgId);
    await seedPolicy(b.orgId, [REQUIRED, PROHIBITED], 'site', b.siteId);
    const all = [...fleetA, ...fleetB];
    await install(all.filter((_, i) => i % 2 === 0), 'Contoso Agent');
    await install(all.filter((_, i) => i % 3 === 0), 'Fabrikam Toolbar');

    // The scan as the worker ran it before #13957: the whole due set in one
    // system transaction, its events handed on after that commit.
    const single = await withSystemDbAccessContext(() => scanAndEvaluateConfigPolicyCompliance({ deferEnqueue: true }));
    await single.afterCommit?.();
    const singleRows = await persisted();
    const singleEvents = [...seen];
    expect(singleRows).toHaveLength(all.length * 2);

    await makeEverythingDue();
    seen.length = 0;
    const batched = await __processConfigPolicyComplianceScan();

    expect(batched).toMatchObject({
      rulesScanned: single.rulesScanned,
      devicesEvaluated: single.devicesEvaluated,
      devicesFailed: 0,
      ruleSetsFailed: 0,
    });
    expect(await persisted()).toEqual(singleRows);
    expect(eventsByDevice(seen)).toEqual(eventsByDevice(singleEvents));
    expect(seen).toHaveLength(singleEvents.length);
  });

  runDb('two overlapping scans evaluate each due check once', async () => {
    const fleet = 6;
    const { orgId, siteId } = await seedOrg();
    const deviceIds = (await seedDevices(orgId, siteId, fleet)).map((d) => d.id);
    await seedPolicy(orgId, [REQUIRED], 'organization', orgId);

    // Hold every write to the compliance table until both scans have read the
    // due set and reached their first write (or finished without one), so the
    // second scan's read cannot see anything the first one wrote.
    const settled: Array<Awaited<ReturnType<typeof __processConfigPolicyComplianceScan>>> = [];
    const failed: unknown[] = [];
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    await adminSql.begin(async (tx) => {
      await tx`LOCK TABLE automation_policy_compliance IN SHARE ROW EXCLUSIVE MODE`;
      first = __processConfigPolicyComplianceScan().then((r) => settled.push(r), (e: unknown) => failed.push(e));
      second = __processConfigPolicyComplianceScan().then((r) => settled.push(r), (e: unknown) => failed.push(e));
      const deadline = Date.now() + 20_000;
      for (;;) {
        const [row] = await adminSql<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid()
             AND wait_event_type = 'Lock' AND query ILIKE '%automation_policy_compliance%'`;
        if (failed.length > 0) break;
        if (row!.n + settled.length >= 2) break;
        if (Date.now() > deadline) throw new Error(`scans never reached their first write (waiting=${row!.n}, settled=${settled.length})`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    });
    await Promise.all([first, second]);
    expect(failed).toEqual([]);

    const evaluated = seen.filter((e) => e.type === 'policy.evaluated');
    expect(evaluated.map((e) => e.deviceId).sort()).toEqual([...deviceIds].sort());
    expect(settled.reduce((n, r) => n + r.devicesEvaluated, 0)).toBe(fleet);
    // They did overlap: one scan left the devices the other held.
    expect(settled.reduce((n, r) => n + r.devicesSkipped, 0)).toBe(fleet);
    expect(await txLog.countRows!()).toBe(fleet);
  });

  runDb('a device another scan evaluated after this scan read the due set is skipped', async () => {
    const { orgId, siteId } = await seedOrg();
    const deviceIds = (await seedDevices(orgId, siteId, 2)).map((d) => d.id);
    await seedPolicy(orgId, [REQUIRED], 'organization', orgId);

    // Once the outer scan's first device has committed, a second scan runs to
    // completion and evaluates the other device, which the outer scan still
    // holds as due from its earlier read.
    let started = false;
    let nested: Awaited<ReturnType<typeof __processConfigPolicyComplianceScan>> | null = null;
    onEvaluated = async () => {
      if (started) return;
      started = true;
      nested = await __processConfigPolicyComplianceScan();
    };

    const outer = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 1 });

    expect(nested).toMatchObject({ devicesEvaluated: 1 });
    expect(outer).toMatchObject({ devicesEvaluated: 1, devicesSkipped: 1, devicesFailed: 0 });
    const evaluated = seen.filter((e) => e.type === 'policy.evaluated');
    expect(evaluated.map((e) => e.deviceId).sort()).toEqual([...deviceIds].sort());
  });

  runDb('enforce: one remediation run per failing device per scan, each enqueued after it committed', async () => {
    const fleet = CONFIG_COMPLIANCE_SCAN_BATCH_SIZE + 3;
    const { orgId, siteId } = await seedOrg();
    const deviceIds = (await seedDevices(orgId, siteId, fleet)).map((d) => d.id);
    const scriptId = await withSystemDbAccessContext(async () => {
      const [script] = await db
        .insert(scripts)
        .values({ orgId, name: `csb fix ${randomUUID()}`, osTypes: ['windows'], language: 'powershell', content: 'Write-Output ok' })
        .returning({ id: scripts.id });
      await db.insert(automations).values({
        orgId,
        name: `csb remediation ${randomUUID()}`,
        trigger: { type: 'manual' },
        actions: [{ type: 'run_script', scriptId: script!.id }],
        enabled: true,
      });
      return script!.id;
    });
    await seedPolicy(orgId, [{ ...REQUIRED, enforcementLevel: 'enforce', remediationScriptId: scriptId }], 'organization', orgId);

    const runsPerDevice = async () => {
      const rows = await adminSql<Array<{ device_id: string; n: number }>>`
        SELECT target_device_ids[1]::text AS device_id, count(*)::int AS n FROM automation_runs GROUP BY 1`;
      return Object.fromEntries(rows.map((r) => [r.device_id, r.n]));
    };

    // The one-transaction scan the worker ran before #13957.
    const single = await withSystemDbAccessContext(() => scanAndEvaluateConfigPolicyCompliance({ deferEnqueue: true }));
    await single.afterCommit?.();
    expect(await runsPerDevice()).toEqual(Object.fromEntries(deviceIds.map((id) => [id, 1])));
    expect(enqueued.calls).toHaveLength(fleet);

    await makeEverythingDue();
    enqueued.calls.length = 0;
    await __processConfigPolicyComplianceScan();

    expect(await runsPerDevice()).toEqual(Object.fromEntries(deviceIds.map((id) => [id, 2])));
    expect(enqueued.calls.map((c) => c.deviceId).sort()).toEqual([...deviceIds].sort());
    expect(enqueued.calls.every((c) => c.committed)).toBe(true);
  });

  runDb('a middle batch whose COMMIT fails keeps and hands on nothing; the rest commit, and the next scan redoes only it', async () => {
    const { orgId, siteId } = await seedOrg();
    // Device-level assignments: the due checks come back ordered by target id,
    // so the batches are the sorted ids in pairs.
    const ids = (await seedDevices(orgId, siteId, 5)).map((d) => d.id).sort();
    await withSystemDbAccessContext(async () => {
      const [script] = await db
        .insert(scripts)
        .values({ orgId, name: `csb fix ${randomUUID()}`, osTypes: ['windows'], language: 'powershell', content: 'Write-Output ok' })
        .returning({ id: scripts.id });
      await db.insert(automations).values({
        orgId,
        name: `csb remediation ${randomUUID()}`,
        trigger: { type: 'manual' },
        actions: [{ type: 'run_script', scriptId: script!.id }],
        enabled: true,
      });
      const item: RuleItem = { ...REQUIRED, enforcementLevel: 'enforce', remediationScriptId: script!.id };
      const [policy] = await db
        .insert(configurationPolicies)
        .values({ orgId, partnerId: null, name: `csb policy ${randomUUID()}`, status: 'active' })
        .returning();
      const [link] = await db
        .insert(configPolicyFeatureLinks)
        .values({ configPolicyId: policy!.id, featureType: 'compliance', inlineSettings: { items: [item] } })
        .returning();
      await db.insert(configPolicyComplianceRules).values({ featureLinkId: link!.id, ...item, sortOrder: 0 });
      await db.insert(configPolicyAssignments).values(
        ids.map((targetId) => ({ configPolicyId: policy!.id, level: 'device' as const, targetId, priority: 0 })),
      );
    });
    const [before1, before2, poisoned, sibling, after] = ids as [string, string, string, string, string];

    // A deferred constraint trigger: every statement of the batch succeeds, and
    // its COMMIT fails because of one device's compliance row.
    await adminSql.unsafe(`
      CREATE FUNCTION csb_fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.device_id = '${poisoned}'::uuid THEN
          RAISE EXCEPTION 'csb forced commit failure';
        END IF;
        RETURN NULL;
      END $$;
      CREATE CONSTRAINT TRIGGER csb_fail_commit AFTER INSERT OR UPDATE ON automation_policy_compliance
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION csb_fail_commit();
    `);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let first: Awaited<ReturnType<typeof scanAndEvaluateConfigPolicyComplianceInBatches>>;
    try {
      first = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });
    } finally {
      errorSpy.mockRestore();
      await adminSql.unsafe('DROP TRIGGER IF EXISTS csb_fail_commit ON automation_policy_compliance; DROP FUNCTION IF EXISTS csb_fail_commit();');
    }
    expect(first).toMatchObject({ devicesEvaluated: 5, devicesFailed: 2, devicesSkipped: 0 });

    const rowsFor = async () => {
      const rows = await adminSql<Array<{ device_id: string }>>`SELECT device_id::text FROM automation_policy_compliance`;
      return rows.map((r) => r.device_id).sort();
    };
    const runsFor = async () => {
      const rows = await adminSql<Array<{ device_id: string }>>`SELECT target_device_ids[1]::text AS device_id FROM automation_runs`;
      return rows.map((r) => r.device_id).sort();
    };
    const committed = [before1, before2, after].sort();
    expect(await rowsFor()).toEqual(committed);
    expect(await runsFor()).toEqual(committed);
    expect([...new Set(seen.map((e) => e.deviceId))].sort()).toEqual(committed);
    expect(enqueued.calls.map((c) => c.deviceId).sort()).toEqual(committed);
    expect(enqueued.calls.every((c) => c.committed)).toBe(true);
    // The batches before and after it handed on in order around it.
    expect(seen.filter((e) => e.type === 'policy.evaluated').map((e) => e.deviceId)).toEqual([before1, before2, after]);

    // The next scan redoes only the rolled-back batch.
    seen.length = 0;
    enqueued.calls.length = 0;
    const second = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });
    expect(second).toMatchObject({ devicesEvaluated: 2, devicesFailed: 0 });
    expect(seen.filter((e) => e.type === 'policy.evaluated').map((e) => e.deviceId)).toEqual([poisoned, sibling]);
    expect(enqueued.calls.map((c) => c.deviceId)).toEqual([poisoned, sibling]);
    expect(await rowsFor()).toEqual([...ids].sort());
    expect(await runsFor()).toEqual([...ids].sort());
  });

  runDb('a scan with nothing due opens only the planning transaction', async () => {
    const { orgId, siteId } = await seedOrg();
    await seedDevices(orgId, siteId, 3);
    await seedPolicy(orgId, [REQUIRED], 'organization', orgId);
    await __processConfigPolicyComplianceScan();
    seen.length = 0;

    txLog.recording = true;
    const scan = await __processConfigPolicyComplianceScan();
    txLog.recording = false;

    expect(scan).toMatchObject({ rulesScanned: 1, devicesEvaluated: 0 });
    expect(txLog.transactions).toHaveLength(1);
    expect(seen).toEqual([]);
  });
});
