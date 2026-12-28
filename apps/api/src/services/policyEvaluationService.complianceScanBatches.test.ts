import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * #13957 — the scheduled compliance scan evaluates its due devices in batches,
 * each in its own system transaction, instead of the whole fleet in one.
 *
 * What is proven here with a modelled transaction (the real-Postgres proof of
 * bounded transactions, unchanged results and overlapping scans is
 * configComplianceScanBatches.integration.test.ts):
 *  - each batch's remediation runs and policy.* events are handed on only
 *    after that batch's transaction has committed (#7347), with none open;
 *  - a batch whose transaction fails hands nothing on, is logged and
 *    reported, and the batches after it still run;
 *  - only every evaluation failing fails the scan;
 *  - a device another scan holds, or has already re-evaluated, is skipped;
 *  - the scan refuses to run inside a held context, where its batches would
 *    join that transaction instead of committing on their own.
 */

vi.mock('./devicePolicyState', () => ({
  loadDeviceRegistryStateRows: vi.fn(async () => []),
  loadDeviceConfigStateRows: vi.fn(async () => []),
}));

const tx = vi.hoisted(() => ({
  depth: 0,
  opened: 0,
  /** 1-based index of the outermost transaction whose commit fails. */
  failCommitOf: new Set<number>(),
  log: [] as string[],
}));

const { selectMock, insertMock, executeMock, publishEventMock, resolveRulesMock, scanDueMock, captureExceptionMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  insertMock: vi.fn(),
  executeMock: vi.fn(),
  publishEventMock: vi.fn(),
  resolveRulesMock: vi.fn(),
  scanDueMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock('../jobs/automationWorker', () => ({ enqueueAutomationRun: vi.fn() }));
vi.mock('../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...args),
    insert: (...args: unknown[]) => insertMock(...args),
    execute: (...args: unknown[]) => executeMock(...args),
    update: vi.fn(),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    const outermost = tx.depth === 0;
    const index = outermost ? ++tx.opened : 0;
    if (outermost) tx.log.push(`begin:${index}`);
    tx.depth += 1;
    try {
      const result = await fn();
      if (outermost && tx.failCommitOf.has(index)) throw Object.assign(new Error('could not serialize access'), { code: '40001' });
      return result;
    } finally {
      tx.depth -= 1;
      if (outermost) tx.log.push(`end:${index}`);
    }
  }),
  hasDbAccessContext: () => tx.depth > 0,
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./eventBus', () => ({ publishEvent: publishEventMock }));
vi.mock('./sentry', () => ({ captureException: captureExceptionMock }));
vi.mock('./featureConfigResolver', () => ({
  resolveComplianceRulesForDevice: resolveRulesMock,
  scanDueComplianceChecks: scanDueMock,
}));

import { automationPolicyCompliance } from '../db/schema';
import { scanAndEvaluateConfigPolicyComplianceInBatches } from './policyEvaluationService';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_IDS = [1, 2, 3, 4, 5].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const RULE = {
  id: '33333333-3333-4333-8333-333333333333',
  featureLinkId: '44444444-4444-4444-8444-444444444444',
  name: 'Keep Contoso Agent installed',
  rules: [{ type: 'required_software', softwareName: 'Contoso Agent', versionOperator: 'any' }],
  enforcementLevel: 'warn',
  checkIntervalMinutes: 60,
  remediationScriptId: null,
  sortOrder: 0,
};

/** Devices another scan holds; re-check rows another scan has already written. */
let lockedElsewhere = new Set<string>();
let freshRowsAtClaim: Array<{ deviceId: string; configPolicyId: string; configItemName: string; lastCheckedAt: Date }> = [];
/** Stored rows the planning read (transaction 1) sees. */
let storedRowsAtPlan: Array<{ deviceId: string; lastCheckedAt: Date }> = [];

const dialect = new PgDialect();
function lockedRows(query: SQL) {
  const { params } = dialect.sqlToQuery(query);
  const ids = params.find((p): p is string[] => Array.isArray(p)) ?? [];
  return ids.map((id) => ({ device_id: id, locked: !lockedElsewhere.has(id) }));
}

