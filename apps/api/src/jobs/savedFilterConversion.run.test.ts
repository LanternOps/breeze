/**
 * The conversion run's bookkeeping with a mocked database (#13184 W2a, C7):
 * which rows take a per-org place, how each outcome is counted and logged,
 * the unique-violation mapping, the deadline / statement-timeout / generic
 * failure paths, the skip audit dedupe, and mode `off`. Real Postgres
 * coverage: savedFilterConversion.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  scanRows: [] as Record<string, unknown>[],
  convertedCount: 0,
  takenNames: [] as string[],
  org: { status: 'active', deletedAt: null as Date | null, partnerId: 'partner-1' },
  locked: true,
  markRows: [{ id: 'marked' }] as unknown[],
  queue: {
    getRepeatableJobs: vi.fn(async () => [{ name: 'saved-filter-conversion', key: 'repeat-key' }]),
    removeRepeatableByKey: vi.fn(async () => undefined),
    add: vi.fn(async () => undefined),
  },
}));

vi.mock('../db', async () => {
  const schema = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  const resolveSelect = (table: unknown, fields: Record<string, unknown> | undefined): unknown[] => {
    if (table === schema.savedFilters) return fields && 'count' in fields ? [{ count: state.convertedCount }] : state.scanRows;
    if (table === schema.organizations) return [state.org];
    if (table === schema.deviceGroups) return fields && 'filterConditions' in fields ? [] : state.takenNames.map((name) => ({ name }));
    return [];
  };
  // A drizzle-like builder: every method returns the builder, awaiting it resolves.
  const chain = (resolve: (table: unknown) => unknown) => {
    let table: unknown;
    const proxy: any = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') {
          const promise = Promise.resolve().then(() => resolve(table));
          return promise.then.bind(promise);
        }
        return (...args: unknown[]) => {
          if (prop === 'from') table = args[0];
          return proxy;
        };
      },
    });
    return proxy;
  };
  return {
    db: {
      select: vi.fn((fields?: Record<string, unknown>) => chain((table) => resolveSelect(table, fields))),
      execute: vi.fn(async () => [{ locked: state.locked }]),
      update: vi.fn(() => chain(() => state.markRows)),
    },
    hasDbAccessContext: () => false,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContextIsolated: (fn: () => unknown) => fn(),
  };
});
vi.mock('../services/redis', () => ({ getRedis: () => null, getBullMQConnection: () => ({}) }));
vi.mock('../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: () => ({}) }));
vi.mock('../services/deviceGroupSave', () => ({
  checkConvertedOrgGroup: vi.fn(async () => ({ ok: true, plan: {} })),
  createConvertedOrgDeviceGroup: vi.fn(async () => ({ ok: true, group: {}, deviceCount: 2 })),
}));
vi.mock('../services/deviceGroupOwnership', () => ({
  deviceGroupIdsTakenByAnyOwner: vi.fn(async () => new Set<string>()),
}));
vi.mock('bullmq', () => ({
  Queue: vi.fn(function Queue() { return state.queue; }),
  Worker: vi.fn(function Worker() { return { on: vi.fn(), close: vi.fn() }; }),
}));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../db';
import { writeAuditEvent } from '../services/auditEvents';
import { checkConvertedOrgGroup, createConvertedOrgDeviceGroup } from '../services/deviceGroupSave';
import { deviceGroupIdsTakenByAnyOwner } from '../services/deviceGroupOwnership';
import {
  processSavedFilterConversion,
  runSavedFilterConversion,
  scheduleSavedFilterConversion,
  type ConversionStateStore,
  type SavedFilterConversionReport,
} from './savedFilterConversion';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SECRET_NAME = 'Finance laptops';
const SECRET_RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'fin-secret-' }] };

let seq = 0;
function scanRow(orgId: string, overrides: Record<string, unknown> = {}) {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  return {
    id, orgId, name: SECRET_NAME, description: null, conditions: SECRET_RULE, createdBy: null,
    createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), updatedAtRaw: '2026-01-01 00:00:00',
    partnerId: 'partner-1', orgStatus: 'active', orgDeletedAt: null, createdByPartnerUser: false, createdBySiteRestrictedUser: false,
    ...overrides,
  };
}

function memoryStore(): ConversionStateStore & { keys: Map<string, string> } {
  const keys = new Map<string, string>();
  return {
    keys,
    async get(key) { return keys.get(key) ?? null; },
    async set(key, value) { keys.set(key, value); },
    async setIfAbsent(key, value) {
      if (keys.has(key)) return false;
      keys.set(key, value);
      return true;
    },
  };
}

const refusedFor = (id: string) => vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => (
  input.id === id ? { ok: false, reason: 'invalid_filter', details: ['Unknown field: noSuchField'] } : { ok: true, plan: {} as never }
));

const pgError = (code: string, constraint?: string) => Object.assign(new Error('Failed query: insert into "device_groups" ... params: fin-secret-'), {
  cause: Object.assign(new Error('pg'), { code, ...(constraint ? { constraint_name: constraint } : {}) }),
});

/** Every row lands in exactly one bucket. */
function bucketSum(report: SavedFilterConversionReport): number {
  return report.converted + report.wouldConvert + Object.values(report.skipped).reduce((a, b) => a + b, 0)
    + report.rowsInUnavailableOrgs + report.inBackoff + report.overLimit + report.notExamined
    + report.retryNextRun + report.changedDuringRun;
}

