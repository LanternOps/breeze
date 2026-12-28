import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * #5776 — `generateDeviceInventoryReport` gets a real `filters.deviceIds`
 * branch (matching `generateSoftwareInventoryReport`) and a `deviceId`
 * column, so the `export_dataset` device_inventory adapter can restrict a
 * run's frozen target set by device id instead of by hostname. Hostnames are
 * not unique within an org, so a hostname-based restriction can admit a
 * device outside the run's target set whenever two devices share a hostname.
 */
vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
  },
}));

// #13138: the dispatcher checks the named groups before any generator runs.
vi.mock('./reportDeviceGroups', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reportDeviceGroups')>();
  return { ...actual, resolveReportDeviceGroups: vi.fn() };
});

import { db } from '../db';
import type { OrgReportExecutionAuthority } from './siteScope';
import {
  generateComplianceReport,
  generateDeviceInventoryReport,
  generateReport,
  generateSoftwareInventoryReport,
  UnexecutableReportScopeError,
} from './reportGenerationService';
import { resolveReportDeviceGroups, type ReportDeviceGroupRef } from './reportDeviceGroups';
import { ReportDeviceGroupUnavailableError } from './reportErrors';
import { organizationScope } from './reportScope';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const DEVICE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** where() conditions captured per db.select() call, in call order. */
const capturedWhere: SQL[][] = [];

function queueSelects(...resultSets: unknown[][]) {
  const queue = [...resultSets];
  vi.mocked(db.select).mockImplementation((() => {
    const mine: SQL[] = [];
    capturedWhere.push(mine);
    const rows = queue.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'limit', 'as']) {
      chain[method] = () => chain;
    }
    chain.where = (condition: SQL) => {
      mine.push(condition);
      return chain;
    };
    (chain as { then?: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve);
    return chain;
  }) as never);
}

function paramsOf(conditions: SQL[]): unknown[] {
  const dialect = new PgDialect();
  return conditions.flatMap((c) => dialect.sqlToQuery(c).params);
}

function authority(): OrgReportExecutionAuthority {
  return {
    principalKind: 'user',
    scope: { version: 1, kind: 'unrestricted', orgId: ORG_ID },
    principalUserId: USER_ID,
    capturedAt: new Date('2026-09-15T12:00:00.000Z'),
    fingerprint: 'f'.repeat(64),
  };
}

function deviceRow(deviceId: string, hostname: string) {
  return {
    deviceId,
    hostname,
    displayName: hostname,
    osType: 'windows',
    osVersion: '11',
    agentVersion: '0.113.0',
    status: 'online',
    lastSeenAt: new Date('2026-09-15T00:00:00.000Z'),
    enrolledAt: new Date('2026-01-01T00:00:00.000Z'),
    cpuModel: 'i7',
    ramTotalMb: 16384,
    diskTotalGb: 512,
    serialNumber: `SN-${deviceId}`,
  };
}