/** The device lookup is the only `.limit`; it answers in evaluation order. */
function mockSelects() {
  let lookups = 0;
  selectMock.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    let table: unknown;
    const step = () => chain;
    chain.from = (t: unknown) => { table = t; return chain; };
    chain.where = step;
    chain.innerJoin = step;
    chain.leftJoin = step;
    chain.limit = () => Promise.resolve([{ id: evaluationOrder[lookups++], orgId: ORG_ID, hostname: 'WS', osType: 'windows', osVersion: '10.0.19045' }]);
    // The planning read (transaction 1) sees `storedRowsAtPlan`; the claim re-check sees `freshRowsAtClaim`.
    chain.then = (resolve: (v: unknown) => unknown) => resolve(
      table !== automationPolicyCompliance ? [] : tx.opened > 1 ? freshRowsAtClaim : storedRowsAtPlan,
    );
    return chain;
  });
}

/** The device ids the evaluation will look up, in order; tests narrow it when devices are skipped. */
let evaluationOrder: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  tx.depth = 0;
  tx.opened = 0;
  tx.failCommitOf = new Set();
  tx.log = [];
  lockedElsewhere = new Set();
  freshRowsAtClaim = [];
  storedRowsAtPlan = [];
  evaluationOrder = [...DEVICE_IDS];
  mockSelects();
  insertMock.mockImplementation(() => ({ values: () => ({ onConflictDoUpdate: () => Promise.resolve() }) }));
  executeMock.mockImplementation(async (query: SQL) => lockedRows(query));
  scanDueMock.mockResolvedValue(DEVICE_IDS.map((id) => ({
    complianceRule: RULE, assignmentLevel: 'device', assignmentTargetId: id, policyId: 'p', policyName: 'P', policyOrgId: ORG_ID, policyPartnerId: null,
  })));
  resolveRulesMock.mockResolvedValue([RULE]);
  publishEventMock.mockImplementation(async (type: string, _org: string, payload: { deviceId: string }) => {
    tx.log.push(`publish:${type}:${payload.deviceId.slice(-1)}:depth=${tx.depth}`);
    return 'event-id';
  });
});

const evaluatedDevices = () => publishEventMock.mock.calls
  .filter((c) => c[0] === 'policy.evaluated')
  .map((c) => (c[2] as { deviceId: string }).deviceId);

