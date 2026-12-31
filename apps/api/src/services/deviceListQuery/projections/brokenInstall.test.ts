import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { compileDeviceListProjections } from './compile';
import { DEVICE_LIST_PROJECTIONS } from './index';
import { BROKEN_INSTALL_PROJECTION_ALIAS, brokenInstallProjection } from './brokenInstall';

const dialect = new PgDialect();
const render = (query: SQL) => dialect.sqlToQuery(query);

describe('brokenInstall projection (#14618)', () => {
  it('is registered under its name', () => {
    expect(DEVICE_LIST_PROJECTIONS.brokenInstall).toBe(brokenInstallProjection);
    expect(brokenInstallProjection.name).toBe('brokenInstall');
  });

  it('reads only the open records of the listed device, pinned to its organization', () => {
    const { sql, params } = render(brokenInstallProjection.lateral({}));
    expect(sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(sql).toMatch(new RegExp(`\\) ${BROKEN_INSTALL_PROJECTION_ALIAS} ON true$`));
    expect(sql).toContain('FROM "device_broken_installs" bi');
    // Correlated to the device the list already chose, and to that device's own organization.
    expect(sql).toContain('bi.device_id = "devices"."id"');
    expect(sql).toContain('bi.org_id = "devices"."org_id"');
    expect(sql).toContain(`bi.status = 'open'`);
    // One aggregate with no GROUP BY: exactly one row per device, also for a device with no record.
    expect(sql).not.toMatch(/GROUP BY/i);
    expect(params).toEqual([]);
  });

  it('takes the shown package and versions from the newest open record', () => {
    const { sql } = render(brokenInstallProjection.lateral({}));
    for (const column of ['package_id', 'from_version', 'failed_version']) {
      expect(sql).toContain(`(array_agg(bi.${column} ORDER BY bi.opened_at DESC, bi.id DESC))[1]`);
    }
    expect(sql).toContain(`string_agg(bi.package_id, ', ' ORDER BY lower(bi.package_id))`);
    expect(sql).toContain('count(*)::int');
  });

  it('selects the count, every package, and the newest record; its empty value has none', () => {
    expect(Object.keys(brokenInstallProjection.select).sort()).toEqual(
      ['count', 'failedVersion', 'fromVersion', 'packageId', 'packages'],
    );
    expect(brokenInstallProjection.empty).toEqual({
      count: 0, packages: null, packageId: null, fromVersion: null, failedVersion: null,
    });
    expect(render(brokenInstallProjection.select.count!).sql).toBe(`${BROKEN_INSTALL_PROJECTION_ALIAS}.open_count`);
  });

  it('takes no args, and adds no sort keys, filter fields or read check', () => {
    for (const args of [undefined, {}]) {
      expect(brokenInstallProjection.argsSchema.safeParse(args).success).toBe(true);
    }
    expect(brokenInstallProjection.argsSchema.safeParse({ any: 1 }).success).toBe(false);
    // The catalog's `hasBrokenInstall` field already filters on an open record.
    expect(brokenInstallProjection.filterFields).toBeUndefined();
    expect(brokenInstallProjection.sortKeys).toBeUndefined();
    expect(brokenInstallProjection.verifyArgs).toBeUndefined();
    expect(DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('brokenInstall.'))).toEqual([]);
  });

  it('compiles into one join and one column, and an unknown arg is a 400 at its path', () => {
    const compiled = compileDeviceListProjections([{ name: 'brokenInstall' }]);
    expect(compiled.names).toEqual(['brokenInstall']);
    expect(compiled.joins).toHaveLength(1);
    expect(render(compiled.columns[0]!).sql).toMatch(/^jsonb_build_object\('count', .*\) AS "proj_brokenInstall"$/);
    expect(() => compileDeviceListProjections([{ name: 'brokenInstall', args: { packageId: 'x' } }])).toThrow(
      expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } }),
    );
  });
});
