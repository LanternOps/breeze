import { describe, expect, it } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { deviceVolumes } from '../db/schema';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

/**
 * Disk space over time W03a (#13090, C4): the stored-forecast columns on
 * `device_volumes`. It is an org-cascade table, so every new column needs an
 * export classification. The live-DB suite (`tenant-export-policy.integration.test.ts`)
 * only runs under Integration Tests; asserting here moves the failure into Test API.
 *
 * Every column is a plain scalar (a closed state token, a number, a day, a
 * boolean), so all nine are `included`.
 */
const FORECAST_COLUMNS = {
  forecastState: 'forecast_state',
  paceBytesPerDay: 'pace_bytes_per_day',
  projectedFullOn: 'projected_full_on',
  earliestFullOn: 'earliest_full_on',
  forecastBasisDays: 'forecast_basis_days',
  forecastUsesEstimated: 'forecast_uses_estimated',
  forecastComputedFor: 'forecast_computed_for',
  forecastTotalBytes: 'forecast_total_bytes',
  forecastFreeBytes: 'forecast_free_bytes',
} as const;

describe('device_volumes forecast columns', () => {
  const columns = getTableColumns(deviceVolumes) as Record<string, { name: string; notNull: boolean }>;
  const policy = () => getTenantExportPolicyRegistry()['device_volumes']?.columns;

  it.each(Object.entries(FORECAST_COLUMNS))('%s maps to %s, is nullable and is included', (prop, column) => {
    expect(columns[prop]?.name).toBe(column);
    expect(columns[prop]?.notNull).toBe(false);
    expect(policy()?.[column]?.decision).toBe('include');
  });
});
