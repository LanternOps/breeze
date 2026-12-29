import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { withDbAccessContext } from '../../db';
import { alerts, deviceMetrics, deviceSoftware, devices, softwareInventory } from '../../db/schema';
import {
  generateAlertSummaryReport, generateComplianceReport, generateDeviceInventoryReport,
  generateExecutiveSummaryReport, generatePerformanceReport, generateSoftwareInventoryReport,
} from '../../services/reportGenerationService';
import type { OrgReportExecutionAuthority } from '../../services/siteScope';
import { createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

/**
 * Report builder wave 2, against real Postgres under breeze_app: the state the
 * old custom builder stored beside a report (data source, rules, columns,
 * grouping, `legacyFilters`, …) never decided a row, for any type the builder
 * makes. So a report that keeps it, one that drops it and one that never had it
 * hold the same rows. `filters.severity`, which the Alert Summary template now
 * stores, does limit the rows.
 */
const DAY = 24 * 60 * 60 * 1000;

const OLD_BUILDER_STATE = {
  builderType: 'alerts',
  dataSource: { platform: 'windows', severity: 'critical', status: 'open', timeRange: '24h' },
  columns: ['hostname'],
  filterConditions: [{ id: 'f1', logic: 'and', field: 'severity', operator: 'is', value: 'critical' }],
  groupBy: 'status',
  aggregation: { type: 'count' },
  chartType: 'bar',
  exportFormats: ['csv', 'pdf'],
  saveTemplate: false,
  legacyFilters: { severity: ['critical'], osTypes: ['windows'] },
};

async function fixture() {
  const client = await createIntegrationTestClient(new Hono(), { scope: 'organization' });
  const { organization: org, site, user } = client.env;
  const seed = getTestDb();
  const inserted = await seed.insert(devices).values((['linux', 'windows'] as const).map((osType) => ({
    orgId: org.id, siteId: site.id, agentId: crypto.randomUUID(), hostname: `pc-${osType}`,
    osType, osVersion: '1', architecture: 'amd64', agentVersion: '1', lastSeenAt: new Date(),
  }))).returning();
  for (const device of inserted) {
    const base = { orgId: org.id, deviceId: device.id };
    // Both software tables, so the test does not depend on which one the report reads.
    await seed.insert(deviceSoftware).values({ deviceId: device.id, name: `app-${device.osType}`, version: '1' });
    await seed.insert(softwareInventory).values({ ...base, name: `app-${device.osType}`, version: '1' });
    await seed.insert(deviceMetrics).values({
      ...base, timestamp: new Date(Date.now() - DAY), cpuPercent: 10, ramPercent: 20, ramUsedMb: 100, diskPercent: 30, diskUsedGb: 5,
    });
    await seed.insert(alerts).values([
      { ...base, severity: 'critical', status: 'active', title: `critical ${device.osType}`, triggeredAt: new Date(Date.now() - 2 * DAY) },
      { ...base, severity: 'low', status: 'active', title: `low ${device.osType}`, triggeredAt: new Date(Date.now() - 3 * DAY) },
    ]);
  }
  const authority: OrgReportExecutionAuthority = {
    principalKind: 'user', scope: { version: 1, kind: 'unrestricted', orgId: org.id },
    principalUserId: user.id, capturedAt: new Date(), fingerprint: 'f'.repeat(64),
  };
  const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(
    { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], currentPartnerId: client.env.partner.id }, fn);
  return { org, authority, inOrg };
}

type Generator = (orgId: string, config: Record<string, unknown>, authority: OrgReportExecutionAuthority) => Promise<unknown>;
const TYPES: [string, Generator, number | null][] = [
  ['device_inventory', generateDeviceInventoryReport as Generator, 2],
  ['software_inventory', generateSoftwareInventoryReport as Generator, 2],
  ['alert_summary', generateAlertSummaryReport as Generator, 4],
  ['compliance', generateComplianceReport as Generator, 2],
  ['performance', generatePerformanceReport as Generator, 2],
  ['executive_summary', generateExecutiveSummaryReport as Generator, null],
];

describe('state of the old report builder never decides a row', () => {
  it.each(TYPES)('%s', async (_type, generate, expectedRows) => {
    const f = await fixture();
    const run = (config: Record<string, unknown>) => f.inOrg(() => generate(f.org.id, config, f.authority));
    // Leave out what names the moment of the run itself.
    const stable = (report: unknown) => JSON.parse(JSON.stringify(report, (key, value) => (key === 'generatedAt' ? undefined : value)));

    for (const config of [{ dateRange: { start: '2020-01-01T00:00:00.000Z', end: '2100-01-01T00:00:00.000Z' } }, {}]) {
      const plain = await run(config) as { rows?: unknown[] };
      if (expectedRows !== null) expect(plain.rows).toHaveLength(expectedRows);
      expect(stable(await run({ ...config, ...OLD_BUILDER_STATE }))).toEqual(stable(plain));
    }
  });

  it('the severity that the Alert Summary template stores limits the report', async () => {
    const f = await fixture();
    const report = await f.inOrg(() => generateAlertSummaryReport(
      f.org.id, { ...OLD_BUILDER_STATE, filters: { severity: ['critical', 'high'] } }, f.authority));
    expect((report.rows as { severity: string }[]).map((row) => row.severity)).toEqual(['critical', 'critical']);
  });
});
