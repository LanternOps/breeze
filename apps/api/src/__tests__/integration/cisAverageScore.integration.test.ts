/**
 * A CIS scan that evaluated no checks is stored with score 100. The average of
 * GET /cis/compliance and of the assistant's `get_cis_compliance` leaves it
 * out, as the posture report does; against real Postgres (RLS enforced).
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

/** One device per entry, each with its latest scan. */
async function averages(scans: Array<{ score: number; totalChecks: number }>) {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const orgId = env.organization.id;
  const [baseline] = await getTestDb().insert(cisBaselines).values({
    orgId, name: 'CIS', osType: 'windows', benchmarkVersion: '1.0.0', level: 'l1',
  }).returning();
  for (const scan of scans) {
    const device = await createDevice({ orgId, siteId: env.site.id });
    const passedChecks = Math.round((scan.score / 100) * scan.totalChecks);
    await getTestDb().insert(cisBaselineResults).values({
      orgId, deviceId: device.id, baselineId: baseline!.id, checkedAt: new Date(), findings: [],
      ...scan, passedChecks, failedChecks: scan.totalChecks - passedChecks,
    });
  }

  const res = await app.request('/cis/compliance', { headers: { Authorization: `Bearer ${env.token}` } });
  expect(res.status).toBe(200);
  const page = (await res.json()).summary;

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
  return { page, assistant };
}

describe('CIS average score leaves out scans that evaluated nothing (real Postgres)', () => {
  it('averages the assessed scans only', async () => {
    const { page, assistant } = await averages([
      { score: 40, totalChecks: 10 },
      { score: 60, totalChecks: 10 },
      { score: 100, totalChecks: 0 },
    ]);
    expect(page).toMatchObject({ averageScore: 50, devicesAudited: 3 });
    expect(assistant).toMatchObject({ averageScore: 50, devicesAudited: 3 });
  });

  it('has no average when no scan evaluated anything', async () => {
    const { page, assistant } = await averages([{ score: 100, totalChecks: 0 }]);
    expect(page).toMatchObject({ averageScore: null, devicesAudited: 1 });
    expect(assistant).toMatchObject({ averageScore: null, devicesAudited: 1 });
  });
});
