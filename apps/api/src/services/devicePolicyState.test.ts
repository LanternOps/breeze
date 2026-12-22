import { describe, expect, it } from 'vitest';
import { derivePolicyStateProbesFromRules } from './policyStateProbes';
import {
  DEVICE_POLICY_STATE_ROW_LIMIT,
  configStateRowsQuery,
  registryStateRowsQuery,
} from './devicePolicyState';

// The real Drizzle builder compiles real SQL here; nothing is mocked.

const DEVICE_IDS = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];

describe('policy state reads for evaluation are bounded per device', () => {
  it.each([
    ['registry', () => registryStateRowsQuery(DEVICE_IDS), 'device_registry_state'],
    ['config', () => configStateRowsQuery(DEVICE_IDS), 'device_config_state'],
  ])('%s rows: newest rows per device, at most the row limit each', (_kind, build, table) => {
    const { sql, params } = build().toSQL();
    const normalized = sql.replace(/"/g, '').replace(/\s+/g, ' ').toLowerCase();

    // The rank is computed per device over that table's rows, newest first,
    // and the outer query keeps the first DEVICE_POLICY_STATE_ROW_LIMIT.
    expect(normalized).toMatch(new RegExp(
      `from \\(select .*row_number\\(\\) over \\(partition by device_id order by updated_at desc\\) as state_rank from ${table} where ${table}\\.device_id in \\(\\$1, \\$2\\)\\) \\w+ where state_rank <= \\$3$`,
    ));
    expect(params[2]).toBe(DEVICE_POLICY_STATE_ROW_LIMIT);
    for (const id of DEVICE_IDS) expect(params).toContain(id);
  });

  it.each([
    ['registry', () => registryStateRowsQuery(DEVICE_IDS)],
    ['config', () => configStateRowsQuery(DEVICE_IDS)],
  ])('%s rows: each row says whether its device holds more rows than were read', (_kind, build) => {
    const { sql } = build().toSQL();
    const normalized = sql.replace(/"/g, '').replace(/\s+/g, ' ').toLowerCase();
    expect(normalized).toContain(
      `count(*) over (partition by device_id) > ${DEVICE_POLICY_STATE_ROW_LIMIT} as state_rows_cut`,
    );
    expect(normalized).toMatch(/^select .*state_rows_cut.* from \(select /);
  });

  it('the row limit leaves room for the per-org probe cap an honest agent collects', () => {
    // MAX_POLICY_STATE_PROBES_PER_ORG is 256 per kind; a partial merge after a
    // probe-list change can at most double what a device holds.
    expect(DEVICE_POLICY_STATE_ROW_LIMIT).toBeGreaterThanOrEqual(2 * 256);
  });
});

describe('probes the server sends stay inside the ingest length limits', () => {
  it('skips a registry probe whose path or value name is over the ingest limit', () => {
    const probes = derivePolicyStateProbesFromRules([
      { type: 'registry_check', registryPath: `HKLM\\${'a'.repeat(1020)}`, registryValueName: 'X' },
      { type: 'registry_check', registryPath: 'HKLM\\SOFTWARE\\X', registryValueName: 'n'.repeat(513) },
      { type: 'registry_check', registryPath: 'HKLM\\SOFTWARE\\Policies\\Ok', registryValueName: 'Enabled' },
    ]);
    expect(probes.registry).toEqual([{ registry_path: 'HKLM\\SOFTWARE\\Policies\\Ok', value_name: 'Enabled' }]);
  });

  it('skips a config probe whose file path is over the ingest limit', () => {
    const probes = derivePolicyStateProbesFromRules([
      { type: 'config_check', configFilePath: `/etc/sysctl.d/${'f'.repeat(4090)}.conf`, configKey: 'net.ipv4.ip_forward' },
      { type: 'config_check', configFilePath: '/etc/sysctl.d/99-ok.conf', configKey: 'net.ipv4.ip_forward' },
    ]);
    expect(probes.config).toEqual([{ file_path: '/etc/sysctl.d/99-ok.conf', config_key: 'net.ipv4.ip_forward' }]);
  });
});