describe('device_inventory filters.deviceIds (#5776)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedWhere.length = 0;
  });

  it('restricts by device id, not hostname, when two devices share a hostname', async () => {
    // DEVICE_A and DEVICE_B share the SAME hostname ('shared-host') — a
    // re-imaged machine or manual duplicate. Only DEVICE_A is admitted via
    // filters.deviceIds. The queued result is what the real
    // `inArray(devices.id, [DEVICE_A])` predicate would return (the DB does
    // the filtering); this test proves that predicate's params name DEVICE_A
    // and not DEVICE_B, i.e. the restriction is keyed on device id, so a
    // hostname collision cannot let DEVICE_B ride along.
    queueSelects([deviceRow(DEVICE_A, 'shared-host')]);

    const report = await generateDeviceInventoryReport(
      ORG_ID,
      { filters: { deviceIds: [DEVICE_A] } },
      authority(),
    );

    // The manual-asset branch must not run at all once deviceIds narrows the
    // report — manual assets have no device id to match against.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(capturedWhere).toHaveLength(1);
    expect(paramsOf(capturedWhere[0]!)).toContain(DEVICE_A);
    expect(paramsOf(capturedWhere[0]!)).not.toContain(DEVICE_B);

    expect(report.rowCount).toBe(1);
    expect(report.rows[0]).toMatchObject({ deviceId: DEVICE_A, hostname: 'shared-host' });
  });

  it('an empty deviceIds array is treated as no filter (falls through to unrestricted)', async () => {
    queueSelects([deviceRow(DEVICE_A, 'host-a')], []);

    await generateDeviceInventoryReport(ORG_ID, { filters: { deviceIds: [] } }, authority());

    // Falls back to the normal two-branch (agent + manual) query, same as no
    // filter at all — an empty array is not a real restriction.
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('projects deviceId: null on manual-asset rows when no deviceIds filter is applied', async () => {
    queueSelects(
      [deviceRow(DEVICE_A, 'host-a')],
      [{ name: 'Spare Laptop', serialNumber: 'MANUAL-SN', createdAt: new Date('2026-05-01T00:00:00.000Z') }],
    );

    const report = await generateDeviceInventoryReport(ORG_ID, {}, authority());

    const manual = report.rows.find((r) => r.serialNumber === 'MANUAL-SN');
    expect(manual?.deviceId).toBeNull();
  });

  it('selects productSku for agent rows and projects null for manual assets (#9593)', async () => {
    queueSelects(
      [{ ...deviceRow(DEVICE_A, 'host-a'), productSku: '5S3F8EA#ABB' }],
      [{ name: 'Spare Laptop', serialNumber: 'MANUAL-SN', createdAt: new Date('2026-05-01T00:00:00.000Z') }],
    );

    const report = await generateDeviceInventoryReport(ORG_ID, {}, authority());

    expect(Object.keys(vi.mocked(db.select).mock.calls[0]?.[0] ?? {})).toContain('productSku');
    expect(report.rows.find((r) => r.deviceId === DEVICE_A)?.productSku).toBe('5S3F8EA#ABB');
    expect(report.rows.find((r) => r.serialNumber === 'MANUAL-SN')?.productSku).toBeNull();
  });
});

