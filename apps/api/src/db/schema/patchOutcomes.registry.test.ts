// Third-party patch outcomes (#14129 W2a) — mechanical contract for patch_install_outcomes and
// device_broken_installs. The org cascade and export-policy suites only fail under Integration
// Tests, so the unit job pins the vocabulary and the registrations here as well.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  BROKEN_INSTALL_RESTORE_RESULTS,
  BROKEN_INSTALL_STATUSES,
  OUTCOME_FAILURE_CLASSES,
  PATCH_OUTCOME_KINDS,
  PATCH_OUTCOMES,
  PATCH_PROVIDERS,
  PROVIDER_PACKAGE_ID_PATTERN,
  PROVIDER_VERSION_PATTERN,
} from '@breeze/shared';
import { deviceBrokenInstalls, patchInstallOutcomes } from './patchOutcomes';
import { getOrgCascadeDeleteOrder } from '../../services/tenantCascade';
import { CORE_TENANT_EXPORT_POLICY } from '../../services/tenantExportPolicyRegistry';
import { __testOnly as orgMergeRegistryTestOnly, getOrgMergePolicies } from '../../services/orgMergeRegistry';
import { CUSTOM_EXECUTORS } from '../../services/orgMergeCustomExecutors';
import { getDeviceCascadeDeleteTables } from '../../services/deviceCascadeTables';
import { CORE_DEVICE_ORG_MOVE_DELETE_TABLES } from '../../routes/devices/core';

const MIGRATION_SQL = readFileSync(
  new URL('../../../migrations/2027-02-22-100300-patch-install-outcomes.sql', import.meta.url),
  'utf8',
);

/** Single-quoted members of the first `IN (...)` list in the named constraint. */
function inListOf(name: string): string[] {
  const start = MIGRATION_SQL.indexOf(`CONSTRAINT ${name}`);
  expect(start, `${name} not found`).toBeGreaterThanOrEqual(0);
  const m = /\bIN\s*\(([^)]*)\)/i.exec(MIGRATION_SQL.slice(start));
  expect(m, `${name}: IN (...) list not found`).not.toBeNull();
  return [...m![1]!.matchAll(/'([^']*)'/g)].map((r) => r[1]!);
}

/** Every distinct regex literal used with `~` in the named constraint. */
function patternsOf(name: string): string[] {
  const start = MIGRATION_SQL.indexOf(`CONSTRAINT ${name}`);
  expect(start, `${name} not found`).toBeGreaterThanOrEqual(0);
  const rest = MIGRATION_SQL.slice(start + name.length);
  const body = rest.slice(0, rest.search(/\n\s*CONSTRAINT|\n\);/));
  return [...new Set([...body.matchAll(/~\s*'([^']*)'/g)].map((r) => r[1]!))];
}

const columnsOf = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).columns.map((c) => c.name).sort();

describe('patch outcome tables: vocabulary agrees with @breeze/shared', () => {
  it.each([
    ['patch_install_outcomes_kind_chk', PATCH_OUTCOME_KINDS],
    ['patch_install_outcomes_outcome_chk', PATCH_OUTCOMES],
    ['patch_install_outcomes_source_chk', PATCH_PROVIDERS],
    ['patch_install_outcomes_failure_class_chk', OUTCOME_FAILURE_CLASSES],
    ['device_broken_installs_status_chk', BROKEN_INSTALL_STATUSES],
    ['device_broken_installs_restore_result_chk', BROKEN_INSTALL_RESTORE_RESULTS],
    ['device_broken_installs_source_chk', PATCH_PROVIDERS],
  ] as const)('%s', (name, values) => {
    expect(inListOf(name).sort()).toEqual([...values].sort());
  });

  it('the package id and version patterns are the validators\' patterns', () => {
    for (const name of ['patch_install_outcomes_package_id_chk', 'device_broken_installs_package_id_chk']) {
      expect(patternsOf(name), name).toEqual([PROVIDER_PACKAGE_ID_PATTERN.source]);
    }
    for (const name of ['patch_install_outcomes_versions_chk', 'device_broken_installs_versions_chk']) {
      expect(patternsOf(name), name).toEqual([PROVIDER_VERSION_PATTERN.source]);
    }
  });
});

describe('patch outcome tables: registrations', () => {
  it('both tables are in the org cascade order, the record before its outcome', () => {
    const order = getOrgCascadeDeleteOrder();
    expect(order).toContain('device_broken_installs');
    expect(order).toContain('patch_install_outcomes');
    expect(order.indexOf('device_broken_installs')).toBeLessThan(order.indexOf('patch_install_outcomes'));
  });

  it('both tables are repointed by an org merge', () => {
    expect(orgMergeRegistryTestOnly.REPOINT_TABLES).toContain('device_broken_installs');
    // Repointed by its own executor, which moves the version holds it evidenced too.
    expect(getOrgMergePolicies().get('patch_install_outcomes')?.kind).toBe('custom');
    expect(CUSTOM_EXECUTORS).toHaveProperty('patch_install_outcomes');
  });

  it('every column is classified `included` for tenant export (no jsonb, no free text)', () => {
    for (const [name, table] of [
      ['patch_install_outcomes', patchInstallOutcomes],
      ['device_broken_installs', deviceBrokenInstalls],
    ] as const) {
      const policy = CORE_TENANT_EXPORT_POLICY[name];
      expect(policy, name).toBeDefined();
      const included = Object.entries(policy!.columns)
        .filter(([, v]) => v.decision === 'include')
        .map(([k]) => k)
        .sort();
      expect(included, name).toEqual(columnsOf(table));
      expect(Object.keys(policy!.columns).sort(), name).toEqual(columnsOf(table));
    }
  });

  it('device delete reclaims the record before its outcome; a device move deletes only the record', () => {
    const cascade = getDeviceCascadeDeleteTables();
    expect(cascade.indexOf('device_broken_installs')).toBeGreaterThanOrEqual(0);
    expect(cascade.indexOf('device_broken_installs')).toBeLessThan(cascade.indexOf('patch_install_outcomes'));
    expect(CORE_DEVICE_ORG_MOVE_DELETE_TABLES).toContain('device_broken_installs');
    expect(CORE_DEVICE_ORG_MOVE_DELETE_TABLES).not.toContain('patch_install_outcomes');
  });

  it('the migration keeps outcome history out of the device restamp loop', () => {
    expect(MIGRATION_SQL).toMatch(/breeze_device_child_orgid_tables[\s\S]*NOT IN\s*\([\s\S]*?'fix_outcomes'[\s\S]*?'patch_install_outcomes'[\s\S]*?\)/);
  });
});
