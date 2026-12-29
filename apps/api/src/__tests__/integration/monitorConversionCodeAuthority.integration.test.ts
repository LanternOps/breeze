/**
 * Whose rights a policy conversion needs, against live role rows. A preview
 * creates the monitors only to compare behaviour and rolls them back, so it
 * asks for no right to run their actions. A conversion that is kept does, for
 * the sources that it keeps and no others (monitorService.ts
 * `assertMonitorCodeAuthority`).
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import {
  automations, configPolicyAlertRules, configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies,
  devices, monitorConversions, monitorDefinitions,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { normalizeAutomationActions } from '../../services/automationRuntime';
import { convertPolicy, previewPolicyConversion } from '../../services/monitors/conversion';
import {
  assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

async function fixture(permissions: Array<{ resource: string; action: string }>) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(role.id, permissions);
  await assignUserToOrganization(user.id, org.id, role.id);

  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies).values({
    orgId: org.id, partnerId: null, name: 'Legacy rules', status: 'active', createdBy: null,
  }).returning();
  const [link] = await db.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'alert_rule' }).returning();
  const [plain, withCommand] = await db.insert(configPolicyAlertRules).values([
    { featureLinkId: link!.id, name: 'High CPU', severity: 'high' as const, sortOrder: 0,
      conditions: [{ type: 'metric', metric: 'cpu', operator: 'gt', value: 80 }] },
    { featureLinkId: link!.id, name: 'High memory', severity: 'high' as const, sortOrder: 1,
      conditions: [{ type: 'metric', metric: 'ram', operator: 'gt', value: 90 }] },
  ]).returning();
  const [automation] = await db.insert(automations).values({
    orgId: org.id, name: 'Restart on high memory', enabled: true,
    trigger: { type: 'event', eventType: 'alert.triggered', filter: { configPolicyAlertRuleId: withCommand!.id } },
    // As the automation routes store it.
    actions: normalizeAutomationActions([{ type: 'execute_command', command: 'Restart-Service Spooler' }]),
  }).returning();
  await db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: 'authority-fixture',
    osType: 'windows', osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online', deviceRole: 'server',
  });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id });

  const auth = {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: false },
    token: { mfa: true }, partnerId: partner.id, orgId: org.id, scope: 'organization',
    accessibleOrgIds: [org.id], canAccessOrg: (id: string) => id === org.id,
    orgCondition: (column: Parameters<typeof eq>[0]) => eq(column, org.id),
  } as unknown as AuthContext;
  return { auth, orgId: org.id, policyId: policy!.id, plainId: plain!.id, withCommandId: withCommand!.id, automationId: automation!.id };
}

async function preview(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await previewPolicyConversion(f.policyId, f.auth, { mode: 'inline' });
  if ('status' in result) throw new Error(`Unexpected preview status: ${result.status}`);
  return result;
}
const monitorsOf = (orgId: string) => getTestDb().select({ name: monitorDefinitions.name, responses: monitorDefinitions.responses })
  .from(monitorDefinitions).where(eq(monitorDefinitions.orgId, orgId));

const WRITE = [{ resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'write' }];

describe('the rights a policy conversion needs', () => {
  it('without scripts:execute: the preview works, the source with a command is refused, the plain one converts', async () => {
    const f = await fixture(WRITE);
    const shown = await preview(f);
    expect(shown.equivalence).toMatchObject({ devicesChecked: 1, deltas: [] });
    expect(shown.items.map((item) => item.outcome)).toEqual(['convertible', 'convertible', 'convertible']);
    expect(await monitorsOf(f.orgId)).toEqual([]);

    await expect(convertPolicy(f.policyId, shown.previewHash, f.auth)).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(convertPolicy(f.policyId, shown.previewHash, f.auth, { sourceIds: [f.withCommandId, f.automationId] }))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(await monitorsOf(f.orgId)).toEqual([]);
    expect(await getTestDb().select().from(monitorConversions).where(eq(monitorConversions.orgId, f.orgId))).toEqual([]);

    await convertPolicy(f.policyId, shown.previewHash, f.auth, { sourceIds: [f.plainId] });
    expect((await monitorsOf(f.orgId)).map((monitor) => monitor.responses)).toEqual([[]]);
    const rows = await getTestDb().select({ id: configPolicyAlertRules.id, retiredAt: configPolicyAlertRules.retiredAt })
      .from(configPolicyAlertRules).where(inArray(configPolicyAlertRules.id, [f.plainId, f.withCommandId]));
    expect(rows.find((row) => row.id === f.plainId)!.retiredAt).not.toBeNull();
    expect(rows.find((row) => row.id === f.withCommandId)!.retiredAt).toBeNull();
  });

  it('with scripts:execute the whole policy converts, the command included', async () => {
    const f = await fixture([...WRITE, { resource: 'scripts', action: 'execute' }]);
    const shown = await preview(f);
    await convertPolicy(f.policyId, shown.previewHash, f.auth);
    const kept = await monitorsOf(f.orgId);
    expect(kept).toHaveLength(2);
    expect(kept.flatMap((monitor) => monitor.responses)).toMatchObject([{ type: 'execute_command', command: 'Restart-Service Spooler' }]);
  });
});
