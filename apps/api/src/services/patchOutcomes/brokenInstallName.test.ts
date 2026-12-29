import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../db', () => ({ db: {} }));

import { brokenInstallDisplayNameSql } from './brokenInstallName';

const dialect = new PgDialect();
const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PATCH = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const render = (patchId: string | null = PATCH) =>
  dialect.sqlToQuery(brokenInstallDisplayNameSql({ orgId: ORG, deviceId: DEVICE, patchId, packageId: 'Zoom.Zoom' }));

describe('brokenInstallDisplayNameSql (#14618 item 3)', () => {
  it('tries the curated catalog first, then the device\'s own reported title, in that order', () => {
    const { sql } = render();
    expect(sql).toMatch(/^COALESCE\(/);
    const viaPatchCatalog = sql.indexOf('tpc.id = p.curated_catalog_id');
    const byPackageCatalog = sql.indexOf(`tpc.source = 'third_party'`);
    const ownByPatch = sql.indexOf('dp.patch_id = ');
    const ownByPackage = sql.indexOf('lower(dp.reported_package_id) IN (lower(');
    for (const at of [viaPatchCatalog, byPackageCatalog, ownByPatch, ownByPackage]) expect(at).toBeGreaterThan(-1);
    expect(viaPatchCatalog).toBeLessThan(byPackageCatalog);
    expect(byPackageCatalog).toBeLessThan(ownByPatch);
    expect(ownByPatch).toBeLessThan(ownByPackage);
  });

  it('matches the catalog by package id case-insensitively, as the open-record key does', () => {
    expect(render().sql).toContain('lower(tpc.package_id) = lower(');
  });

  it('matches the device\'s reported package id with or without the agent\'s provider prefix', () => {
    // The agent reports `winget:Zoom.Zoom` (agent/internal/patching/manager.go, formatPatchID) and
    // the API stores it as reported; the record holds the bare `Zoom.Zoom`.
    const { sql } = render();
    expect(sql).toMatch(/lower\(dp\.reported_package_id\) IN \(lower\(\$\d+\), 'winget:' \|\| lower\(\$\d+\)\)/);
  });

  it('reads only this device\'s patch rows, pinned to its organization', () => {
    const { sql, params } = render();
    // Both device_patches reads carry the device and the organization.
    expect(sql.match(/dp\.device_id = \$\d+/g)).toHaveLength(2);
    expect(sql.match(/dp\.org_id = \$\d+/g)).toHaveLength(2);
    expect(params).toContain(DEVICE);
    expect(params).toContain(ORG);
  });

  it('never reads the shared patch title, which may be another tenant\'s report', () => {
    const { sql } = render();
    expect(sql).not.toMatch(/\bp\.title\b/);
    expect(sql).not.toMatch(/"patches"\."title"/);
  });

  it('skips blank titles and names, so an empty report does not hide a later source', () => {
    const { sql } = render();
    expect(sql.match(/NULLIF\(btrim\(/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it('still compiles when the outcome names no patch', () => {
    const { params } = render(null);
    expect(params).toContain(null);
  });
});