describe('filters.groupIds (#13138)', () => {
  const GROUP_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const GROUP_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const SITE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const dialect = new PgDialect();
  const sqlOf = (conditions: SQL[]) => conditions.map((c) => dialect.sqlToQuery(c).sql).join(' ');
  const refs: ReportDeviceGroupRef[] = [
    { id: GROUP_A, name: 'Kiosks', owner: 'organization', evaluationState: 'current', evaluatedAt: '2026-12-19T10:04:00.000Z', static: false },
    { id: GROUP_B, name: 'All laptops', owner: 'partner', evaluationState: 'pending', evaluatedAt: null, static: false },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    capturedWhere.length = 0;
    vi.mocked(resolveReportDeviceGroups).mockResolvedValue(refs);
  });

  it('groupIds adds groupScopeCondition for device_inventory, software_inventory, compliance', async () => {
    const config = { filters: { groupIds: [GROUP_A, GROUP_B] } };
    for (const generate of [generateDeviceInventoryReport, generateSoftwareInventoryReport, generateComplianceReport]) {
      capturedWhere.length = 0;
      queueSelects([]);
      await generate(ORG_ID, config, authority());
      const where = capturedWhere[0]!;
      expect(sqlOf(where)).toContain('"device_group_memberships"');
      expect(paramsOf(where)).toEqual(expect.arrayContaining([GROUP_A, GROUP_B, ORG_ID]));
    }
  });

  it('groupIds with siteIds ANDs both', async () => {
    queueSelects([]);
    await generateDeviceInventoryReport(ORG_ID, { filters: { groupIds: [GROUP_A], siteIds: [SITE] } }, authority());
    // One statement whose WHERE is the conjunction: the group EXISTS and the
    // site predicate sit side by side in the same and(...).
    const text = sqlOf(capturedWhere[0]!);
    expect(text).toContain('"device_group_memberships"');
    expect(text).toMatch(/"site_id" in \(\$\d+\)/);
    expect(text).not.toMatch(/\) or /);
    expect(paramsOf(capturedWhere[0]!)).toEqual(expect.arrayContaining([GROUP_A, SITE]));

    capturedWhere.length = 0;
    queueSelects([]);
    await generateComplianceReport(ORG_ID, { filters: { groupIds: [GROUP_A], siteIds: [SITE] } }, authority());
    expect(paramsOf(capturedWhere[0]!)).toEqual(expect.arrayContaining([GROUP_A, SITE]));

    // The software report counts and then reads, under the same conditions (#14914).
    capturedWhere.length = 0;
    queueSelects([]);
    await generateSoftwareInventoryReport(ORG_ID, { filters: { groupIds: [GROUP_A], siteIds: [SITE] } }, authority());
    const [counted, read] = [capturedWhere[0], capturedWhere.at(-1)];
    expect(paramsOf(read!)).toEqual(expect.arrayContaining([GROUP_A, SITE]));
    expect([sqlOf(counted!), paramsOf(counted!)]).toEqual([sqlOf(read!), paramsOf(read!)]);
  });

  it('groupIds drops the manual-asset branch', async () => {
    queueSelects([deviceRow(DEVICE_A, 'host-a')], [{ name: 'Spare Laptop', serialNumber: 'M', createdAt: new Date() }]);
    const report = await generateDeviceInventoryReport(ORG_ID, { filters: { groupIds: [GROUP_A] } }, authority());
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(report.rows.every((r) => r.deviceId !== null)).toBe(true);
  });

  it('result.deviceGroups lists each group', async () => {
    queueSelects([deviceRow(DEVICE_A, 'host-a')]);
    const auth = authority();
    const result = await generateReport('device_inventory', organizationScope(ORG_ID), { filters: { groupIds: [GROUP_A, GROUP_B.toUpperCase()] } }, auth);
    expect(resolveReportDeviceGroups).toHaveBeenCalledWith(ORG_ID, [GROUP_A, GROUP_B], auth.scope);
    expect(result.deviceGroups).toEqual(refs);
    expect(result.rowCount).toBe(1);
  });

  it('a report with no groups reads no groups and carries no deviceGroups', async () => {
    queueSelects([deviceRow(DEVICE_A, 'host-a')], []);
    const result = await generateReport('device_inventory', organizationScope(ORG_ID), {}, authority());
    expect(resolveReportDeviceGroups).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('deviceGroups');
  });

  it('an unavailable group stops generation before any device is read', async () => {
    vi.mocked(resolveReportDeviceGroups).mockRejectedValue(new ReportDeviceGroupUnavailableError());
    queueSelects([deviceRow(DEVICE_A, 'host-a')]);
    await expect(generateReport('software_inventory', organizationScope(ORG_ID), { filters: { groupIds: [GROUP_A] } }, authority()))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a malformed stored groupIds is refused before any device is read, never read as no groups', async () => {
    queueSelects([deviceRow(DEVICE_A, 'host-a')], []);
    await expect(generateReport('device_inventory', organizationScope(ORG_ID), { filters: { groupIds: GROUP_A } }, authority()))
      .rejects.toBeInstanceOf(UnexecutableReportScopeError);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a type without device group scope refuses a stored non-empty groupIds rather than ignore it', async () => {
    queueSelects([]);
    await expect(generateReport('alert_summary', organizationScope(ORG_ID), { filters: { groupIds: [GROUP_A] } }, authority()))
      .rejects.toBeInstanceOf(UnexecutableReportScopeError);
    expect(resolveReportDeviceGroups).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });
});
