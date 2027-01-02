import { describe, it, expect, vi, beforeEach } from 'vitest';

// #13261: the built-in backup monitor attach has its own integration test
// (builtInBackupMonitorAttach.integration.test.ts); these suites drive only
// the backup settings write, so the attach is stubbed out of their mocked tx.
vi.mock('./monitors/builtInBackupMonitorAttach', () => ({
  attachBuiltInBackupMonitorsToPolicy: vi.fn(async () => []),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { addFeatureLink, updateFeatureLink, listFeatureLinks } from './configurationPolicy';
import { db } from '../db';

/**
 * "Skip application caches" on a backup policy link (#14580).
 *
 * The inline field is top-level (`skipAppCaches`, like `stagingDir`) and is
 * stored as `targets.skipAppCaches` on config_policy_backup_settings, where the
 * resolver and the dispatch worker read it. Absent means on. These tests drive
 * the real addFeatureLink/updateFeatureLink path, which the AI/MCP
 * `manage_policy_feature_link` tool reaches with inlineSettings unvalidated.
 */

function selectChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  // updateFeatureLink reads its link with .limit(1).for('update').
  chain.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
  return chain;
}

const POLICY_ROW = { orgId: 'org-1', partnerId: null, featurePolicyId: null };

const EXISTING_BACKUP_LINK = {
  id: 'link-1',
  configPolicyId: 'policy-1',
  featureType: 'backup',
  featurePolicyId: null,
  inlineSettings: {},
};

function mockBackupTx(selectResults: unknown[][] = [[POLICY_ROW]]) {
  const captured: { values?: Record<string, unknown>; inserts: number } = { inserts: 0 };
  let insertCall = 0;
  let selectCall = 0;

  const tx = {
    select: vi.fn(() => {
      const rows = selectResults[selectCall] ?? [POLICY_ROW];
      selectCall += 1;
      return selectChain(rows);
    }),
    delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() =>
            Promise.resolve([{ id: 'link-1', configPolicyId: 'policy-1', featureType: 'backup' }]),
          ),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((v: Record<string, unknown>) => {
        insertCall += 1;
        if (insertCall === 1 && 'inlineSettings' in v) {
          return {
            onConflictDoNothing: vi.fn(() => ({
              returning: vi.fn(() =>
                Promise.resolve([
                  {
                    id: 'link-1',
                    configPolicyId: 'policy-1',
                    featureType: 'backup',
                    featurePolicyId: v.featurePolicyId ?? null,
                    inlineSettings: v.inlineSettings,
                  },
                ]),
              ),
            })),
          };
        }
        captured.values = v;
        captured.inserts += 1;
        return Promise.resolve([]);
      }),
    })),
  };

  // eslint-disable-next-line
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
  return captured;
}

const FILE = { backupMode: 'file', targets: { paths: ['C:\\Users'], excludes: ['*.tmp'] } };

