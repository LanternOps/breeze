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
 * Hyper-V staging location on a backup policy link (#13125 W03).
 *
 * The inline field is top-level (`stagingDir`) and is stored as
 * `targets.stagingDir` on config_policy_backup_settings. These tests drive the
 * real addFeatureLink/updateFeatureLink path, which the AI/MCP
 * `manage_policy_feature_link` tool reaches with inlineSettings unvalidated, so
 * the service is the last chokepoint before the value ships to an agent.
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

const HYPERV = { backupMode: 'hyperv', targets: { consistencyType: 'crash' } };

describe('backup staging location — persistence (#13128)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists a valid stagingDir inside targets', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, { ...HYPERV, stagingDir: 'D:\\S' });
    expect(captured.values?.targets).toEqual({ consistencyType: 'crash', stagingDir: 'D:\\S' });
  });

  it('persists the trimmed value', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, { ...HYPERV, stagingDir: '  D:\\S  ' });
    expect((captured.values?.targets as Record<string, unknown>).stagingDir).toBe('D:\\S');
  });

  it('persists it for a profile-linked link', async () => {
    const profileId = '00000000-0000-4000-8000-0000000000a1';
    const captured = mockBackupTx([[{ ...POLICY_ROW, featurePolicyId: profileId }], [{ id: profileId }]]);
    await addFeatureLink('policy-1', 'backup', profileId, {
      schedule: { frequency: 'daily', time: '03:00' },
      stagingDir: 'E:\\Stage',
    });
    expect(captured.values?.backupProfileId).toBe(profileId);
    expect(captured.values?.targets).toEqual({ stagingDir: 'E:\\Stage' });
  });

  it('rejects a UNC stagingDir on the AI create path', async () => {
    const captured = mockBackupTx();
    await expect(
      addFeatureLink('policy-1', 'backup', null, { ...HYPERV, stagingDir: '\\\\server\\share' }),
    ).rejects.toThrow(/^Invalid backup staging location: Staging location must be a local Windows path/);
    expect(captured.inserts).toBe(0);
  });

  it('rejects a UNC stagingDir on the AI update path', async () => {
    const captured = mockBackupTx([[EXISTING_BACKUP_LINK], [POLICY_ROW]]);
    await expect(
      updateFeatureLink('link-1', { inlineSettings: { ...HYPERV, stagingDir: '\\\\server\\share' } }),
    ).rejects.toThrow(/Invalid backup staging location/);
    expect(captured.inserts).toBe(0);
  });

  it('rejects a non-string stagingDir', async () => {
    mockBackupTx();
    await expect(
      addFeatureLink('policy-1', 'backup', null, { ...HYPERV, stagingDir: 42 }),
    ).rejects.toThrow(/Invalid backup staging location/);
  });

  it('drops a raw targets.stagingDir', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, {
      backupMode: 'hyperv',
      targets: { consistencyType: 'crash', stagingDir: '\\\\evil\\x' },
    });
    expect(captured.values?.targets).toEqual({ consistencyType: 'crash' });
  });

  it('a raw targets.stagingDir never overrides the validated top-level value', async () => {
    const captured = mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, {
      backupMode: 'hyperv',
      targets: { stagingDir: '\\\\evil\\x' },
      stagingDir: 'D:\\Good',
    });
    expect(captured.values?.targets).toEqual({ stagingDir: 'D:\\Good' });
  });

  it('clearing the field removes it', async () => {
    mockBackupTx();
    await addFeatureLink('policy-1', 'backup', null, { ...HYPERV, stagingDir: 'D:\\S' });

    const captured = mockBackupTx([
      [{ ...EXISTING_BACKUP_LINK, inlineSettings: { ...HYPERV, stagingDir: 'D:\\S' } }],
      [POLICY_ROW],
    ]);
    // The form round-trips targets as read (without stagingDir) and omits the
    // top-level field.
    await updateFeatureLink('link-1', { inlineSettings: { ...HYPERV } });
    expect(captured.values?.targets).toEqual({ consistencyType: 'crash' });
  });

  it('an empty stagingDir clears it too', async () => {
    const captured = mockBackupTx([[EXISTING_BACKUP_LINK], [POLICY_ROW]]);
    await updateFeatureLink('link-1', { inlineSettings: { ...HYPERV, stagingDir: '   ' } });
    expect(captured.values?.targets).toEqual({ consistencyType: 'crash' });
  });
});

describe('backup staging location — read back (#13128)', () => {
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
          // updateFeatureLink reads its link with .limit(1).for('update').
          chain.limit = vi.fn(() => Object.assign(Promise.resolve(settingsRows), { for: vi.fn(() => Promise.resolve(settingsRows)) }));
        }
        return chain;
      }),
    };
  }

  it('assembly lifts targets.stagingDir to the top level', async () => {
    const executor = executorReturning(
      [{ ...EXISTING_BACKUP_LINK, inlineSettings: { stale: true } }],
      [
        {
          schedule: {},
          retention: {},
          paths: [],
          backupMode: 'hyperv',
          targets: { consistencyType: 'application', stagingDir: 'D:\\S' },
          backupProfileId: null,
          destinationConfigId: null,
        },
      ],
    );
    // eslint-disable-next-line
    const [link] = (await listFeatureLinks('policy-1', executor as any)) as Array<{ inlineSettings: Record<string, unknown> }>;
    expect(link!.inlineSettings.stagingDir).toBe('D:\\S');
    expect(link!.inlineSettings.targets).toEqual({ consistencyType: 'application' });
  });

  it('assembly returns no stagingDir when none is stored', async () => {
    const executor = executorReturning(
      [EXISTING_BACKUP_LINK],
      [
        {
          schedule: {},
          retention: {},
          paths: [],
          backupMode: 'hyperv',
          targets: { consistencyType: 'application' },
          backupProfileId: null,
          destinationConfigId: null,
        },
      ],
    );
    // eslint-disable-next-line
    const [link] = (await listFeatureLinks('policy-1', executor as any)) as Array<{ inlineSettings: Record<string, unknown> }>;
    expect(link!.inlineSettings).not.toHaveProperty('stagingDir');
    expect(link!.inlineSettings.targets).toEqual({ consistencyType: 'application' });
  });
});
