/**
 * A CIS scan that evaluated no checks is stored with score 100 and one that
 * failed with score 0. The average and the device counts of GET /cis/compliance
 * and of the assistant's `get_cis_compliance` leave both out, count a device
 * once and skip baselines that are switched off; against real Postgres (RLS).
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/cisAverageScore.integration.test.ts
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { withDbAccessContext } from '../../db';
import { cisBaselineResults, cisBaselines } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { cisHardeningRoutes } from '../../routes/cisHardening';
import type { AiTool } from '../../services/aiTools';
import { registerCisBenchmarkTools } from '../../services/aiToolsCisBenchmark';
import { getTestDb } from './setup';
import { createDevice, setupTestEnvironment } from './db-utils';

const app = new Hono().route('/cis', cisHardeningRoutes);

type Scan = {
  score: number; totalChecks: number; summary?: Record<string, unknown>;
  /** Default: a device and the active baseline of its own. */
  device?: number; baseline?: 'active' | 'second' | 'off';
};

/** One latest scan per entry. */
async function averages(scans: Scan[]) {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const orgId = env.organization.id;
  const shared = { orgId, osType: 'windows' as const, benchmarkVersion: '1.0.0', level: 'l1' as const };
  const baselines = await getTestDb().insert(cisBaselines).values([
    { ...shared, name: 'active' }, { ...shared, name: 'second' }, { ...shared, name: 'off', isActive: false },
  ]).returning();
  const created = new Map<number, string>();
  for (const [index, { device: deviceNo = index, baseline: baselineName = 'active', ...scan }] of scans.entries()) {
    if (!created.has(deviceNo)) created.set(deviceNo, (await createDevice({ orgId, siteId: env.site.id })).id);
    const baseline = baselines.find((row) => row.name === baselineName)!;
    const passedChecks = Math.round((scan.score / 100) * scan.totalChecks);
    await getTestDb().insert(cisBaselineResults).values({
      orgId, deviceId: created.get(deviceNo)!, baselineId: baseline.id, checkedAt: new Date(), findings: [],
      ...scan, passedChecks, failedChecks: scan.totalChecks - passedChecks,
    });
  }

  const res = await app.request('/cis/compliance', { headers: { Authorization: `Bearer ${env.token}` } });
  expect(res.status).toBe(200);
  const { summary: page, data: rows } = await res.json();

  const tools = new Map<string, AiTool>();
  registerCisBenchmarkTools(tools);
  const auth = {
    user: { id: env.user.id }, orgId, partnerId: env.partner.id, scope: 'organization', accessibleOrgIds: [orgId],
    orgCondition: () => undefined, canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
  const assistant = JSON.parse(await withDbAccessContext(
    { scope: 'organization', orgId, accessibleOrgIds: [orgId], currentPartnerId: env.partner.id },
    async () => tools.get('get_cis_compliance')!.handler({}, auth),
  ) as string).summary;
  return { page, assistant, rows };
}

describe('CIS average score leaves out scans that evaluated nothing (real Postgres)', () => {
  it('averages the assessed scans only', async () => {
    const { page, assistant } = await averages([
      { score: 40, totalChecks: 10 },
      { score: 60, totalChecks: 10 },
      { score: 100, totalChecks: 0 },
    ]);
    expect(page).toMatchObject({ averageScore: 50, devicesAudited: 2, scanFailedDevices: 1 });
    expect(assistant).toMatchObject({ averageScore: 50, devicesAudited: 2, scanFailedDevices: 1 });
  });

  it('has no average when no scan evaluated anything', async () => {
    const { page, assistant } = await averages([{ score: 100, totalChecks: 0 }]);
    expect(page).toMatchObject({ averageScore: null, devicesAudited: 0, scanFailedDevices: 1 });
    expect(assistant).toMatchObject({ averageScore: null, devicesAudited: 0, scanFailedDevices: 1 });
  });

  it('counts a device once, over the baselines that are switched on', async () => {
    const { page, assistant, rows } = await averages([
      { device: 1, score: 40, totalChecks: 10 },
      { device: 1, baseline: 'second', score: 60, totalChecks: 10 },
      { device: 1, baseline: 'off', score: 0, totalChecks: 10 },
      { device: 2, score: 100, totalChecks: 10 },
      { device: 3, baseline: 'off', score: 0, totalChecks: 10 },
    ]);
    const expected = { averageScore: 67, devicesAudited: 2, failingDevices: 1, compliantDevices: 1, scanFailedDevices: 0 };
    expect(page).toEqual(expected);
    expect(assistant).toEqual(expected);
    expect(rows).toHaveLength(5);
  });

  it('leaves out a scan that failed, and says why it did', async () => {
    const { page, assistant, rows } = await averages([
      { score: 80, totalChecks: 10, summary: { commandStatus: 'completed' } },
      { score: 0, totalChecks: 1, summary: { commandStatus: 'timeout', error: 'command timed out' } },
      { score: 0, totalChecks: 1, summary: { commandStatus: 'completed', parseError: 'Collector output was empty' } },
    ]);
    const expected = { averageScore: 80, devicesAudited: 1, failingDevices: 1, compliantDevices: 0, scanFailedDevices: 2 };
    expect(page).toEqual(expected);
    expect(assistant).toEqual(expected);
    const failures = (rows as Array<{ result: { score: number | null; scanFailure: unknown } }>).map(({ result }) => [result.score, result.scanFailure]);
    expect(failures).toEqual(expect.arrayContaining([
      [80, null],
      [null, { kind: 'failed', reason: 'command timed out' }],
      [null, { kind: 'failed', reason: 'Collector output was empty' }],
    ]));
  });
});