describe('skip application caches — persistence (#14580)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stores an explicit false inside targets', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, { ...FILE, skipAppCaches: false });
    expect(captured.values?.targets).toEqual({ paths: ['C:\\Users'], excludes: ['*.tmp'], skipAppCaches: false });
  });

  it('stores an explicit true inside targets', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, { ...FILE, skipAppCaches: true });
    expect((captured.values?.targets as Record<string, unknown>).skipAppCaches).toBe(true);
  });

  it('leaves it absent (= on) when the field is not sent', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, { ...FILE });
    expect(captured.values?.targets).not.toHaveProperty('skipAppCaches');
  });

  it('stores it for a profile-linked link', async () => {
    const profileId = '00000000-0000-4000-8000-0000000000a1';
    const captured = mockBackupTx([[{ ...POLICY_ROW, featurePolicyId: profileId }], [{ id: profileId }]]);
    await addFeatureLink('policy-1', 'backup', profileId, {
      schedule: { frequency: 'daily', time: '03:00' },
      skipAppCaches: false,
    });
    expect(captured.values?.backupProfileId).toBe(profileId);
    expect(captured.values?.targets).toEqual({ skipAppCaches: false });
  });

  it('the top-level field wins over a raw targets.skipAppCaches', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, {
      backupMode: 'file',
      targets: { paths: ['C:\\Users'], skipAppCaches: true },
      skipAppCaches: false,
    });
    expect((captured.values?.targets as Record<string, unknown>).skipAppCaches).toBe(false);
  });

  it('keeps a boolean raw targets.skipAppCaches when the top-level field is absent (AI caller)', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, {
      backupMode: 'file',
      targets: { paths: ['C:\\Users'], skipAppCaches: false },
    });
    expect((captured.values?.targets as Record<string, unknown>).skipAppCaches).toBe(false);
  });

  it('drops a non-boolean raw targets.skipAppCaches', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, {
      backupMode: 'file',
      targets: { paths: ['C:\\Users'], skipAppCaches: 'no' },
    });
    expect(captured.values?.targets).toEqual({ paths: ['C:\\Users'] });
  });

  it('rejects a non-boolean top-level value on the AI create path', async () => {
    const captured = mockBackupTx();
    await expect(
      addFeatureLink('policy-1', 'backup', null, { ...FILE, skipAppCaches: 'false' }),
    ).rejects.toThrow(/skipAppCaches must be true or false/);
    expect(captured.inserts).toBe(0);
  });

  it('rejects a non-boolean top-level value on the AI update path', async () => {
    const captured = mockBackupTx([[EXISTING_BACKUP_LINK], [POLICY_ROW]]);
    await expect(
      updateFeatureLink('link-1', { inlineSettings: { ...FILE, skipAppCaches: 0 } }),
    ).rejects.toThrow(/skipAppCaches must be true or false/);
    expect(captured.inserts).toBe(0);
  });

  it('an update that turns it back on stores true', async () => {
    const captured = mockBackupTx([
      [{ ...EXISTING_BACKUP_LINK, inlineSettings: { ...FILE, skipAppCaches: false } }],
      [POLICY_ROW],
    ]);
    await updateFeatureLink('link-1', { inlineSettings: { ...FILE, skipAppCaches: true } });
    expect((captured.values?.targets as Record<string, unknown>).skipAppCaches).toBe(true);
  });
});

describe('skip application caches — read back (#14580)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** listFeatureLinks: links query (where → rows), then per-link assembly (limit → rows). */
  function executorReturning(links: unknown[], settingsRows: unknown[]) {
    let call = 0;
    return {
      select: vi.fn(() => {
        call += 1;
        const chain: Record<string, unknown> = {};
        chain.from = vi.fn(() => chain);
        if (call === 1) {
          chain.where = vi.fn(() => Promise.resolve(links));
        } else {
          chain.where = vi.fn(() => chain);
          chain.limit = vi.fn(() => Object.assign(Promise.resolve(settingsRows), { for: vi.fn(() => Promise.resolve(settingsRows)) }));
        }
        return chain;
      }),
    };
  }

  const row = (targets: Record<string, unknown>) => ({
    schedule: {},
    retention: {},
    paths: ['C:\\Users'],
    backupMode: 'file',
    targets,
    backupProfileId: null,
    destinationConfigId: null,
  });

  it('assembly lifts targets.skipAppCaches to the top level', async () => {
    const executor = executorReturning([EXISTING_BACKUP_LINK], [row({ paths: ['C:\\Users'], skipAppCaches: false })]);
    // eslint-disable-next-line
    const [link] = (await listFeatureLinks('policy-1', executor as any)) as Array<{ inlineSettings: Record<string, unknown> }>;
    expect(link!.inlineSettings.skipAppCaches).toBe(false);
    expect(link!.inlineSettings.targets).toEqual({ paths: ['C:\\Users'] });
  });

  it('assembly returns no skipAppCaches when none is stored', async () => {
    const executor = executorReturning([EXISTING_BACKUP_LINK], [row({ paths: ['C:\\Users'] })]);
    // eslint-disable-next-line
    const [link] = (await listFeatureLinks('policy-1', executor as any)) as Array<{ inlineSettings: Record<string, unknown> }>;
    expect(link!.inlineSettings).not.toHaveProperty('skipAppCaches');
  });
});
