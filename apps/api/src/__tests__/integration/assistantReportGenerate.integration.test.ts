/**
 * #15334 on real Postgres: the assistant's `generate_report` ends the run that
 * it starts, as Generate now on the Reports page does, and the migration ends
 * the runs that it left behind.
 */
import './setup';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generation = vi.hoisted(() => ({ breakSql: false }));
vi.mock('../../services/reportGenerationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/reportGenerationService')>();
  return {
    ...actual,
    generateReport: vi.fn(async (...args: Parameters<typeof actual.generateReport>) => {
      if (generation.breakSql) {
        const { db } = await import('../../db');
        await db.execute(sql`SELECT * FROM no_such_table`);
      }
      return actual.generateReport(...args);
    }),
  };
});

import { portalBranding, reportRuns, reports } from '../../db/schema';
import { authMiddleware, type AuthContext } from '../../middleware/auth';
import { reportRoutes } from '../../routes/reports';
import type { AiTool } from '../../services/aiTools';
import { registerFleetTools } from '../../services/aiToolsFleet';
import { persistedSiteScopeValues, siteScopeFingerprint, type LiveSiteScopeV1 } from '../../services/siteScope';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const PERMISSIONS = ['read', 'write', 'export'].map((action) => ({ resource: 'reports', action }))
  .concat({ resource: 'devices', action: 'read' });

const tools = new Map<string, AiTool>();
registerFleetTools(tools);
const app = new Hono();
app.route('/reports', reportRoutes);
// The assistant's tool, called with the session that the middleware resolved.
app.post('/assistant', authMiddleware, async (c) => c.text(await tools.get('generate_report')!.handler(
  await c.req.json(), c.get('auth') as AuthContext,
)));

const headers = (env: TestEnvironment) => ({ Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' });
async function assistant(env: TestEnvironment, input: Record<string, unknown>) {
  const res = await app.request('/assistant', { method: 'POST', headers: headers(env), body: JSON.stringify(input) });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as Record<string, unknown>;
}

function scopeColumns(env: TestEnvironment) {
  const scope: LiveSiteScopeV1 = { version: 1, kind: 'unrestricted', orgId: env.organization.id };
  return persistedSiteScopeValues({
    principalKind: 'user', scope, principalUserId: env.user.id, capturedAt: new Date(), fingerprint: siteScopeFingerprint(scope),
  });
}
async function savedReport(env: TestEnvironment, over: Partial<typeof reports.$inferInsert> = {}) {
  const [row] = await getTestDb().insert(reports).values({
    orgId: env.organization.id, name: 'Devices', type: 'device_inventory', createdBy: env.user.id, ...scopeColumns(env), ...over,
  }).returning();
  return row!;
}
const runsOf = (reportId: string) => getTestDb().select().from(reportRuns).where(eq(reportRuns.reportId, reportId));
const lastGenerated = async (reportId: string) =>
  (await getTestDb().select().from(reports).where(eq(reports.id, reportId)))[0]!.lastGeneratedAt;

let env: TestEnvironment;
beforeEach(async () => {
  generation.breakSql = false;
  env = await setupTestEnvironment({ scope: 'organization', rolePermissions: PERMISSIONS, sessionWithSecondFactor: true });
  await createDevice({ orgId: env.organization.id, siteId: env.site.id });
});

describe('#15334: the assistant generates a saved report', () => {
  it('stores the same finished run as Generate now, and its answer leads to the download', async () => {
    const report = await savedReport(env);
    const page = await app.request(`/reports/${report.id}/generate`, { method: 'POST', headers: headers(env) });
    expect(page.status, await page.clone().text()).toBe(200);

    const answer = await assistant(env, { action: 'generate', reportId: report.id });
    expect(answer).toMatchObject({ success: true, status: 'completed', rowCount: 1, reportType: 'device_inventory' });

    const runs = await runsOf(report.id);
    expect(runs).toHaveLength(2);
    const [byTool] = runs.filter((run) => run.id === answer.runId);
    const [byPage] = runs.filter((run) => run.id !== answer.runId);
    expect(byTool).toMatchObject({ status: 'completed', rowCount: 1, errorMessage: null, requestedByUserId: env.user.id });
    expect(byTool!.startedAt).not.toBeNull();
    expect((byTool!.result as { rows: unknown[] }).rows).toEqual((byPage!.result as { rows: unknown[] }).rows);
    expect(await lastGenerated(report.id)).toEqual(byTool!.completedAt);

    const download = await assistant(env, { action: 'download', reportRunId: answer.runId });
    expect(download.error).toBeUndefined();
  });

  it('a failure in the report SQL is stored and told, and does not move "last generated"', async () => {
    const report = await savedReport(env);
    generation.breakSql = true;
    const answer = await assistant(env, { action: 'generate', reportId: report.id });
    expect(answer).toMatchObject({ status: 'failed', error: expect.stringContaining('Report generation failed') });
    expect(answer.success).toBeUndefined();
    expect(JSON.stringify(answer)).not.toContain('no_such_table');
    expect(await runsOf(report.id)).toEqual([expect.objectContaining({ id: answer.runId, status: 'failed', errorMessage: expect.any(String) })]);
    expect(await lastGenerated(report.id)).toBeNull();
  });

  it('without a saved report it says that nothing was started', async () => {
    const answer = await assistant(env, { action: 'generate', reportType: 'device_inventory' });
    expect(answer).toEqual({ error: expect.stringContaining('Nothing was started') });
  });

  it('refuses the report that the customer generates in the portal, as the page does', async () => {
    const report = await savedReport(env, { portalSelfService: true });
    await getTestDb().insert(portalBranding).values({ orgId: env.organization.id, enableReports: true });
    const page = await app.request(`/reports/${report.id}/generate`, { method: 'POST', headers: headers(env) });
    expect(page.status).toBe(409);
    const answer = await assistant(env, { action: 'generate', reportId: report.id });
    expect(answer.error).toContain('portal');
    expect(await runsOf(report.id)).toHaveLength(0);
  });
});

it('the migration fails only the runs that never started, and running it again changes nothing', async () => {
  const report = await savedReport(env);
  const old = new Date(Date.now() - 2 * 3_600_000);
  const base = {
    reportId: report.id, orgId: env.organization.id, status: 'pending' as const, requestedByKind: 'user' as const,
    requestedByUserId: env.user.id, ...scopeColumns(env), executionScopeCapturedAt: old,
  };
  const [stuck, started, fresh] = await getTestDb().insert(reportRuns).values([
    base,
    { ...base, startedAt: old },
    { ...base, executionScopeCapturedAt: new Date() },
  ]).returning();
  const migration = readFileSync(join(__dirname, '../../../migrations/2027-03-02-142000-fail-report-runs-never-started.sql'), 'utf8');
  await getTestDb().execute(sql.raw(migration));
  const first = new Map((await runsOf(report.id)).map((run) => [run.id, run]));
  expect(first.get(stuck!.id)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('never generated') });
  expect(Math.abs(first.get(stuck!.id)!.completedAt!.getTime() - Date.now())).toBeLessThan(60_000);
  expect(first.get(started!.id)!.status).toBe('pending');
  expect(first.get(fresh!.id)!.status).toBe('pending');
  await getTestDb().execute(sql.raw(migration));
  expect(new Map((await runsOf(report.id)).map((run) => [run.id, run]))).toEqual(first);
});
