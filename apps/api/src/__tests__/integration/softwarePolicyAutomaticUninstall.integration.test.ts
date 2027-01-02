/**
 * A software policy that uninstalls software by itself, on real PostgreSQL
 * with the production auth middleware and the unprivileged application role:
 * making it uninstall more, linking it, assigning it (also partner-wide), and
 * the inventory's Deny and Clear on such a default list need devices.execute
 * and MFA. A refusal leaves every row as it was.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwarePolicyAutomaticUninstall.integration.test.ts
 */
import './setup';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, softwarePolicies,
} from '../../db/schema';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const WRITE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
const EXECUTE = [...WRITE, { resource: 'devices', action: 'execute' }];
const ON = { enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 72 } };
const RULES = { software: [{ name: 'Zoom' }, { name: 'Slack', vendor: 'Slack' }], allowUnknown: false };

const app = new Hono();
app.route('/software-policies', softwarePoliciesRoutes);
app.route('/configuration-policies', configPolicyRoutes);
app.route('/software-inventory', softwareInventoryRoutes);

const call = (env: TestEnvironment, method: string, path: string, body?: unknown) => app.request(path, {
  method,
  headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const person = (rolePermissions: typeof WRITE, over: { scope?: 'organization' | 'partner'; sessionWithSecondFactor?: boolean } = {}) =>
  setupTestEnvironment({ scope: 'organization', rolePermissions, sessionWithSecondFactor: true, ...over });

type PolicyValues = Partial<typeof softwarePolicies.$inferInsert>;
async function softwarePolicy(owner: PolicyValues, over: PolicyValues = {}) {
  const [row] = await getTestDb().insert(softwarePolicies)
    .values({ name: 'Fleet list', mode: 'blocklist', rules: RULES, ...ON, ...owner, ...over } as typeof softwarePolicies.$inferInsert)
    .returning();
  return row!;
}
async function configPolicy(owner: { orgId?: string; partnerId?: string }, over: Partial<typeof configurationPolicies.$inferInsert> = {}) {
  const [row] = await getTestDb().insert(configurationPolicies).values({ name: 'Baseline', status: 'active', ...owner, ...over }).returning();
  return row!.id;
}
const link = (configPolicyId: string, featurePolicyId: string) => getTestDb().insert(configPolicyFeatureLinks)
  .values({ configPolicyId, featureType: 'software_policy', featurePolicyId });
const policyRow = async (id: string) => (await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, id)))[0]!;
const linksOf = (id: string) => getTestDb().select().from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, id));
const assignmentsOf = (id: string) => getTestDb().select().from(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, id));

async function expectRefused(res: Response, code = 'ARM_REMOVE_EXECUTE_DENIED') {
  expect(res.status, await res.clone().text()).toBe(403);
  expect((await res.json()).code).toBe(code);
}

describe('writing a software policy that uninstalls by itself', () => {
  it('a mode change, a narrower allowlist and a shorter grace period need the right; the row stays as it was', async () => {
    const env = await person(WRITE);
    const orgId = env.organization.id;
    const blocklist = await softwarePolicy({ orgId });
    const allowlist = await softwarePolicy({ orgId }, { mode: 'allowlist' });
    await expectRefused(await call(env, 'PATCH', `/software-policies/${blocklist.id}`, { mode: 'allowlist' }));
    await expectRefused(await call(env, 'PATCH', `/software-policies/${allowlist.id}`, { rules: { ...RULES, software: [{ name: 'Zoom' }] } }));
    await expectRefused(await call(env, 'PATCH', `/software-policies/${allowlist.id}`, { remediationOptions: { autoUninstall: true, gracePeriod: 0 } }));
    for (const before of [blocklist, allowlist]) {
      const { mode, rules, remediationOptions, approvalGeneration } = await policyRow(before.id);
      expect({ mode, rules, remediationOptions, approvalGeneration }).toEqual({
        mode: before.mode, rules: before.rules, remediationOptions: before.remediationOptions, approvalGeneration: before.approvalGeneration,
      });
    }
    await expectRefused(await call(env, 'POST', `/software-policies?orgId=${orgId}`, { name: 'New', mode: 'allowlist', rules: RULES, ...ON }));
    expect(await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.name, 'New'))).toEqual([]);

    // Fewer uninstalls, or the same: devices.write is enough.
    for (const body of [
      { name: 'Renamed' },
      { mode: 'allowlist', rules: RULES, enforceMode: true, remediationOptions: ON.remediationOptions },
      { rules: { ...RULES, software: [...RULES.software, { name: '7-Zip' }] } },
      { remediationOptions: { autoUninstall: true, gracePeriod: 96 } },
      { rules: { ...RULES, allowUnknown: true } },
    ]) {
      const res = await call(env, 'PATCH', `/software-policies/${allowlist.id}`, body);
      expect(res.status, `${JSON.stringify(body)} ${await res.clone().text()}`).toBe(200);
    }
  });

  it('with devices.execute and MFA it is saved', async () => {
    const env = await person(EXECUTE);
    const policy = await softwarePolicy({ orgId: env.organization.id });
    expect((await call(env, 'PATCH', `/software-policies/${policy.id}`, { mode: 'allowlist' })).status).toBe(200);
    expect((await policyRow(policy.id)).mode).toBe('allowlist');
  });
});

