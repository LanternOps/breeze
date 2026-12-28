import { describe, expect, it } from 'vitest';

import { CORE_RESERVED_TABLE_NAMES, coreTableNames } from './tenancyTripwire';

/**
 * #14216 W01 (plan P4): the boot sweep refuses to start beside a `public` table
 * it does not know. A release that creates these tables can be rolled back only
 * to a release that already knows their names, so the names ship one release
 * before the tables. Spelled out here, not read from the source list: dropping
 * or renaming one must be a visible edit to this file.
 */
const PLANNED = [
  'device_rollups_5m',
  'device_rollups_1h',
  'device_rollups_1d',
  'process_rollups_5m',
  'device_metrics_v2',
  'device_process_samples_v2',
  'metric_rollup_wide_coverage',
  'metric_storage_state',
];

describe('CORE_RESERVED_TABLE_NAMES (#14216 W01)', () => {
  it('reserves exactly the planned metric storage tables', () => {
    expect([...CORE_RESERVED_TABLE_NAMES].sort()).toEqual([...PLANNED].sort());
  });

  it.each(PLANNED)('the boot sweep knows %s before the table exists', (name) => {
    expect(coreTableNames().has(name)).toBe(true);
  });

  it('still does not know an arbitrary table, so the sweep still trips on one', () => {
    expect(coreTableNames().has('device_rollups_5m_copy')).toBe(false);
    expect(coreTableNames().has('some_unreviewed_table')).toBe(false);
  });
});
