/**
 * An automatic software policy uninstall that waited for its device is judged
 * again when it is claimed, against the live policy, assignment and inventory.
 * Real Postgres, as `breeze_app`, in the context the heartbeat builds
 * (organization scope, the organization's partner as current partner).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, softwareComplianceStatus,
  softwareInventory, softwarePolicies,
} from '../../db/schema';
import '../../services/deviceActionCommandRevalidation';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { PERMISSIONS } from '../../services/permissions';
import {
  assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite, createUser, deviceAgentId, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const AGENT_CAPS = { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as const;
const TITLE = 'Example Toolbar';
type Rule = { name: string; autoRemove?: boolean; minVersion?: string; maxVersion?: string };

describe('an automatic uninstall at the claim', () => {
  let t: { partnerId: string; orgId: string; deviceId: string };
  let list: { policyId: string; configId: string };

  /** A software policy, its configuration policy and an assignment to the organization. */
  async function linked(owner: { orgId: string } | { partnerId: string }, rules: Rule[], priority = 0) {
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      ...owner, name: `list ${randomUUID()}`, mode: 'blocklist', rules: { software: rules }, enforceMode: true,
    }).returning();
    const [config] = await getTestDb().insert(configurationPolicies).values({ ...owner, name: `config ${randomUUID()}`, status: 'active' }).returning();
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
    await getTestDb().insert(configPolicyAssignments).values('orgId' in owner
      ? { configPolicyId: config!.id, level: 'organization', targetId: owner.orgId, priority }
      : { configPolicyId: config!.id, level: 'partner', targetId: owner.partnerId, priority });
    return { policyId: policy!.id, configId: config!.id };
  }
  async function queue(over: { name?: string; version?: string; createdBy?: string; policyId?: string } = {}) {
    const [compliance] = await getTestDb().insert(softwareComplianceStatus).values({
      deviceId: t.deviceId, policyId: over.policyId ?? list.policyId, status: 'violation', lastChecked: new Date(), violations: [], remediationStatus: 'pending',
    }).onConflictDoUpdate({ target: [softwareComplianceStatus.deviceId, softwareComplianceStatus.policyId], set: { remediationStatus: 'pending' } }).returning();
    const [row] = await getTestDb().insert(deviceCommands).values({
      deviceId: t.deviceId, type: 'software_uninstall', status: 'pending', createdBy: over.createdBy ?? null, submittedOrgId: t.orgId,
      payload: {
        name: over.name ?? TITLE, version: over.version ?? '1.0', policyId: over.policyId ?? list.policyId,
        complianceStatusId: compliance!.id, source: 'software_policy',
      },
    }).returning();
    return row!.id;
  }
  const agentContext = (over: Partial<DbAccessContext> = {}): DbAccessContext => ({
    scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], accessiblePartnerIds: [], currentPartnerId: t.partnerId, ...over,
  });
  async function claim(context: DbAccessContext | 'system' = agentContext()) {
    const agentId = await deviceAgentId(t.deviceId);
    const run = () => claimPendingCommandsForDevice({ deviceId: t.deviceId, agentId, installIncarnation: 1 }, 10, 'agent', undefined, { ...AGENT_CAPS });
    const claimed = context === 'system' ? await withSystemDbAccessContext(run) : await withDbAccessContext(context, run);
    return claimed.map((c) => c.id);
  }
  async function stored(id: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id));
    const result = row!.result as { reason?: string; error?: string } | null;
    return { status: row!.status, reason: result?.reason, explained: /no longer removed this application/.test(result?.error ?? '') };
  }
  const CANCELLED = { status: 'cancelled', reason: 'removal_no_longer_applies', explained: true };
  const inventory = (values: { name?: string; version?: string }) =>
    getTestDb().update(softwareInventory).set(values).where(eq(softwareInventory.deviceId, t.deviceId));

  beforeEach(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    t = { partnerId: partner.id, orgId: org.id, deviceId: device.id };
    await getTestDb().insert(softwareInventory).values({ deviceId: device.id, orgId: org.id, name: TITLE, vendor: 'Example', version: '1.0', lastSeen: new Date() });
    list = await linked({ orgId: org.id }, [{ name: TITLE, autoRemove: true }]);
  });

  runDb('is delivered while the policy still removes the title, on both claim legs', async () => {
    const id = await queue();
    expect(await claim()).toEqual([id]);
    const pushed = await queue();
    expect(await claim('system')).toEqual([pushed]);
  });

  runDb('is delivered for a partner-wide policy, which the agent context can read', async () => {
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, list.configId));
    const wide = await linked({ partnerId: t.partnerId }, [{ name: TITLE, autoRemove: true }]);
    const id = await queue({ policyId: wide.policyId });
    expect(await claim()).toEqual([id]);
  });

  runDb.each([
    ['the rule no longer removes the title', () => getTestDb().update(softwarePolicies).set({ rules: { software: [{ name: TITLE }] } }).where(eq(softwarePolicies.id, list.policyId))],
    ['enforcement is off', () => getTestDb().update(softwarePolicies).set({ enforceMode: false }).where(eq(softwarePolicies.id, list.policyId))],
    ['the policy is inactive', () => getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, list.policyId))],
    ['the policy no longer reaches the device', () => getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, list.configId))],
    ['the device no longer reports the title', () => inventory({ name: 'Example Toolbar Pro' })],
  ] as const)('is cancelled when %s, and the compliance row is free to decide again', async (_label, change) => {
    const id = await queue();
    await change();
    expect(await claim()).toEqual([]);
    expect(await stored(id)).toEqual(CANCELLED);
    const [row] = await getTestDb().select().from(softwareComplianceStatus).where(eq(softwareComplianceStatus.policyId, list.policyId));
    expect(row!.remediationStatus).not.toBe('pending');
  });

  runDb('follows a title that updated itself, unless a rule limits the title to some versions', async () => {
    const id = await queue();
    await inventory({ version: '2.0' });
    expect(await claim()).toEqual([id]);

    const limited = await queue({ version: '1.0' });
    await getTestDb().update(softwarePolicies).set({ rules: { software: [{ name: TITLE, autoRemove: true, maxVersion: '1.9' }, { name: `${TITLE}*`, autoRemove: true, minVersion: '1.5' }] } })
      .where(eq(softwarePolicies.id, list.policyId));
    expect(await claim()).toEqual([]);
    expect(await stored(limited)).toEqual(CANCELLED);
  });

  runDb('is cancelled when a partner-wide policy no longer removes the title, while others it still removes are delivered', async () => {
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, list.configId));
    const wide = await linked({ partnerId: t.partnerId }, [{ name: TITLE, autoRemove: true }]);
    const kept = await queue({ policyId: wide.policyId });
    const gone = await queue({ policyId: wide.policyId, name: 'Removed Already' });
    expect(await claim()).toEqual([kept]);
    expect(await stored(gone)).toEqual(CANCELLED);
    const later = await queue({ policyId: wide.policyId });
    await getTestDb().update(softwarePolicies).set({ rules: { software: [{ name: TITLE }] } }).where(eq(softwarePolicies.id, wide.policyId));
    expect(await claim()).toEqual([]);
    expect(await stored(later)).toEqual(CANCELLED);
  });

  runDb('for an allowlist, is delivered until the title is allowed', async () => {
    const set = (rules: Rule[]) => getTestDb().update(softwarePolicies)
      .set({ mode: 'allowlist', rules: { software: rules }, remediationOptions: { autoUninstall: true } }).where(eq(softwarePolicies.id, list.policyId));
    await set([{ name: 'Something Else' }]);
    const id = await queue();
    expect(await claim()).toEqual([id]);
    const later = await queue();
    await set([{ name: 'Something Else' }, { name: TITLE }]);
    expect(await claim()).toEqual([]);
    expect(await stored(later)).toEqual(CANCELLED);
  });

  runDb('is cancelled when a closer policy now decides on the device', async () => {
    const id = await queue();
    const other = await linked({ orgId: t.orgId }, [{ name: 'Something Else' }], -1);
    expect(other.policyId).not.toBe(list.policyId);
    expect(await claim()).toEqual([]);
    expect(await stored(id)).toEqual(CANCELLED);
  });

  runDb('a person\'s uninstall is not judged by the policy', async () => {
    const user = await createUser({ partnerId: t.partnerId, orgId: null, email: `u-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'partner', partnerId: t.partnerId });
    await grantRolePermissions(role.id, [PERMISSIONS.DEVICES_READ, PERMISSIONS.DEVICES_EXECUTE]);
    await assignUserToPartner(user.id, t.partnerId, role.id, 'all');
    const id = await queue({ createdBy: user.id });
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, list.configId));
    expect(await claim()).toEqual([id]);
  });

  runDb('waits, and is not cancelled, in a context that cannot read the partner\'s policies', async () => {
    const id = await queue();
    expect(await claim(agentContext({ currentPartnerId: null }))).toEqual([]);
    expect((await stored(id)).status).toBe('pending');
    expect(await withDbAccessContext(agentContext(), () => db.select({ id: softwarePolicies.id }).from(softwarePolicies))).toHaveLength(1);
  });
});
