/**
 * A software deployment that the assistant makes after the approval of a person
 * (#15461), from the question to the rows: the text the person reads, what ends
 * the approval, and who is named as the maker.
 *
 * Real Postgres (breeze_app, forced RLS) and Redis, the real approve route and
 * the real release. Only the check of the running servers and the push to an
 * agent are replaced.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  serverFeatureReady: async () => ({ ok: true }),
}));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dispatchCommandToAgent: async () => ({ status: 'sent' }),
}));
/** The services work; `broken` makes the count of the approval fail. */
const count = vi.hoisted(() => ({ broken: false }));
vi.mock('../../services/policyWindowPreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/policyWindowPreview')>();
  return {
    ...actual,
    previewPolicyWindows: (...args: Parameters<typeof actual.previewPolicyWindows>) => {
      if (count.broken) throw new Error('the windows cannot be read');
      return actual.previewPolicyWindows(...args);
    },
  };
});

import {
  actionIntents, configPolicyAssignments, deploymentResults, softwareDeployments, softwareVersions,
} from '../../db/schema';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { approvalRoutes } from '../../routes/approvals';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { createAccessToken } from '../../services/jwt';
import { PERMISSIONS } from '../../services/permissions';
import { assignUserToOrganization, createDevice, createRole, createUser, grantRolePermissions } from './db-utils';
import { createWindowPolicy, seedWindowOrganizations, type WindowOrganization } from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const TOOL = 'manage_software_deployments';
const approvals = new Hono().route('/approvals', approvalRoutes);

let partnerId: string;
let org: WindowOrganization;
let person: { id: string; email: string; roleId: string };
let deviceIds: string[];

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  count.broken = false;
  ({ partnerId, first: org } = await seedWindowOrganizations());
  // Only the first site has a window.
  await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, org.policyId));
  await createWindowPolicy({ owner: { orgId: org.orgId }, target: { level: 'site', id: org.siteIds[0] } });
  const role = await createRole({ scope: 'organization', orgId: org.orgId });
  await grantRolePermissions(role.id, [PERMISSIONS.DEVICES_EXECUTE, PERMISSIONS.DEVICES_READ]);
  const user = await createUser({ partnerId, orgId: org.orgId });
  await assignUserToOrganization(user.id, org.orgId, role.id);
  person = { id: user.id, email: user.email, roleId: role.id };
  deviceIds = [];
  for (const siteId of [org.siteIds[0], org.siteIds[0], org.siteIds[1]]) deviceIds.push((await createDevice({ orgId: org.orgId, siteId })).id);
});

const claims = () => ({
  sub: person.id, email: person.email, roleId: person.roleId, orgId: org.orgId, partnerId, scope: 'organization' as const, mfa: true,
});
function auth(): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: person.id, email: person.email, name: 'Person', isPlatformAdmin: false },
    token: { ...claims(), type: 'access' },
    partnerId, orgId: org.orgId, scope: 'organization', accessibleOrgIds: [org.orgId], ...buildOrgAccessClosures([org.orgId]),
  } as AuthContext;
}
const intentOf = async (id: string) => (await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, id)))[0]!;
const deployments = () => getTestDb().select().from(softwareDeployments).where(eq(softwareDeployments.orgId, org.orgId));

/** The assistant asks, the person approves. */
async function approved(over: Record<string, unknown> = {}) {
  const asked = await createActionIntent(auth(), {
    toolName: TOOL,
    input: { action: 'create', name: 'Reader', softwareVersionId: org.versionId, deviceIds, scheduleType: 'policy_window', ...over },
    source: 'chat',
  });
  expect((await intentOf(asked.id)).effectDigest).toMatch(/^[0-9a-f]{64}$/);
  const token = await createAccessToken({ ...claims(), aep: 1, mep: 1, sid: randomUUID() });
  const answer = await approvals.request(`/approvals/${asked.requesterApprovalRequestId}/approve`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  expect(answer.status).toBe(200);
  return asked.id;
}

describe('a deployment into the maintenance windows that a person approves', () => {
  runDb('says the package, the devices, the wait and the counted windows', async () => {
    const { impactSummary } = await intentOf(await approved());
    expect(impactSummary).toMatch(new RegExp(
      '^Installs "window fixture 1\\.0\\.0" on 3 devices, in each device\'s maintenance window, for up to 35 days\\. '
      + '2 of them have a window in that time and 1 has none, counted \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC; 2 of the windows were open then, ',
    ));
  });

  runDb('works without the counts, says so, and shows no zero', async () => {
    count.broken = true;
    const id = await approved();
    const { impactSummary } = await intentOf(id);
    expect(impactSummary).toContain('How many of them have a window could not be counted.');
    expect(impactSummary).not.toMatch(/\b0 (of|have)\b/);
    await releaseApprovedIntent(id);
    expect((await intentOf(id)).status).toBe('completed');
    expect(await deployments()).toHaveLength(1);
  });

  runDb('a policy change after the approval does not end it', async () => {
    const id = await approved();
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.targetId, org.siteIds[0]));
    await releaseApprovedIntent(id);
    expect(await intentOf(id)).toMatchObject({ status: 'completed', errorCode: null });
    const [made] = await deployments();
    expect(made).toMatchObject({ scheduleType: 'policy_window', dispatchedAt: null });
    const rows = await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.deploymentId, made!.id));
    expect(rows.map((row) => row.deviceId).sort()).toEqual([...deviceIds].sort());
    for (const row of rows) expect(row).toMatchObject({ status: 'pending', deviceCommandId: null, windowNextCheckAt: expect.any(Date) });
  });

  runDb('a package change does', async () => {
    const id = await approved();
    await getTestDb().update(softwareVersions).set({ downloadUrl: 'https://example.invalid/other.exe' }).where(eq(softwareVersions.id, org.versionId));
    await releaseApprovedIntent(id);
    expect(await intentOf(id)).toMatchObject({ status: 'failed', errorCode: 'content_changed', executedAt: null });
    expect(await deployments()).toHaveLength(0);
  });

  runDb('the maker is the person who asked and approved, the same as with immediate', async () => {
    for (const scheduleType of ['policy_window', 'immediate']) {
      const id = await approved({ scheduleType, name: scheduleType });
      await releaseApprovedIntent(id);
      expect(await intentOf(id), scheduleType).toMatchObject({ status: 'completed', errorCode: null });
    }
    const made = await deployments();
    expect(made.map((row) => row.scheduleType).sort()).toEqual(['immediate', 'policy_window']);
    for (const row of made) expect(row.createdBy, row.scheduleType).toBe(person.id);
  });
});
