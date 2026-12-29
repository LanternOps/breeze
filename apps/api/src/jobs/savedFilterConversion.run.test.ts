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
  /** Each page read of the scan (#13435): organization, bounds, limit and rows returned. */
  pageReads: [] as Array<{ orgId: string; after: string | null; upTo: string | null; limit: number; returned: number }>,
  partnerRuleReads: 0,
  /** Organizations whose page reads fail. */
  failingPageOrgs: new Set<string>(),
  failPartnerRuleReads: false,
  convertedCount: 0,
  takenNames: [] as string[],
  org: { status: 'active', deletedAt: null as Date | null, partnerId: 'partner-1' },
  locked: true,
  markRows: [{ id: 'marked' }] as unknown[],
  /** Rows inserted through `db.insert` (the conversion's audit row), and whether that insert fails. */
  inserts: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  failInsert: false,
  queue: {
    getRepeatableJobs: vi.fn(async () => [{ name: 'saved-filter-conversion', key: 'repeat-key' }]),
    removeRepeatableByKey: vi.fn(async () => undefined),
    add: vi.fn(async () => undefined),
  },
}));

vi.mock('../db', async () => {
  const schema = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  const resolveSelect = (table: unknown, fields: Record<string, unknown> | undefined): unknown[] => {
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
      insert: vi.fn((table: unknown) => ({
        values: async (values: Record<string, unknown>) => {
          if (state.failInsert) throw pgError('XX000');
          state.inserts.push({ table, values });
        },
      })),
    },
    hasDbAccessContext: () => false,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContextIsolated: (fn: () => unknown) => fn(),
  };
});
// The scan's reads over `state.scanRows` (a stand-in for `saved_filters`), honouring organization, keyset bounds and limit.
vi.mock('./savedFilterConversionScan', () => {
  const byId = (a: Record<string, unknown>, b: Record<string, unknown>) => String(a.id).localeCompare(String(b.id));
  return {
    readUnconvertedSummary: vi.fn(async (orgIds?: string[]) => {
      const orgs = new Map<string, Record<string, any>>();
      for (const row of state.scanRows) {
        if (orgIds && !orgIds.includes(String(row.orgId))) continue;
        const org = orgs.get(String(row.orgId)) ?? {
          orgId: row.orgId, partnerId: row.partnerId, orgStatus: row.orgStatus, orgDeletedAt: row.orgDeletedAt,
          rows: 0, partnerUserRows: 0, siteRestrictedRows: 0,
        };
        org.rows += 1;
        if (row.createdByPartnerUser) org.partnerUserRows += 1;
        if (row.createdBySiteRestrictedUser) org.siteRestrictedRows += 1;
        orgs.set(String(row.orgId), org);
      }
      return { orgs: [...orgs.values()].sort((a, b) => a.orgId.localeCompare(b.orgId)), alreadyConverted: state.convertedCount };
    }),
    readUnconvertedPage: vi.fn(async (orgId: string, bounds: { after: string | null; upTo: string | null }, limit: number) => {
      if (state.failingPageOrgs.has(orgId)) throw pgError('57014');
      const rows = state.scanRows
        .filter((row) => row.orgId === orgId && (!bounds.after || String(row.id) > bounds.after) && (!bounds.upTo || String(row.id) <= bounds.upTo))
        .sort(byId)
        .slice(0, limit);
      state.pageReads.push({ orgId, ...bounds, limit, returned: rows.length });
      return rows;
    }),
    readPartnerUserRulePage: vi.fn(async (orgIds: string[] | undefined, after: string | null, limit: number) => {
      state.partnerRuleReads += 1;
      if (state.failPartnerRuleReads) throw new Error('read failed');
      return state.scanRows
        .filter((row) => row.createdByPartnerUser && (!orgIds || orgIds.includes(String(row.orgId))) && (!after || String(row.id) > after))
        .sort(byId)
        .slice(0, limit)
        .map((row) => ({ id: row.id, conditions: row.conditions }));
    }),
  };
});
vi.mock('../services/redis', () => ({ getRedis: () => null, getBullMQConnection: () => ({}) }));
vi.mock('../services/auditEvents', async (original) => ({
  ...await original<typeof import('../services/auditEvents')>(),
  writeAuditEvent: vi.fn(),
}));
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
import { auditLogs } from '../db/schema';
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
    state.pageReads = [];
    state.partnerRuleReads = 0;
    state.takenNames = [];
    state.markRows = [{ id: 'marked' }];
    state.locked = true;
    state.inserts = [];
    state.failInsert = false;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('inserts the success audit row through the row transaction\'s connection, before the mark', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report.converted).toBe(1);
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]!.table).toBe(auditLogs);
    expect(state.inserts[0]!.values).toMatchObject({
      orgId: ORG_A, partnerId: null, actorType: 'system', initiatedBy: 'schedule',
      action: 'device_group.converted_from_saved_filter', resourceType: 'device_group', resourceId: row.id,
      resourceName: SECRET_NAME, result: 'success',
      details: { savedFilterId: row.id, savedFilterName: SECRET_NAME, deviceCount: 2 },
    });
    expect(vi.mocked(db.insert).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(db.update).mock.invocationCallOrder[0]!);
    // Not written again after commit.
    expect(vi.mocked(writeAuditEvent).mock.calls.filter(([, event]) => event.action === 'device_group.converted_from_saved_filter')).toEqual([]);
  });

  it('a success audit row that cannot be written fails the conversion: not marked, evaluation_failed, backed off, logged as an audit write', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    state.failInsert = true;
    const store = memoryStore();

    const report = await runSavedFilterConversion('enforce', { store });

    expect(report).toMatchObject({ converted: 0 });
    expect(report.skipped.evaluation_failed).toBe(1);
    expect(db.update).not.toHaveBeenCalled();
    expect(JSON.parse(store.keys.get(`saved-filter-conversion:backoff:${row.id}:${row.updatedAtRaw}`)!))
      .toMatchObject({ attempts: 1, reason: 'evaluation_failed', details: ['The conversion\'s audit row could not be written'] });
    expect(bucketSum(report)).toBe(report.rows);
    const errors = logged(error).filter((line) => line.includes(row.id));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('audit row');
    expect(errors[0]).not.toContain('fin-secret-');
    expect(logged(warn).filter((line) => line.includes(row.id))).toEqual([expect.stringContaining('cause=audit_write')]);
  });

  it('a lock conflict on the success audit row is a busy organization: retried next run, no backoff', async () => {
    const row = scanRow(ORG_A);
    state.scanRows = [row];
    const store = memoryStore();
    vi.mocked(db.insert).mockImplementationOnce((() => ({ values: async () => { throw pgError('55P03'); } })) as never);

    const report = await runSavedFilterConversion('enforce', { store });

    expect(report).toMatchObject({ converted: 0, retryNextRun: 1 });
    expect([...store.keys.keys()].some((key) => key.includes(`:backoff:${row.id}:`))).toBe(false);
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

describe('runSavedFilterConversion: paged reads and the resume position (#13435)', () => {
  const resumeKey = (orgId: string) => `saved-filter-conversion:resume:${orgId}`;
  const refuseAll = () => vi.mocked(checkConvertedOrgGroup).mockImplementation(async () => ({ ok: false, reason: 'invalid_filter', details: [] }));
  const refuseOnly = (ids: Set<string>) => vi.mocked(checkConvertedOrgGroup).mockImplementation(async (input) => (
    ids.has(input.id) ? { ok: false, reason: 'invalid_filter', details: [] } : { ok: true, plan: {} as never }
  ));
  const rowsRead = () => state.pageReads.reduce((sum, read) => sum + read.returned, 0);
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(deviceGroupIdsTakenByAnyOwner).mockImplementation(async () => new Set<string>());
    vi.mocked(checkConvertedOrgGroup).mockImplementation(async () => ({ ok: true, plan: {} as never }));
    vi.mocked(createConvertedOrgDeviceGroup).mockImplementation(async () => ({ ok: true, group: {} as never, deviceCount: 2 }));
    state.scanRows = [];
    state.pageReads = [];
    state.partnerRuleReads = 0;
    state.failingPageOrgs = new Set();
    state.failPartnerRuleReads = false;
    state.takenNames = [];
    state.markRows = [{ id: 'marked' }];
    state.locked = true;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it.each(['enforce', 'report'] as const)('%s: 6,000 refused rows of one organization are read 500 at a time, 5,000 at most, with one id read per page', async (mode) => {
    state.scanRows = Array.from({ length: 6000 }, () => scanRow(ORG_A));
    refuseAll();

    const report = await runSavedFilterConversion(mode, { store: memoryStore() });

    expect(state.pageReads).toHaveLength(10);
    expect(state.pageReads.every((read) => read.limit === 500)).toBe(true);
    expect(rowsRead()).toBe(5000);
    expect(deviceGroupIdsTakenByAnyOwner).toHaveBeenCalledTimes(10);
    expect(checkConvertedOrgGroup).toHaveBeenCalledTimes(5000);
    expect(report).toMatchObject({ rows: 6000, notExamined: 1000 });
    expect(report.skipped.invalid_filter).toBe(5000);
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('cuts the last page to what is left of the bound', async () => {
    state.scanRows = Array.from({ length: 10 }, () => scanRow(ORG_A));
    refuseAll();

    const report = await runSavedFilterConversion('enforce', { store: null, examinePageSize: 4, maxExaminedPerOrg: 6 });

    expect(state.pageReads.map((read) => [read.limit, read.returned])).toEqual([[4, 4], [2, 2]]);
    expect(report.notExamined).toBe(4);
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('rows in backoff are read and count toward the bound', async () => {
    const store = memoryStore();
    const rows = Array.from({ length: 5 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    for (const row of rows.slice(0, 3)) {
      await store.set(`saved-filter-conversion:backoff:${row.id}:${row.updatedAtRaw}`, JSON.stringify({ attempts: 1, retryAt: Date.now() + 3_600_000, details: [] }), 60);
    }

    const report = await runSavedFilterConversion('enforce', { store, examinePageSize: 2, maxExaminedPerOrg: 4 });

    expect(rowsRead()).toBe(4);
    expect(report).toMatchObject({ inBackoff: 3, converted: 1, notExamined: 1 });
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('enforce resumes an organization after the last row it read: a row behind more refused rows than the bound converts on the next run', async () => {
    const store = memoryStore();
    const refused = Array.from({ length: 12 }, () => scanRow(ORG_A));
    const valid = scanRow(ORG_A);
    state.scanRows = [...refused, valid];
    refuseOnly(new Set(refused.map((row) => row.id)));
    const options = { store, examinePageSize: 3, maxExaminedPerOrg: 9 };

    const first = await runSavedFilterConversion('enforce', options);
    expect(first).toMatchObject({ converted: 0, notExamined: 4 });
    expect(store.keys.get(resumeKey(ORG_A))).toBe(refused[8]!.id);

    state.pageReads = [];
    const second = await runSavedFilterConversion('enforce', options);
    expect(second.converted).toBe(1);
    expect(vi.mocked(createConvertedOrgDeviceGroup).mock.calls.map(([input]) => input.id)).toEqual([valid.id]);
    // After the stored position to the end, then from the beginning up to it, within the bound.
    expect(state.pageReads.map((read) => [read.after, read.upTo, read.returned])).toEqual([
      [refused[8]!.id, null, 3],
      [refused[11]!.id, null, 1],
      [null, refused[8]!.id, 3],
      [refused[2]!.id, refused[8]!.id, 2],
    ]);
    // The run found a due row, so its position is just before that row (whether or not it converted), not the last row read.
    expect(store.keys.get(resumeKey(ORG_A))).toBe(refused[11]!.id);
    expect(bucketSum(second)).toBe(second.rows);
  });

  it('without a store, every run starts at the beginning', async () => {
    const refused = Array.from({ length: 12 }, () => scanRow(ORG_A));
    state.scanRows = [...refused, scanRow(ORG_A)];
    refuseOnly(new Set(refused.map((row) => row.id)));

    for (let run = 0; run < 2; run++) {
      state.pageReads = [];
      const report = await runSavedFilterConversion('enforce', { store: null, examinePageSize: 3, maxExaminedPerOrg: 9 });
      expect(report.converted).toBe(0);
      expect(state.pageReads[0]).toMatchObject({ after: null, upTo: null });
    }
  });

  it('a run that reads all of an organization clears its position: the next run starts at the beginning', async () => {
    const store = memoryStore();
    const rows = Array.from({ length: 4 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    refuseAll();
    await store.set(resumeKey(ORG_A), rows[1]!.id, 60);

    await runSavedFilterConversion('enforce', { store, examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(state.pageReads.map((read) => [read.after, read.upTo])).toEqual([[rows[1]!.id, null], [null, rows[1]!.id]]);
    expect(rowsRead()).toBe(4);
    expect(store.keys.get(resumeKey(ORG_A))).toBe('');
    state.pageReads = [];
    await runSavedFilterConversion('enforce', { store, examinePageSize: 3, maxExaminedPerOrg: 9 });
    expect(state.pageReads[0]).toMatchObject({ after: null, upTo: null });
  });

  it('a run that stops because the organization\'s places are full keeps its position', async () => {
    const store = memoryStore();
    const rows = Array.from({ length: 8 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    await store.set(resumeKey(ORG_A), rows[0]!.id, 60);

    const report = await runSavedFilterConversion('enforce', { store, perOrgLimit: 1, examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(report).toMatchObject({ converted: 1, overLimit: 7 });
    expect(store.keys.get(resumeKey(ORG_A))).toBe(rows[0]!.id);
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('ignores a stored position that is not a row id', async () => {
    const store = memoryStore();
    state.scanRows = [scanRow(ORG_A)];
    await store.set(resumeKey(ORG_A), "' OR 1=1 --", 60);

    const report = await runSavedFilterConversion('enforce', { store });

    expect(state.pageReads[0]).toMatchObject({ after: null, upTo: null });
    expect(report.converted).toBe(1);
  });

  it('report reads no position and writes no state', async () => {
    const store = memoryStore();
    const rows = Array.from({ length: 12 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    refuseAll();
    await store.set(resumeKey(ORG_A), rows[5]!.id, 60);
    const set = vi.spyOn(store, 'set');
    const setIfAbsent = vi.spyOn(store, 'setIfAbsent');

    await runSavedFilterConversion('report', { store, examinePageSize: 3, maxExaminedPerOrg: 9 });

    expect(state.pageReads[0]).toMatchObject({ after: null, upTo: null });
    expect(set).not.toHaveBeenCalled();
    expect(setIfAbsent).not.toHaveBeenCalled();
  });

  it('counts partner-user rows that qualify for partner-wide over every row, a page at a time, whatever the examination bound', async () => {
    const orgWide = { operator: 'AND', conditions: [{ field: 'orgId', operator: 'equals', value: ORG_A }] };
    state.scanRows = [
      ...Array.from({ length: 6 }, () => scanRow(ORG_A, { createdByPartnerUser: true })),
      scanRow(ORG_A, { createdByPartnerUser: true, conditions: orgWide }),
      scanRow(ORG_A),
    ];

    const report = await runSavedFilterConversion('report', { store: null, examinePageSize: 3, maxExaminedPerOrg: 3 });

    expect(report).toMatchObject({ createdByPartnerUsers: 7, partnerUserRowsQualifyingForPartnerWide: 6, notExamined: 5 });
    expect(state.partnerRuleReads).toBe(3);
  });

  it('a partner user\'s rule nested deeper than a rule may be is invalid_filter, does not qualify, and does not stop the run', async () => {
    let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
    for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
    const deepRow = scanRow(ORG_A, { createdByPartnerUser: true, conditions: deep });
    state.scanRows = [deepRow, scanRow(ORG_A, { createdByPartnerUser: true })];

    for (const mode of ['report', 'enforce'] as const) {
      vi.mocked(checkConvertedOrgGroup).mockClear();
      const report = await runSavedFilterConversion(mode, { store: memoryStore() });
      expect(report).toMatchObject({ createdByPartnerUsers: 2, partnerUserRowsQualifyingForPartnerWide: 1 });
      expect(report.skipped.invalid_filter).toBe(1);
      expect(vi.mocked(checkConvertedOrgGroup).mock.calls.map(([input]) => input.id)).not.toContain(deepRow.id);
    }
  });

  it.each(['enforce', 'report'] as const)('%s: an organization whose page read fails is counted retryNextRun and logged; the organizations after it still run', async (mode) => {
    const failing = [scanRow(ORG_A), scanRow(ORG_A)];
    const valid = scanRow(ORG_B);
    state.scanRows = [...failing, valid];
    state.failingPageOrgs = new Set([ORG_A]);
    const store = memoryStore();

    const report = await runSavedFilterConversion(mode, { store });

    expect(report.retryNextRun).toBe(2);
    expect(mode === 'enforce' ? report.converted : report.wouldConvert).toBe(1);
    expect(bucketSum(report)).toBe(report.rows);
    const lines = logged(warn).filter((line) => line.includes('could not read'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`orgId=${ORG_A}`);
    expect(lines[0]).not.toContain('fin-secret-');
    expect(store.keys.has(resumeKey(ORG_A))).toBe(false);
  });

  it('an organization whose read fails part-way keeps the rows it already found due', async () => {
    const rows = Array.from({ length: 4 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    const read = vi.mocked((await import('./savedFilterConversionScan')).readUnconvertedPage);
    const real = read.getMockImplementation()!;
    read.mockImplementationOnce(real).mockImplementationOnce(async () => { throw Object.assign(new Error('timeout'), { code: '57014' }); });

    const report = await runSavedFilterConversion('enforce', { store: memoryStore(), examinePageSize: 2 });

    expect(report).toMatchObject({ converted: 2, retryNextRun: 2 });
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('a failed partner-wide count is logged and the run goes on', async () => {
    state.scanRows = [scanRow(ORG_A, { createdByPartnerUser: true })];
    state.failPartnerRuleReads = true;

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report.converted).toBe(1);
    expect(logged(warn).some((line) => line.includes('partner-wide count'))).toBe(true);
  });

  it('does not move the position past a row it found due: a due row that could not convert is read first next run', async () => {
    const store = memoryStore();
    const [r0, r1] = [scanRow(ORG_A), scanRow(ORG_A)];
    const due = scanRow(ORG_A);
    const rest = [scanRow(ORG_A), scanRow(ORG_A), scanRow(ORG_A)];
    state.scanRows = [r0, r1, due, ...rest];
    refuseOnly(new Set([r0, r1, ...rest].map((row) => row.id)));
    const options = { store, examinePageSize: 2, maxExaminedPerOrg: 4 };
    state.locked = false; // the organization is busy: the due row is retried next run

    const first = await runSavedFilterConversion('enforce', options);
    expect(first).toMatchObject({ converted: 0, retryNextRun: 1 });
    expect(store.keys.get(resumeKey(ORG_A))).toBe(r1.id);

    state.locked = true;
    const second = await runSavedFilterConversion('enforce', options);
    expect(second.converted).toBe(1);
    expect(vi.mocked(createConvertedOrgDeviceGroup).mock.calls.map(([input]) => input.id)).toEqual([due.id]);
  });

  it('a due row first read on the second lap keeps a position just before it', async () => {
    const store = memoryStore();
    const due = scanRow(ORG_A);
    const refused = Array.from({ length: 5 }, () => scanRow(ORG_A));
    state.scanRows = [due, ...refused];
    refuseOnly(new Set(refused.map((row) => row.id)));
    await store.set(resumeKey(ORG_A), refused[1]!.id, 60);
    state.locked = false;

    await runSavedFilterConversion('enforce', { store, examinePageSize: 2, maxExaminedPerOrg: 4 });

    // Lap 1 read refused[2..4]; lap 2 began at the beginning, where the due row is first: start there next run.
    expect(store.keys.get(resumeKey(ORG_A))).toBe('');
  });

  it('rows exactly at the bound: all read, nothing notExamined; the next run reads them all again', async () => {
    const store = memoryStore();
    const rows = Array.from({ length: 4 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    refuseAll();

    const report = await runSavedFilterConversion('enforce', { store, examinePageSize: 2, maxExaminedPerOrg: 4 });
    expect(report.notExamined).toBe(0);
    expect(bucketSum(report)).toBe(report.rows);
    // The bound ended the walk, so the position is the last row; the next run's first lap is empty and its second reads all four.
    expect(store.keys.get(resumeKey(ORG_A))).toBe(rows[3]!.id);
    state.pageReads = [];
    await runSavedFilterConversion('enforce', { store, examinePageSize: 2, maxExaminedPerOrg: 4 });
    expect(rowsRead()).toBe(4);
  });

  it('rows removed after the summary: the report counts the rows it read and the buckets still add up', async () => {
    const rows = Array.from({ length: 5 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    const read = vi.mocked((await import('./savedFilterConversionScan')).readUnconvertedPage);
    const real = read.getMockImplementation()!;
    read.mockImplementationOnce(async (...args) => { state.scanRows = rows.slice(0, 3); return real(...args); });

    const report = await runSavedFilterConversion('enforce', { store: memoryStore() });

    expect(report).toMatchObject({ rows: 3, converted: 3 });
    expect(bucketSum(report)).toBe(report.rows);
  });

  it('keeps one position per organization, and leaves an unavailable organization unread', async () => {
    const store = memoryStore();
    const orgC = '33333333-3333-4333-8333-333333333333';
    const bigRefused = Array.from({ length: 6 }, () => scanRow(ORG_A));
    const small = [scanRow(ORG_B), scanRow(ORG_B)];
    const gone = [scanRow(orgC, { orgStatus: 'active', orgDeletedAt: new Date() }), scanRow(orgC, { orgStatus: 'active', orgDeletedAt: new Date() })];
    state.scanRows = [...bigRefused, ...small, ...gone];
    refuseOnly(new Set(bigRefused.map((row) => row.id)));

    const report = await runSavedFilterConversion('enforce', { store, examinePageSize: 2, maxExaminedPerOrg: 4 });

    expect(report).toMatchObject({ rows: 10, converted: 2, notExamined: 2, rowsInUnavailableOrgs: 2 });
    expect(bucketSum(report)).toBe(report.rows);
    expect(store.keys.get(resumeKey(ORG_A))).toBe(bigRefused[3]!.id);
    expect(store.keys.has(resumeKey(ORG_B))).toBe(false);
    expect(state.pageReads.some((read) => read.orgId === orgC)).toBe(false);
    expect(state.pageReads.find((read) => read.orgId === ORG_B)).toMatchObject({ after: null, upTo: null });
  });

  it('a store whose resume read fails starts at the beginning; one whose write fails still returns its report; an upper-case id is accepted', async () => {
    const rows = Array.from({ length: 3 }, () => scanRow(ORG_A));
    state.scanRows = rows;
    refuseAll();
    const failing = memoryStore();
    failing.get = async (key) => { if (key.includes(':resume:')) throw new Error('redis down'); return null; };
    failing.set = async () => { throw new Error('redis down'); };

    const report = await runSavedFilterConversion('enforce', { store: failing, examinePageSize: 2, maxExaminedPerOrg: 2 });
    expect(report.notExamined).toBe(1);
    expect(state.pageReads[0]).toMatchObject({ after: null });
    expect(logged(warn).some((line) => line.includes('could not read the resume position'))).toBe(true);
    expect(logged(warn).some((line) => line.includes('could not record the resume position'))).toBe(true);

    const upper = memoryStore();
    await upper.set(resumeKey(ORG_A), rows[0]!.id.toUpperCase(), 60);
    state.pageReads = [];
    await runSavedFilterConversion('enforce', { store: upper, examinePageSize: 2, maxExaminedPerOrg: 2 });
    expect(state.pageReads[0]).toMatchObject({ after: rows[0]!.id });
  });
});
