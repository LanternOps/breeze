/**
 * GET /security/admin-audit?issue=any_issue against real Postgres as `breeze_app`:
 * the number "With issues" (`summary.devicesWithIssues`) and the list it opens hold
 * the same devices, for a caller of two organizations and for one of a single one.
 * Each device names its organization.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/securityAdminAuditAnyIssue.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { devices, securityStatus } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { securityRoutes } from '../../routes/security';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const plain = { username: 'ada', isBuiltIn: false, enabled: true };
/** What each device sent of its administrators; null for a device without a report. */
const SUMMARIES: Record<string, unknown> = {
  builtin: { adminCount: 2, accounts: [{ username: 'root', isBuiltIn: true, enabled: true }, plain] },
  stale: { adminCount: 1, accounts: [{ ...plain, lastLogin: '2020-01-01T00:00:00Z' }] },
  oldpassword: { adminCount: 1, accounts: [{ ...plain, passwordAgeDays: 400 }] },
  // It counted an account with an issue, and did not say which.
  counted: { adminCount: 3, defaultAccountCount: 1 },
  clean: { adminCount: 1, accounts: [plain] },
  silent: null,
};
const WITH_ISSUES = ['builtin', 'counted', 'oldpassword', 'stale'];

const app = new Hono();
app.use(authMiddleware);
app.route('/security', securityRoutes);

type Body = { data: Array<{ deviceName: string; hasIssues: boolean; orgId: string; orgName: string | null }>; pagination: { total: number }; summary: { devicesWithIssues: number; totalDevices: number } };
async function audit(token: string, query = '') {
  const res = await app.request(`/security/admin-audit?limit=100${query}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as Body };
}

async function addFleet(orgId: string, siteId: string, label: string) {
  const rows = await getTestDb().insert(devices).values(Object.keys(SUMMARIES).map((name) => ({
    orgId, siteId, agentId: randomUUID(), hostname: `${label}-${name}`,
    osType: name === 'stale' ? 'linux' as const : 'windows' as const, osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online' as const,
  }))).returning({ id: devices.id, hostname: devices.hostname });
  await getTestDb().insert(securityStatus).values(rows
    .map((row) => ({ deviceId: row.id, orgId, provider: 'windows_defender' as const, localAdminSummary: SUMMARIES[row.hostname.slice(label.length + 1)] }))
    .filter((row) => row.localAdminSummary !== null));
}

describe('GET /security/admin-audit?issue=any_issue', () => {
  runDb('lists the devices the number "With issues" counts, in every organization the caller has and in no other', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const two = await createOrganization({ partnerId: env.partner.id, name: 'Two' });
    const foreign = await setupTestEnvironment({ scope: 'organization' });
    await addFleet(env.organization.id, env.site.id, 'one');
    await addFleet(two.id, (await createSite({ orgId: two.id })).id, 'two');
    await addFleet(foreign.organization.id, foreign.site.id, 'foreign');
    const named = (...labels: string[]) => labels.flatMap((label) => WITH_ISSUES.map((name) => `${label}-${name}`)).sort();

    for (const { token, filter, expected } of [
      { token: env.token, filter: '', expected: named('one', 'two') },
      { token: env.token, filter: `&orgId=${two.id}`, expected: named('two') },
      { token: env.token, filter: '&os=linux', expected: ['one-stale', 'two-stale'] },
      { token: foreign.token, filter: '', expected: named('foreign') },
    ]) {
      const number = (await audit(token, filter)).body.summary.devicesWithIssues;
      const { status, body } = await audit(token, `${filter}&issue=any_issue`);
      expect(status).toBe(200);
      expect(body.data.map((row) => row.deviceName).sort()).toEqual(expected);
      expect(body.pagination.total).toBe(number);
      expect(body.summary).toMatchObject({ devicesWithIssues: number, totalDevices: number });
    }
  });

  runDb('names the organization of each device, also of equal hostnames, and only of devices the caller may see', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const two = await createOrganization({ partnerId: env.partner.id, name: 'Two' });
    const foreign = await setupTestEnvironment({ scope: 'organization' });
    await addFleet(env.organization.id, env.site.id, 'pc');
    await addFleet(two.id, (await createSite({ orgId: two.id })).id, 'pc');
    await addFleet(foreign.organization.id, foreign.site.id, 'pc');
    const owners = (body: Body) => [...new Set(body.data.map((row) => `${row.orgId} ${row.orgName}`))].sort();
    const [first, second, third] = [`${env.organization.id} ${env.organization.name}`, `${two.id} Two`, `${foreign.organization.id} ${foreign.organization.name}`];

    const all = (await audit(env.token)).body;
    expect(all.data).toHaveLength(2 * Object.keys(SUMMARIES).length);
    expect(owners(all)).toEqual([first, second].sort());
    expect(all.data.filter((row) => row.deviceName === 'pc-stale').map((row) => row.orgName).sort()).toEqual([env.organization.name, 'Two'].sort());
    expect(owners((await audit(env.token, `&orgId=${two.id}`)).body)).toEqual([second]);
    expect(owners((await audit(foreign.token)).body)).toEqual([third]);
  });
});
