/**
 * #8959 W2: a claim-time hold reads the device's maintenance window inside the
 * claim transaction. When that read fails, only the held row may be affected:
 * the claim completes, the row stays `pending` (held as
 * `eligibility_check_failed`), the rest of the batch is delivered, and the
 * caller's transaction commits. Mocked-Drizzle unit tests cannot see a failed
 * statement poisoning the outer transaction, so this runs on real Postgres as
 * `breeze_app`, with the failure forced by Postgres itself.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('../../services/sentry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/sentry')>();
  return { ...actual, captureException: vi.fn() };
});

import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, softwareInventory, softwarePolicies,
} from '../../db/schema';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
// Registers the software_uninstall hold, as the API's boot path does.
import '../../services/softwareUninstallClaimHold';
import { clearStatementFaults, failStatementsOn } from './caughtQueryFaults';
import { inHeldContext, inHeldSystemContext, tenant, type Tenant } from './caughtQueryFixtures';
import { deviceAgentId } from './db-utils';
import { getTestDb } from './setup';

const AGENT_CAPS = {
  peripheralPolicyProtocolVersion: 2,
  rollbackProtocolVersion: 1,
  pamLifetimeProtocolVersion: 2,
} as const;

/** The maintenance-window lookup joins this table; renaming it fails that read with 42P01. */
const MAINTENANCE_TABLE = 'config_policy_maintenance_settings';

async function queue(t: Tenant, type: string, payload: Record<string, unknown>) {
  const [row] = await getTestDb()
    .insert(deviceCommands)
    .values({
      deviceId: t.deviceId,
      type,
      payload,
      status: 'pending',
      targetRole: 'agent',
      submittedOrgId: t.orgId,
      deliverBy: new Date(Date.now() + 60 * 60 * 1000),
    })
    .returning();
  if (!row) throw new Error('command fixture insert failed');
  return row;
}

/** An automatic uninstall of a policy that still removes the title: the row the software_uninstall hold judges. */
async function automaticUninstall(t: Tenant) {
  const pg = getTestDb();
  await pg.insert(softwareInventory).values({ orgId: t.orgId, deviceId: t.deviceId, name: 'Example App', version: '1.0' });
  const [policy] = await pg.insert(softwarePolicies).values({
    orgId: t.orgId, name: 'Example list', mode: 'blocklist', enforceMode: true, rules: { software: [{ name: 'Example App', autoRemove: true }] },
  }).returning({ id: softwarePolicies.id });
  const [config] = await pg.insert(configurationPolicies).values({ orgId: t.orgId, name: 'Example config', status: 'active' })
    .returning({ id: configurationPolicies.id });
  await pg.insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
  await pg.insert(configPolicyAssignments).values({ configPolicyId: config!.id, level: 'organization', targetId: t.orgId, priority: 0 });
  return queue(t, 'software_uninstall', {
    name: 'Example App',
    version: '1.0',
    policyId: policy!.id,
    complianceStatusId: randomUUID(),
    source: 'software_policy',
  });
}

async function statusOf(id: string) {
  const [row] = await getTestDb()
    .select({ status: deviceCommands.status })
    .from(deviceCommands)
    .where(eq(deviceCommands.id, id));
  return row?.status;
}

describe('a claim-time hold whose window lookup fails (real PostgreSQL)', () => {
  let t: Tenant;
  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(async () => {
    t = await tenant();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    errorSpy.mockRestore();
    await clearStatementFaults();
  });

  const holdFailureLogged = () =>
    errorSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes('claim-time hold failed'));

  it('heartbeat claim in the org context: the uninstall is held, the rest is delivered, the transaction commits', async () => {
    const uninstall = await automaticUninstall(t);
    const other = await queue(t, 'capture_pprof', {});
    await failStatementsOn(MAINTENANCE_TABLE);

    // inHeldContext writes a marker before and after the claim in the same
    // org-scoped transaction and asserts both committed.
    const claimed = await inHeldContext(t, async () =>
      claimPendingCommandsForDevice(
        { deviceId: t.deviceId, agentId: await deviceAgentId(t.deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );

    expect(claimed.map((c) => c.id)).toEqual([other.id]);
    expect(await statusOf(uninstall.id)).toBe('pending');
    expect(await statusOf(other.id)).toBe('sent');
    expect(holdFailureLogged()).toBe(true);
  });

  it('push claim in the system context: the uninstall is held as eligibility_check_failed and the transaction commits', async () => {
    const uninstall = await automaticUninstall(t);
    await failStatementsOn(MAINTENANCE_TABLE);

    const outcome = await inHeldSystemContext(t, () => claimPendingCommandForDelivery(uninstall.id));

    expect(outcome).toEqual({ status: 'held', id: uninstall.id, reason: 'eligibility_check_failed' });
    expect(await statusOf(uninstall.id)).toBe('pending');
    expect(holdFailureLogged()).toBe(true);
  });

  it('control: with no fault and no maintenance policy, the automatic uninstall is delivered', async () => {
    const uninstall = await automaticUninstall(t);

    const claimed = await inHeldContext(t, async () =>
      claimPendingCommandsForDevice(
        { deviceId: t.deviceId, agentId: await deviceAgentId(t.deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );

    expect(claimed.map((c) => c.id)).toEqual([uninstall.id]);
    expect(holdFailureLogged()).toBe(false);
  });
});
