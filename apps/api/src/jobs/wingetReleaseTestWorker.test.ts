import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const state = {
    completedReturning: [{ id: 'rt-1' }] as Array<{ id: string }>,
    selectRows: [] as unknown[][],
    updateSetCalls: [] as Array<{ table: unknown; value: Record<string, unknown> }>,
    runResult: { result: 'pass' as const, notes: 'ok', log: 'demo log' },
  };
  const catalogRow = { id: 'cat-1', breezeTested: true };
  // `.where()` of an update: awaitable as-is, or `.returning()` the given rows.
  const whereResult = (rows: Array<{ id: string }>) =>
    Object.assign(Promise.resolve(undefined), { returning: vi.fn().mockResolvedValue(rows) });
  const dbMock = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockImplementation(() => Promise.resolve(state.selectRows.shift() ?? [])),
        })),
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockImplementation(() => Promise.resolve(state.selectRows.shift() ?? [])),
          })),
        })),
      })),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((value: Record<string, unknown>) => {
        state.updateSetCalls.push({ table, value });
        return { where: vi.fn(() => whereResult(state.completedReturning)) };
      }),
    })),
  };
  const runWingetReleaseTest = vi.fn(() => Promise.resolve(state.runResult));

  return { catalogRow, dbMock, runWingetReleaseTest, state, whereResult };
});

vi.mock('drizzle-orm', () => ({
  eq: (left: unknown, right: unknown) => ({ op: 'eq', left, right }),
  and: (...args: unknown[]) => ({ op: 'and', args }),
  or: (...args: unknown[]) => ({ op: 'or', args }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', strings: Array.from(strings), values }),
}));

vi.mock('../db/schema', () => ({
  thirdPartyReleaseTests: {
    id: 'rt.id',
    catalogId: 'rt.catalogId',
    version: 'rt.version',
    createdAt: 'rt.createdAt',
    status: 'rt.status',
    startedAt: 'rt.startedAt',
    result: 'rt.result',
    log: 'rt.log',
    completedAt: 'rt.completedAt',
  },
  thirdPartyPackageCatalog: {
    id: 'cat.id',
    packageId: 'cat.packageId',
    breezeTested: 'cat.breezeTested',
    lastTestedAt: 'cat.lastTestedAt',
    lastTestedVersion: 'cat.lastTestedVersion',
    lastTestedResult: 'cat.lastTestedResult',
  },
}));

vi.mock('../db', () => ({
  db: mocks.dbMock,
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../services/aiPatchTestRunner', () => ({
  RELEASE_TEST_MAX_DURATION_MS: 70 * 60 * 1000,
  runWingetReleaseTest: mocks.runWingetReleaseTest,
}));

import { withSystemDbAccessContext } from '../db';
import { executeWingetReleaseTest } from './wingetReleaseTestWorker';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.completedReturning = [{ id: 'rt-1' }];
  mocks.state.selectRows = [];
  mocks.state.updateSetCalls = [];
  mocks.state.runResult = { result: 'pass', notes: 'ok', log: 'demo log' };
});

// The claim and the stranded-row sweep are SQL; they are proven on real
// Postgres in src/__tests__/integration/thirdPartyReleaseTestGuard.integration.test.ts.

const CLAIMED_AT = new Date('2026-12-01T00:00:00.000Z');
const runningRow = {
  catalogId: 'cat-1',
  version: '121.0',
  packageId: 'Mozilla.Firefox',
};

describe('executeWingetReleaseTest', () => {
  it('runs a claimed test and persists the release test plus catalog verdict fields', async () => {
    mocks.state.selectRows = [[runningRow]];

    await executeWingetReleaseTest({ testId: 'rt-1', claimedAt: CLAIMED_AT });

    expect(mocks.runWingetReleaseTest).toHaveBeenCalledWith({
      packageId: 'Mozilla.Firefox',
      version: '121.0',
    });
    // The route claimed the row (status running); the executor only records the verdict.
    expect(mocks.dbMock.update).toHaveBeenCalledTimes(2);
    expect(mocks.state.updateSetCalls[0]!.value).toEqual(
      expect.objectContaining({
        status: 'completed',
        result: 'pass',
        log: 'ok\n\ndemo log',
        completedAt: expect.any(Date),
      })
    );
    expect(mocks.state.updateSetCalls[1]!.value).toEqual(
      expect.objectContaining({
        lastTestedAt: expect.any(Date),
        lastTestedVersion: '121.0',
        lastTestedResult: 'pass',
      })
    );
    // Each DB step in its own system context; the run itself holds none.
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(2);
  });

  it('does not run when its claim no longer owns a running row', async () => {
    // The read filters on id + status running + started_at = claimedAt
    // (proven on real Postgres); no row back means another run owns it.
    mocks.state.selectRows = [[]];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await executeWingetReleaseTest({ testId: 'rt-1', claimedAt: CLAIMED_AT });
    warnSpy.mockRestore();

    expect(mocks.runWingetReleaseTest).not.toHaveBeenCalled();
    expect(mocks.dbMock.update).not.toHaveBeenCalled();
  });

  it('keeps a row settled while the run was going and leaves the catalog alone', async () => {
    mocks.state.selectRows = [[runningRow]];
    mocks.state.completedReturning = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await executeWingetReleaseTest({ testId: 'rt-1', claimedAt: CLAIMED_AT });

    expect(mocks.dbMock.update).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('verdict not recorded'),
      expect.objectContaining({ testId: 'rt-1', result: 'pass' })
    );
    errSpy.mockRestore();
  });

  it('marks the row inconclusive and rethrows when recording the verdict fails', async () => {
    mocks.state.selectRows = [[runningRow]];
    mocks.dbMock.update.mockImplementationOnce(() => ({
      set: vi.fn(() => {
        throw new Error('db connection lost');
      }),
    }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(executeWingetReleaseTest({ testId: 'rt-crash', claimedAt: CLAIMED_AT })).rejects.toThrow(
      'db connection lost'
    );

    const recovery = mocks.state.updateSetCalls.find(
      (c) => (c.value as Record<string, unknown>).result === 'inconclusive'
    );
    expect(recovery).toBeDefined();
    expect(recovery!.value).toEqual(
      expect.objectContaining({
        status: 'completed',
        result: 'inconclusive',
        log: expect.stringContaining('worker crashed: db connection lost'),
        completedAt: expect.any(Date),
      })
    );

    errSpy.mockRestore();
  });
});
