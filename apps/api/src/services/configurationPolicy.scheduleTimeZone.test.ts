import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The time zone in a policy's inline schedule (backup, sensitive data) is
 * checked when the link is written. The assistant's `manage_policy_feature_link`
 * reaches the service with settings no schema has seen, so the check is here.
 */
vi.mock('./monitors/builtInBackupMonitorAttach', () => ({
  attachBuiltInBackupMonitorsToPolicy: vi.fn(async () => []),
}));
vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { db } from '../db';
import { configPolicyBackupSettings, configPolicySensitiveDataSettings, configurationPolicies } from '../db/schema';
import { addFeatureLink, featureLinkSettingsWritable, updateFeatureLink } from './configurationPolicy';

type Row = Record<string, unknown>;
const UNKNOWN_ZONE = 'Not/A_Zone';

/** `stored`: the link's own settings row, as the update reads it. */
function mockTx(featureType: 'backup' | 'sensitive_data', stored?: Row) {
  const written: Row[] = [];
  const link = { id: 'link-1', configPolicyId: 'policy-1', featureType, featurePolicyId: null, inlineSettings: {} };
  const tx = {
    select: vi.fn(() => {
      let rows: Row[] = [link];
      const chain: any = {
        from: (table: unknown) => {
          if (table === configPolicyBackupSettings || table === configPolicySensitiveDataSettings) rows = stored ? [stored] : [];
          if (table === configurationPolicies) rows = [{ orgId: 'org-1', partnerId: null }];
          return chain;
        },
        innerJoin: () => { rows = [{ orgId: 'org-1', partnerId: null, featurePolicyId: null }]; return chain; },
        where: () => chain,
        limit: () => Object.assign(Promise.resolve(rows), { for: () => Promise.resolve(rows) }),
      };
      return chain;
    }),
    delete: vi.fn(() => ({ where: vi.fn(async () => []) })),
    update: vi.fn(() => ({ set: () => ({ where: () => ({ returning: async () => [link] }) }) })),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((value: Row) => {
        if (table === configPolicyBackupSettings || table === configPolicySensitiveDataSettings) {
          written.push(value);
          return Promise.resolve([]);
        }
        return { onConflictDoNothing: () => ({ returning: async () => [link] }) };
      }),
    })),
  };
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
  return written;
}

const cases = [
  {
    featureType: 'backup' as const,
    path: 'schedule.timezone',
    settings: (over: Row = {}) => ({ backupMode: 'file', targets: { paths: ['/srv'] }, schedule: { frequency: 'daily', time: '02:00', ...over } }),
    stored: (over: Row = {}) => ({ schedule: { frequency: 'daily', time: '02:00', ...over }, retention: {}, paths: [], backupMode: 'file', targets: {} }),
    change: { time: '03:00' },
  },
  {
    featureType: 'sensitive_data' as const,
    path: 'timezone',
    settings: (over: Row = {}) => ({ scheduleType: 'cron', cron: '0 2 * * *', ...over }),
    stored: (over: Row = {}) => ({ scheduleType: 'cron', cron: '0 2 * * *', intervalMinutes: null, workers: 4, ...over }),
    change: { cron: '0 3 * * *' },
  },
];

describe.each(cases)('the time zone of a $featureType policy schedule', ({ featureType, path, settings, stored, change }) => {
  beforeEach(() => { vi.clearAllMocks(); });

  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null, (err: unknown) => err as Error);
    expect(error?.message).toBe(`${path}: Invalid IANA timezone`);
    expect(error?.message).not.toContain(UNKNOWN_ZONE);
  };

  it('is refused on a new link when it is unknown', async () => {
    const written = mockTx(featureType);
    await refusal(addFeatureLink('policy-1', featureType, null, settings({ timezone: UNKNOWN_ZONE })));
    expect(written).toEqual([]);
    expect(featureLinkSettingsWritable(featureType, settings({ timezone: UNKNOWN_ZONE }))).toBe(false);
    expect(featureLinkSettingsWritable(featureType, settings({ timezone: 'US/Mountain' }))).toBe(true);
  });

  it.each(['US/Mountain', '', undefined])('is saved on a new link as %j', async (timezone) => {
    const written = mockTx(featureType);
    await addFeatureLink('policy-1', featureType, null, settings({ timezone }));
    expect(written).toHaveLength(1);
  });

  it('is trimmed before the check and the save, on a new link and on an update', async () => {
    const zones = (rows: Row[]) => rows.map((row) => (row.schedule as Row | undefined)?.timezone ?? row.timezone);
    const added = mockTx(featureType);
    await addFeatureLink('policy-1', featureType, null, settings({ timezone: ' Europe/Paris ' }));
    expect(zones(added)).toEqual(['Europe/Paris']);
    expect(featureLinkSettingsWritable(featureType, settings({ timezone: ' Europe/Paris ' }))).toBe(true);
    await refusal(addFeatureLink('policy-1', featureType, null, settings({ timezone: ` ${UNKNOWN_ZONE} ` })));

    const updated = mockTx(featureType, stored());
    await updateFeatureLink('link-1', { inlineSettings: settings({ timezone: 'Europe/Paris  ' }) });
    expect(zones(updated)).toEqual(['Europe/Paris']);
  });

  it('may be sent back unchanged with the stored schedule, and is checked when the schedule changes', async () => {
    const saved = mockTx(featureType, stored({ timezone: UNKNOWN_ZONE }));
    await updateFeatureLink('link-1', { inlineSettings: { ...settings({ timezone: UNKNOWN_ZONE }), retention: { retentionDays: 9 } } });
    expect(saved).toHaveLength(1);

    const refused = mockTx(featureType, stored({ timezone: UNKNOWN_ZONE }));
    await refusal(updateFeatureLink('link-1', { inlineSettings: settings({ timezone: UNKNOWN_ZONE, ...change }) }));
    await refusal(updateFeatureLink('link-1', { inlineSettings: settings({ timezone: 'Other/Zone' }) }));
    expect(refused).toEqual([]);
  });
});

describe('the time zone of a sensitive_data policy schedule that does not run by it', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  const cron = { scheduleType: 'cron', cron: '0 2 * * *', timezone: UNKNOWN_ZONE };
  const row = (over: Row) => ({ cron: null, intervalMinutes: null, workers: 4, ...over });

  it.each([
    { scheduleType: 'manual', timezone: UNKNOWN_ZONE },
    { scheduleType: 'interval', intervalMinutes: 60, timezone: UNKNOWN_ZONE },
    // Saved as manual.
    { timezone: UNKNOWN_ZONE },
  ])('is not checked for %j until the schedule is a cron one', async (settings) => {
    const added = mockTx('sensitive_data');
    await addFeatureLink('policy-1', 'sensitive_data', null, settings);
    expect(added).toHaveLength(1);
    expect(featureLinkSettingsWritable('sensitive_data', settings)).toBe(true);

    const moved = mockTx('sensitive_data', row(cron));
    await updateFeatureLink('link-1', { inlineSettings: settings });
    expect(moved).toHaveLength(1);

    const back = mockTx('sensitive_data', row(settings));
    await expect(updateFeatureLink('link-1', { inlineSettings: cron })).rejects.toThrow('timezone: Invalid IANA timezone');
    expect(back).toEqual([]);
  });
});
