/**
 * `GET /security/password-policy`'s `commonFailures` (#13852): a device with
 * no security report adds nothing to the failures list, against a real
 * database (the report row's absence comes from the left join in
 * `listStatusRows`). The device is still listed and counted in the total, as
 * not reported: never as non-compliant.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import { devices, securityStatus } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { securityRoutes } from '../../routes/security';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('password policy common failures', () => {
  runDb('a device with no security report adds nothing to commonFailures and is not non-compliant', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const suffix = randomUUID().slice(0, 8);
    const device = (label: string) => ({
      orgId: env.organization.id, siteId: env.site.id, agentId: `${label}-${suffix}`, hostname: `${label}-${suffix}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online' as const,
    });
    const [unreported, failing] = await getTestDb().insert(devices).values([device('no-report'), device('failing')])
      .returning({ id: devices.id });
    if (!unreported || !failing) throw new Error('device fixture insert failed');
    await getTestDb().insert(securityStatus).values({
      orgId: env.organization.id, deviceId: failing.id, provider: 'windows_defender',
      passwordPolicySummary: { checks: [{ rule: 'Minimum length', key: 'min_length', pass: false }, { rule: 'Complexity', key: 'complexity', pass: true }] },
    });

    const app = new Hono();
    app.use(authMiddleware);
    app.route('/security', securityRoutes);
    const res = await app.request('/security/password-policy', { headers: { Authorization: `Bearer ${env.token}` } });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<{ deviceId: string; compliant: boolean; checks: unknown[] }>; summary: unknown };

    expect(body.summary).toEqual({
      total: 2, compliant: 0, nonCompliant: 1, unknown: 0, notReported: 1, compliancePercent: 0,
      commonFailures: [{ rule: 'Minimum length', count: 1 }],
    });
    const listed = body.data.find((row) => row.deviceId === unreported.id);
    expect(listed).toMatchObject({ compliant: false, compliance: 'not_reported', reported: false });
    expect(listed!.checks).toHaveLength(5);
  });
});