describe('scanAndEvaluateConfigPolicyComplianceInBatches (#13957)', () => {
  it('reads the due set in one transaction, then commits each batch before handing it on', async () => {
    const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });

    expect(result).toMatchObject({ rulesScanned: 5, devicesEvaluated: 5, devicesSkipped: 0, devicesFailed: 0, ruleSetsFailed: 0 });
    expect(result).not.toHaveProperty('afterCommit');
    expect(tx.log.filter((l) => !l.startsWith('publish:'))).toEqual([
      'begin:1', 'end:1', // the due set
      'begin:2', 'end:2', 'begin:3', 'end:3', 'begin:4', 'end:4', // batches of 2, 2, 1
    ]);
    // Every event goes out with no transaction open, right after its own
    // batch commits and before the next batch begins.
    expect(tx.log).toEqual([
      'begin:1', 'end:1',
      'begin:2', 'end:2',
      'publish:policy.evaluated:1:depth=0', 'publish:policy.violation:1:depth=0',
      'publish:policy.evaluated:2:depth=0', 'publish:policy.violation:2:depth=0',
      'begin:3', 'end:3',
      'publish:policy.evaluated:3:depth=0', 'publish:policy.violation:3:depth=0',
      'publish:policy.evaluated:4:depth=0', 'publish:policy.violation:4:depth=0',
      'begin:4', 'end:4',
      'publish:policy.evaluated:5:depth=0', 'publish:policy.violation:5:depth=0',
    ]);
  });

  it('a batch whose transaction fails hands nothing on, is logged and reported, and the next batches still run', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    tx.failCommitOf = new Set([3]); // the second batch: devices 3 and 4
    try {
      const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });

      expect(result).toMatchObject({ devicesEvaluated: 5, devicesFailed: 2, devicesSkipped: 0, ruleSetsFailed: 0 });
      expect(evaluatedDevices()).toEqual([DEVICE_IDS[0], DEVICE_IDS[1], DEVICE_IDS[4]]);
      expect(captureExceptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'could not serialize access' }),
        undefined,
        { job: 'config-policy-compliance-scan', stage: 'batch' },
        { fingerprint: ['config-policy-compliance-device', '40001'] },
      );
      expect(errorSpy).toHaveBeenCalledWith(
        '[ConfigPolicyCompliance] A batch of 2 device(s) failed; none of its results were handed on:',
        expect.objectContaining({ message: 'could not serialize access' }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a batch that fails while claiming its devices counts them failed, is reported as a claim failure, and the next batches still run', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lockError = Object.assign(new Error('lock query failed'), { code: '57014' });
    let claims = 0;
    executeMock.mockImplementation(async (query: SQL) => {
      if (++claims === 2) throw lockError;
      return lockedRows(query);
    });
    evaluationOrder = [DEVICE_IDS[0]!, DEVICE_IDS[1]!, DEVICE_IDS[4]!];
    try {
      const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });

      expect(result).toMatchObject({ devicesEvaluated: 5, devicesFailed: 2, devicesSkipped: 0 });
      expect(evaluatedDevices()).toEqual([DEVICE_IDS[0], DEVICE_IDS[1], DEVICE_IDS[4]]);
      expect(captureExceptionMock).toHaveBeenCalledWith(
        lockError,
        undefined,
        { job: 'config-policy-compliance-scan', stage: 'claim' },
        { fingerprint: ['config-policy-compliance-device', '57014'] },
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ['NaN', Number.NaN, 2],
    ['0', 0, 6],
    ['1.9', 1.9, 6],
  ])('a batch size of %s still evaluates every device', async (_label, batchSize, transactions) => {
    const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize });

    expect(result).toMatchObject({ devicesEvaluated: 5, devicesSkipped: 0 });
    expect(evaluatedDevices()).toEqual(DEVICE_IDS);
    expect(tx.opened).toBe(transactions);
  });

  it('fails the scan when every batch fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    tx.failCommitOf = new Set([2, 3, 4]);
    try {
      await expect(scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 }))
        .rejects.toThrow('every compliance evaluation failed (5 device(s), 0 rule set(s))');
      expect(publishEventMock).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('skips a device another scan is evaluating, and one it has already re-evaluated', async () => {
    lockedElsewhere = new Set([DEVICE_IDS[1]!]);
    freshRowsAtClaim = [{ deviceId: DEVICE_IDS[3]!, configPolicyId: RULE.featureLinkId, configItemName: RULE.name, lastCheckedAt: new Date() }];
    evaluationOrder = [DEVICE_IDS[0]!, DEVICE_IDS[2]!, DEVICE_IDS[4]!];

    const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });

    expect(result).toMatchObject({ devicesEvaluated: 3, devicesSkipped: 2, devicesFailed: 0 });
    expect(evaluatedDevices()).toEqual([DEVICE_IDS[0], DEVICE_IDS[2], DEVICE_IDS[4]]);
  });

  it('still evaluates a device whose stored check is older than its interval', async () => {
    freshRowsAtClaim = [{
      deviceId: DEVICE_IDS[3]!, configPolicyId: RULE.featureLinkId, configItemName: RULE.name,
      lastCheckedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    }];

    const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });

    expect(result).toMatchObject({ devicesEvaluated: 5, devicesSkipped: 0 });
    expect(evaluatedDevices()).toEqual(DEVICE_IDS);
  });

  // Main judged due-ness against a clock read AFTER the due-checks query
  // returned. A check that comes due while that query runs is evaluated in
  // this scan, not postponed to the next one.
  it('judges due-ness by the clock after the due-checks query returns', async () => {
    const before = Date.UTC(2026, 11, 14, 12, 0, 0);
    const after = before + 5_000;
    let now = before;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    // Checked 59m58s before the query starts: not due then, due 5 s later.
    const lastCheckedAt = new Date(before - 60 * 60 * 1000 + 2_000);
    storedRowsAtPlan = DEVICE_IDS.map((deviceId) => ({ deviceId, lastCheckedAt }));
    freshRowsAtClaim = DEVICE_IDS.map((deviceId) => ({ deviceId, configPolicyId: RULE.featureLinkId, configItemName: RULE.name, lastCheckedAt }));
    const dueChecks = DEVICE_IDS.map((id) => ({
      complianceRule: RULE, assignmentLevel: 'device', assignmentTargetId: id, policyId: 'p', policyName: 'P', policyOrgId: ORG_ID, policyPartnerId: null,
    }));
    scanDueMock.mockImplementation(async () => {
      now = after;
      return dueChecks;
    });
    try {
      const result = await scanAndEvaluateConfigPolicyComplianceInBatches({ batchSize: 2 });

      expect(result).toMatchObject({ devicesEvaluated: 5, devicesSkipped: 0 });
      expect(evaluatedDevices()).toEqual(DEVICE_IDS);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('refuses to run inside a held context', async () => {
    const { withSystemDbAccessContext } = await import('../db');
    await expect(withSystemDbAccessContext(() => scanAndEvaluateConfigPolicyComplianceInBatches()))
      .rejects.toThrow(/must run with no database context held/);
    expect(scanDueMock).not.toHaveBeenCalled();
  });
});