describe('putting such a software policy into force through a configuration policy', () => {
  it('linking and assigning it need the right, and write nothing without it', async () => {
    const env = await person(WRITE);
    const orgId = env.organization.id;
    const armed = await softwarePolicy({ orgId });
    const plain = await softwarePolicy({ orgId }, { name: 'Report only', enforceMode: false });
    const configId = await configPolicy({ orgId });
    const add = (featurePolicyId: string) => call(env, 'POST', `/configuration-policies/${configId}/features`, { featureType: 'software_policy', featurePolicyId });
    await expectRefused(await add(armed.id));
    expect(await linksOf(configId)).toEqual([]);
    expect((await add(plain.id)).status).toBe(201);

    const assignable = await configPolicy({ orgId }, { name: 'Carries it' });
    await link(assignable, armed.id);
    await expectRefused(await call(env, 'POST', `/configuration-policies/${assignable}/assignments`, { level: 'organization', targetId: orgId }));
    expect(await assignmentsOf(assignable)).toEqual([]);
    const plainAssign = await call(env, 'POST', `/configuration-policies/${configId}/assignments`, { level: 'organization', targetId: orgId });
    expect(plainAssign.status, await plainAssign.clone().text()).toBe(201);
  });

  it('an allowlist that allows unknown software and has denied titles needs it to link and to assign it, one without them does not', async () => {
    const OPEN = { software: [{ name: 'Zoom' }], allowUnknown: true };
    const denies = (autoRemove?: boolean) => ({ ...OPEN, denied: [{ name: 'Example Toolbar', ...(autoRemove ? { autoRemove } : {}) }] });
    for (const [permissions, ok] of [[WRITE, false], [EXECUTE, true]] as const) {
      const env = await person(permissions);
      const orgId = env.organization.id;
      const removes: PolicyValues[] = [
        { rules: denies() },
        { rules: denies(true), remediationOptions: null },
      ];
      const reports: PolicyValues[] = [
        { rules: OPEN },
        { rules: denies(), remediationOptions: null },
        { rules: denies(true), enforceMode: false },
      ];
      for (const [index, values] of [...removes, ...reports].entries()) {
        const allowed = ok || index >= removes.length;
        const list = await softwarePolicy({ orgId }, { mode: 'allowlist', name: `List ${index}`, ...values });
        const links = await configPolicy({ orgId }, { name: `Links ${index}` });
        const linked = await call(env, 'POST', `/configuration-policies/${links}/features`, { featureType: 'software_policy', featurePolicyId: list.id });
        const carries = await configPolicy({ orgId }, { name: `Carries ${index}` });
        await link(carries, list.id);
        const assigned = await call(env, 'POST', `/configuration-policies/${carries}/assignments`, { level: 'organization', targetId: orgId });
        for (const res of [linked, assigned]) {
          if (allowed) expect(res.status, `${index} ${await res.clone().text()}`).toBe(201);
          else await expectRefused(res);
        }
        expect(await linksOf(links)).toHaveLength(allowed ? 1 : 0);
        expect(await assignmentsOf(carries)).toHaveLength(allowed ? 1 : 0);
      }
    }
  });

  it('one that installs software by itself needs the same right to link and to assign it', async () => {
    const INSTALLS: PolicyValues = { mode: 'allowlist', remediationOptions: { autoInstall: true } };
    for (const [permissions, ok] of [[WRITE, false], [EXECUTE, true]] as const) {
      const env = await person(permissions);
      const orgId = env.organization.id;
      const installs = await softwarePolicy({ orgId }, INSTALLS);
      const off = await softwarePolicy({ orgId }, { ...INSTALLS, name: 'Switched off', isActive: false });
      const linkTo = async (featurePolicyId: string) => {
        const id = await configPolicy({ orgId }, { name: `Links ${featurePolicyId}` });
        return { id, res: await call(env, 'POST', `/configuration-policies/${id}/features`, { featureType: 'software_policy', featurePolicyId }) };
      };
      const linked = await linkTo(installs.id);
      const carries = await configPolicy({ orgId }, { name: 'Carries it' });
      await link(carries, installs.id);
      const assigned = await call(env, 'POST', `/configuration-policies/${carries}/assignments`, { level: 'organization', targetId: orgId });
      for (const res of [linked.res, assigned]) {
        if (ok) expect(res.status, await res.clone().text()).toBe(201);
        else await expectRefused(res, 'DEVICES_EXECUTE_REQUIRED');
      }
      expect(await linksOf(linked.id)).toHaveLength(ok ? 1 : 0);
      expect(await assignmentsOf(carries)).toHaveLength(ok ? 1 : 0);
      expect((await linkTo(off.id)).res.status).toBe(201);
    }
  });

  it('a partner-wide assignment needs it too', async () => {
    for (const [permissions, ok] of [[WRITE, false], [EXECUTE, true]] as const) {
      const env = await person(permissions, { scope: 'partner' });
      const partnerId = env.partner.id;
      const armed = await softwarePolicy({ partnerId }, { mode: 'allowlist' });
      const configId = await configPolicy({ partnerId });
      await link(configId, armed.id);
      const res = await call(env, 'POST', `/configuration-policies/${configId}/assignments`, { level: 'partner', targetId: partnerId });
      if (ok) expect(res.status, await res.clone().text()).toBe(201);
      else await expectRefused(res);
      expect(await assignmentsOf(configId)).toHaveLength(ok ? 1 : 0);
    }
  });
});

