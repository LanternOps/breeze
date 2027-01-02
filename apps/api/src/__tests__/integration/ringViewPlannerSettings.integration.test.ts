/**
 * GET /update-rings/:id/patches?view=catalog reads its page of rows under the
 * planner settings of a whole-ring read (`overWholeRing`), and puts them back.
 * The page query's own column for the operating system is swapped for one that
 * says which settings it ran under.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/ringViewPlannerSettings.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { db } from '../../db';
import { devicePatches, patches, patchPolicies } from '../../db/schema';
import { createDevice, createIntegrationTestClient } from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';

// What a request starts with: jit is off for its database role (ensureAppRole).
const DEFAULTS = 'on/off';
const SETTINGS = sql<string>`current_setting('enable_nestloop') || '/' || current_setting('jit')`;
const probe = vi.hoisted(() => ({ fail: false, afterView: [] as string[] }));

vi.mock('../../routes/patches/list', async (original) => ({
  ...(await original<typeof import('../../routes/patches/list')>()),
  catalogLatestOsSql: () => (probe.fail ? sql`(1 / (length(${patches.title}) * 0))::text` : SETTINGS),
}));
// The first read after the view, in the same transaction.
vi.mock('../../services/patchOutstandingDevices', async (original) => {
  const actual = await original<typeof import('../../services/patchOutstandingDevices')>();
  return {
    ...actual,
    loadOutstandingDeviceCounts: async (...args: Parameters<typeof actual.loadOutstandingDeviceCounts>) => {
      const [row] = (await db.execute(sql`SELECT ${SETTINGS} AS settings`)) as unknown as Array<{ settings: string }>;
      probe.afterView.push(row!.settings);
      return actual.loadOutstandingDeviceCounts(...args);
    },
  };
});

const app = buildUserApp();
let read: (params?: Record<string, string>) => Promise<Response>;

beforeEach(async () => {
  probe.fail = false;
  probe.afterView = [];
  const { env, token } = await createIntegrationTestClient(app, { scope: 'partner' });
  const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
  const [patch] = await getTestDb().insert(patches).values({
    source: 'microsoft', externalId: randomUUID(), title: 'Update', severity: 'critical', requiresReboot: false,
  }).returning({ id: patches.id });
  await getTestDb().insert(devicePatches).values({ deviceId: device.id, orgId: env.organization.id, patchId: patch!.id, status: 'pending', lastCheckedAt: new Date() });
  const [ring] = await getTestDb().insert(patchPolicies).values({
    partnerId: env.partner.id, kind: 'ring', name: 'ring', enabled: true, deferralDays: 0,
  }).returning({ id: patchPolicies.id });
  read = async (params = {}) => app.request(
    `/update-rings/${ring!.id}/patches?${new URLSearchParams({ view: 'catalog', ...params })}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
});

const pending = JSON.stringify({ operator: 'AND', conditions: [{ field: 'approvalStatus', operator: 'equals', value: 'pending' }] });

// The approval filter and sort run a whole-ring read inside the view's own.
it.each<[string, Record<string, string>]>([
  ['plain', {}],
  ['approval filter', { filter: pending }],
  ['approval sort', { sortBy: 'approvalStatus' }],
])('reads the page under the whole-ring settings and puts them back: %s', async (_name, params) => {
  const res = await read(params);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(JSON.parse(text).data.map((row: { inferredOs: string }) => row.inferredOs)).toEqual(['off/off']);
  expect(probe.afterView).toEqual([DEFAULTS]);
});

it('leaves no connection with the settings when the page query fails', async () => {
  probe.fail = true;
  expect((await Promise.all(Array.from({ length: 5 }, () => read()))).map((res) => res.status)).toEqual(Array(5).fill(500));
  probe.fail = false;
  expect((await Promise.all(Array.from({ length: 20 }, () => read()))).map((res) => res.status)).toEqual(Array(20).fill(200));
  expect(probe.afterView).toEqual(Array(20).fill(DEFAULTS));
});