const logged = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => call.map(String).join(' '));

describe('runSavedFilterConversion (enforce)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(deviceGroupIdsTakenByAnyOwner).mockImplementation(async () => new Set<string>());
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async () => ({ ok: true, plan: {} as never }));
    vi.mocked(createConvertedOrgDeviceGroup).mockImplementation(async () => ({ ok: true, group: {} as never, deviceCount: 2 }));
    state.scanRows = [];
    state.takenNames = [];
    state.markRows = [{ id: 'marked' }];
    state.locked = true;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('a refused row with a lower id takes no per-org place: the valid row converts in the same run', async () => {
    const refused = scanRow(ORG_A);
    const valid = scanRow(ORG_A);
    state.scanRows = [refused, valid];
    refusedFor(refused.id);

    const report = await runSavedFilterConversion('enforce', { store: memoryStore(), perOrgLimit: 1 });

    expect(report.converted).toBe(1);
    expect(vi.mocked(createConvertedOrgDeviceGroup).mock.calls.map(([input]) => input.id)).toEqual([valid.id]);
    expect(report.skipped.invalid_filter).toBe(1);
    expect(report.overLimit).toBe(0);
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('counts rows over the per-org limit apart from rows in backoff', async () => {
    const store = memoryStore();
    const backedOff = scanRow(ORG_A);
    state.scanRows = [backedOff, scanRow(ORG_A), scanRow(ORG_A), scanRow(ORG_A)];
    await store.set(`saved-filter-conversion:backoff:${backedOff.id}:${backedOff.updatedAtRaw}`,
      JSON.stringify({ attempts: 1, retryAt: Date.now() + 3_600_000, details: [] }), 60);

    const report = await runSavedFilterConversion('enforce', { store, perOrgLimit: 2 });

    expect(report).toMatchObject({ converted: 2, inBackoff: 1, overLimit: 1 });
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('pages past refused rows: a convertible row on a later page converts in the same run', async () => {
    const refused = [scanRow(ORG_A), scanRow(ORG_A), scanRow(ORG_A), scanRow(ORG_A)];
    const valid = scanRow(ORG_A);
    state.scanRows = [...refused, valid];
    const refusedIds = new Set(refused.map((row) => row.id));
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => (
      refusedIds.has(input.id) ? { ok: false, reason: 'invalid_filter', details: [] } : { ok: true, plan: {} as never }
    ));

    const report = await runSavedFilterConversion('enforce', { store: memoryStore(), perOrgLimit: 1, examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(report.converted).toBe(1);
    expect(vi.mocked(createConvertedOrgDeviceGroup).mock.calls.map(([input]) => input.id)).toEqual([valid.id]);
    expect(report.skipped.invalid_filter).toBe(4);
    expect(report.notExamined).toBe(0);
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('stops examining an organization at the cap: the rest are notExamined, with one log line naming the organization and the count', async () => {
    state.scanRows = [...Array.from({ length: 12 }, () => scanRow(ORG_B)), scanRow(ORG_A)];
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => (
      input.orgId === ORG_B ? { ok: false, reason: 'invalid_filter', details: [] } : { ok: true, plan: {} as never }
    ));

    const report = await runSavedFilterConversion('enforce', { store: memoryStore(), examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(report.skipped.invalid_filter).toBe(9);
    expect(report.notExamined).toBe(3);
    expect(report.converted).toBe(1);
    expect(vi.mocked(checkConvertedOrgGroup).mock.calls.filter(([input]) => input.orgId === ORG_B)).toHaveLength(9);
    const capLines = logged(warn).filter((line) => line.includes('notExamined'));
    expect(capLines).toHaveLength(1);
    expect(capLines[0]).toContain(ORG_B);
    expect(capLines[0]).toContain('notExamined=3');
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('stops paging an organization once its places are full: later pages are overLimit, not classified', async () => {
    state.scanRows = Array.from({ length: 7 }, () => scanRow(ORG_A));

    const report = await runSavedFilterConversion('enforce', { store: memoryStore(), perOrgLimit: 1, examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(report).toMatchObject({ converted: 1, overLimit: 6, notExamined: 0 });
    expect(checkConvertedOrgGroup).toHaveBeenCalledTimes(3);
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('checks the ids of a page in one read and passes each row its answer', async () => {
    const rows = Array.from({ length: 7 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    vi.mocked(deviceGroupIdsTakenByAnyOwner).mockImplementation(async () => new Set([rows[1]!.id]));
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async () => ({ ok: false, reason: 'invalid_filter', details: [] }));

    await runSavedFilterConversion('enforce', { store: memoryStore(), examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(vi.mocked(deviceGroupIdsTakenByAnyOwner).mock.calls.map(([ids]) => ids)).toEqual([
      rows.slice(0, 3).map((row) => row.id), rows.slice(3, 6).map((row) => row.id), [rows[6]!.id],
    ]);
    expect(vi.mocked(checkConvertedOrgGroup).mock.calls.map(([, reads]) => reads?.idTaken)).toEqual([false, true, false, false, false, false, false]);
  });

  it('a page whose id read fails leaves each row to check its own id', async () => {
    state.scanRows = [scanRow(ORG_A), scanRow(ORG_A)];
    vi.mocked(deviceGroupIdsTakenByAnyOwner).mockRejectedValueOnce(pgError('57014'));

    const report = await runSavedFilterConversion('enforce', { store: memoryStore(), examinePageSize: 3 });

    expect(report.converted).toBe(2);
    expect(vi.mocked(checkConvertedOrgGroup).mock.calls.map(([, reads]) => reads?.idTaken)).toEqual([undefined, undefined]);
  });

  it('the default bound examines 5,000 rows of an organization, in pages', async () => {
    state.scanRows = Array.from({ length: 5002 }, () => scanRow(ORG_A));
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async () => ({ ok: false, reason: 'invalid_filter', details: [] }));

    const report = await runSavedFilterConversion('enforce', { store: null });

    expect(report.skipped.invalid_filter).toBe(5000);
    expect(report.notExamined).toBe(2);
    expect(bucketSum(report)).toBe(report.rows);
  });

  for (const [label, error] of [
    ['a lock conflict (40P01)', () => pgError('40P01')],
    ['a statement timeout (57014)', () => pgError('57014')],
    ['a closed connection', () => Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' })],
  ] as const) {
    it(`a classification that fails with ${label} is retried next run: no backoff, no audit, not classification_failed`, async () => {
      const row = scanRow(ORG_A);
      const valid = scanRow(ORG_A);
      state.scanRows = [row, valid];
      const store = memoryStore();
      vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => {
        if (input.id === row.id) throw error();
        return { ok: true, plan: {} as never };
      });

      const report = await runSavedFilterConversion('enforce', { store });

      expect(report.skipped.classification_failed).toBe(0);
      expect(report.retryNextRun).toBe(1);
      expect(report.converted).toBe(1);
      expect([...store.keys.keys()].some((key) => key.includes(row.id))).toBe(false);
      expect(vi.mocked(writeAuditEvent).mock.calls.filter(([, event]) => event.resourceId === row.id)).toEqual([]);
      expect(bucketSum(report)).toBe(report.rows);
    });
  }

  it('a classifier that throws a non-database error is classification_failed', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    vi.mocked(checkConvertedOrgGroup).mockRejectedValueOnce(new RangeError('Maximum call stack size exceeded'));

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report.skipped.classification_failed).toBe(1);
    expect(report.retryNextRun).toBe(0);
  });

  it('a mark that matches nothing is counted apart from busy organizations', async () => {
    state.scanRows = [scanRow(ORG_A)];
    state.markRows = [];

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report).toMatchObject({ converted: 0, changedDuringRun: 1, retryNextRun: 0 });
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('a busy organization is retried next run, with its other rows', async () => {
    state.scanRows = [scanRow(ORG_A), scanRow(ORG_A)];
    state.locked = false;

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report).toMatchObject({ converted: 0, retryNextRun: 2, changedDuringRun: 0 });
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('logs one line per refused row with its id, organization and reason, and no name or rule content', async () => {
    const refused = scanRow(ORG_A);
    state.scanRows = [refused];
    refusedFor(refused.id);

    await runSavedFilterConversion('enforce', { store: memoryStore() });

    const lines = logged(warn).filter((line) => line.includes(refused.id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(ORG_A);
    expect(lines[0]).toContain('invalid_filter');
    const all = [...logged(warn), ...logged(error)].join('\n');
    expect(all).not.toContain(SECRET_NAME);
    expect(all).not.toContain('fin-secret-');
    expect(all).not.toContain('noSuchField');
  });

  it('maps a 23505 on device_groups_pkey to id_conflict', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    vi.mocked(createConvertedOrgDeviceGroup).mockRejectedValueOnce(pgError('23505', 'device_groups_pkey'));

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report.skipped.id_conflict).toBe(1);
    expect(report.retryNextRun).toBe(0);
  });

  it('treats any other unique violation like a busy organization, with its own log line', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    const store = memoryStore();
    vi.mocked(createConvertedOrgDeviceGroup).mockRejectedValueOnce(pgError('23505', 'device_group_memberships_pkey'));

    const report = await runSavedFilterConversion('enforce', { store });

    expect(report.skipped.id_conflict).toBe(0);
    expect(report.retryNextRun).toBe(1);
    expect([...store.keys.keys()].some((key) => key.includes(':backoff:'))).toBe(false);
    const lines = [...logged(warn), ...logged(error)].filter((line) => line.includes(row.id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(ORG_A);
    expect(lines[0]).toContain('device_group_memberships_pkey');
    expect(lines[0]).not.toContain('fin-secret-');
  });

  it('the deadline path: evaluation_failed, backoff recorded, one log line', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    const store = memoryStore();
    vi.mocked(createConvertedOrgDeviceGroup).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ok: true, group: {} as never, deviceCount: 0 };
    });

    const report = await runSavedFilterConversion('enforce', { store, rowDeadlineMs: 1 });

    expect(report.skipped.evaluation_failed).toBe(1);
    expect(db.update).not.toHaveBeenCalled();
    expect([...store.keys.keys()].some((key) => key.includes(`:backoff:${row.id}:`))).toBe(true);
    const lines = logged(warn).filter((line) => line.includes(row.id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('evaluation_failed');
    expect(lines[0]).toContain('deadline');
  });

  it('the statement-timeout (57014) path: evaluation_failed, backoff recorded, one log line', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    const store = memoryStore();
    vi.mocked(createConvertedOrgDeviceGroup).mockRejectedValueOnce(pgError('57014'));

    const report = await runSavedFilterConversion('enforce', { store });

    expect(report.skipped.evaluation_failed).toBe(1);
    expect([...store.keys.keys()].some((key) => key.includes(`:backoff:${row.id}:`))).toBe(true);
    const lines = logged(warn).filter((line) => line.includes(row.id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('statement_timeout');
  });

  it('the generic catch: evaluation_failed, backoff recorded, logged without query values', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    const store = memoryStore();
    vi.mocked(createConvertedOrgDeviceGroup).mockRejectedValueOnce(pgError('XX000'));

    const report = await runSavedFilterConversion('enforce', { store });

    expect(report.skipped.evaluation_failed).toBe(1);
    expect([...store.keys.keys()].some((key) => key.includes(`:backoff:${row.id}:`))).toBe(true);
    const lines = [...logged(warn), ...logged(error)].filter((line) => line.includes(row.id));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('fin-secret-');
  });

  it('a row whose classification throws is counted classification_failed and backed off; the other rows go on', async () => {
    const broken = scanRow(ORG_A);
    const valid = scanRow(ORG_A);
    state.scanRows = [broken, valid];
    const store = memoryStore();
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => {
      if (input.id === broken.id) throw pgError('22P02');
      return { ok: true, plan: {} as never };
    });

    const report = await runSavedFilterConversion('enforce', { store });

    expect(report.skipped.classification_failed).toBe(1);
    expect(report.converted).toBe(1);
    expect(bucketSum(report)).toBe(report.rows);
    expect(JSON.parse(store.keys.get(`saved-filter-conversion:backoff:${broken.id}:${broken.updatedAtRaw}`)!))
      .toMatchObject({ attempts: 1, reason: 'classification_failed' });

    // In backoff the next run neither classifies nor converts it.
    vi.mocked(checkConvertedOrgGroup).mockClear();
    state.scanRows = [broken];
    const next = await runSavedFilterConversion('enforce', { store });
    expect(next.inBackoff).toBe(1);
    expect(checkConvertedOrgGroup).not.toHaveBeenCalled();
  });

  it('writes the skip audit once per row across runs', async () => {
    const refused = scanRow(ORG_A);
    state.scanRows = [refused];
    refusedFor(refused.id);
    const store = memoryStore();

    await runSavedFilterConversion('enforce', { store });
    await runSavedFilterConversion('enforce', { store });

    const skips = vi.mocked(writeAuditEvent).mock.calls.filter(([, event]) => event.action === 'device_group.saved_filter_conversion_skipped');
    expect(skips).toHaveLength(1);
    expect(skips[0]![1]).toMatchObject({ resourceId: refused.id, details: { reason: 'invalid_filter' } });
  });
});

describe('runSavedFilterConversion (report)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(deviceGroupIdsTakenByAnyOwner).mockImplementation(async () => new Set<string>());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.scanRows = [];
  });

  it('checks the ids of a page in one read', async () => {
    const rows = Array.from({ length: 4 }, () => scanRow(ORG_A));
    state.scanRows = rows;

    await runSavedFilterConversion('report', { store: null, examinePageSize: 3 });

    expect(vi.mocked(deviceGroupIdsTakenByAnyOwner).mock.calls.map(([ids]) => ids)).toEqual([
      rows.slice(0, 3).map((row) => row.id), [rows[3]!.id],
    ]);
    expect(vi.mocked(checkConvertedOrgGroup).mock.calls.map(([, reads]) => reads?.idTaken)).toEqual([false, false, false, false]);
  });

  it('a row whose classification throws is counted classification_failed and the report still returns', async () => {
    const broken = scanRow(ORG_A);
    const valid = scanRow(ORG_A);
    state.scanRows = [broken, valid];
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => {
      if (input.id === broken.id) throw pgError('22P02');
      return { ok: true, plan: {} as never };
    });

    const report = await runSavedFilterConversion('report', { store: null });

    expect(report).toMatchObject({ rows: 2, wouldConvert: 1 });
    expect(report.skipped.classification_failed).toBe(1);
    expect(bucketSum(report)).toBe(report.rows);
  });
});

describe('runSavedFilterConversion (report), transient classification failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(deviceGroupIdsTakenByAnyOwner).mockImplementation(async () => new Set<string>());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('counts a lock conflict as retryNextRun, not classification_failed', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row, scanRow(ORG_A)];
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => {
      if (input.id === row.id) throw pgError('55P03');
      return { ok: true, plan: {} as never };
    });

    const report = await runSavedFilterConversion('report', { store: null });

    expect(report).toMatchObject({ wouldConvert: 1, retryNextRun: 1 });
    expect(report.skipped.classification_failed).toBe(0);
    expect(bucketSum(report)).toBe(report.rows);
  });
});

describe('mode off', () => {
  beforeEach(() => vi.clearAllMocks());

  it('processSavedFilterConversion runs nothing', async () => {
    vi.stubEnv('SAVED_FILTER_CONVERSION_MODE', 'off');
    try {
      expect(await processSavedFilterConversion()).toBeNull();
      expect(db.select).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('scheduleSavedFilterConversion removes the schedule and enqueues nothing', async () => {
    vi.stubEnv('SAVED_FILTER_CONVERSION_MODE', 'off');
    try {
      await scheduleSavedFilterConversion();
      expect(state.queue.removeRepeatableByKey).toHaveBeenCalledWith('repeat-key');
      expect(state.queue.add).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('scheduleSavedFilterConversion with report adds the hourly schedule and the startup run', async () => {
    vi.stubEnv('SAVED_FILTER_CONVERSION_MODE', 'report');
    try {
      await scheduleSavedFilterConversion();
      expect(state.queue.add).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