describe('inventory actions on default lists that uninstall by themselves', () => {
  it('Deny that links and assigns the list again needs the right, and saves no entry without it', async () => {
    for (const [permissions, ok] of [[WRITE, false], [EXECUTE, true]] as const) {
      const env = await person(permissions);
      const orgId = env.organization.id;
      // The title is on the list already: only the link and the assignment are new.
      const list = await softwarePolicy({ orgId }, { name: 'Default Blocklist' });
      const deny = (confirm?: { takeover: string }) =>
        call(env, 'POST', '/software-inventory/deny', { softwareName: 'Zoom', ...(confirm ? { confirm } : {}) });
      const res = await deny();
      if (ok) {
        // The list applies to no device yet: that its stored rules come into force is asked, after the right is checked.
        expect(res.status, await res.clone().text()).toBe(409);
        const question = await res.json() as { code: string; confirmCode: string };
        expect(question.code).toBe('SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED');
        const confirmed = await deny({ takeover: question.confirmCode });
        expect(confirmed.status, await confirmed.clone().text()).toBe(200);
      } else await expectRefused(res);
      const configs = await getTestDb().select().from(configurationPolicies).where(eq(configurationPolicies.orgId, orgId));
      expect(configs).toHaveLength(ok ? 1 : 0);
      expect((await policyRow(list.id)).rules).toEqual(RULES);
    }
  });

  it('Clear on a list with a denied title needs the right where the list is strict, and keeps the denial', async () => {
    const env = await person(WRITE);
    const orgId = env.organization.id;
    const rules = { ...RULES, denied: [{ name: 'Example Toolbar', since: '2026-01-01T00:00:00.000Z' }] };
    const list = await softwarePolicy({ orgId }, { name: 'Default Allowlist', mode: 'allowlist', rules });
    await expectRefused(await call(env, 'POST', '/software-inventory/clear', { softwareName: 'Zoom' }));
    expect((await policyRow(list.id)).rules).toEqual(rules);
    // Where unknown software is allowed, a title without its rule stays.
    await getTestDb().update(softwarePolicies).set({ rules: { ...rules, allowUnknown: true } }).where(eq(softwarePolicies.id, list.id));
    const cleared = await call(env, 'POST', '/software-inventory/clear', { softwareName: 'Zoom' });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect((await policyRow(list.id)).rules).toEqual({ ...rules, software: [RULES.software[1]], allowUnknown: true });
  });

  it('Clear off the Default Allowlist needs the right; Approve does not', async () => {
    const env = await person(WRITE);
    const orgId = env.organization.id;
    const list = await softwarePolicy({ orgId }, { name: 'Default Allowlist', mode: 'allowlist' });
    const configId = await configPolicy({ orgId }, { name: 'Default Allowlist Config' });
    await link(configId, list.id);
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: configId, level: 'organization', targetId: orgId, priority: 0 });
    await expectRefused(await call(env, 'POST', '/software-inventory/clear', { softwareName: 'Zoom' }));
    expect((await policyRow(list.id)).rules).toEqual(RULES);
    const approved = await call(env, 'POST', '/software-inventory/approve', { softwareName: '7-Zip' });
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect((await policyRow(list.id)).rules).toMatchObject({ software: [{ name: 'Zoom' }, { name: 'Slack' }, { name: '7-Zip' }] });
  });
});
