import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Site-axis fail-closed contract for `getRemediationRun`.
 *
 * RLS covers the org axis; the site axis is app-layer only. `getFleetFinding`
 * already returns `null` (a 404 at the route) when a site-restricted caller can
 * see none of a finding's member devices — `getRemediationRun` must behave
 * identically, because a run's metadata (which finding, which script or
 * command, how many devices, when, by whom) describes activity on devices the
 * caller is not allowed to see.
 *
 * The db double below is the same queue-based shape used by dispatch.test.ts:
 * each `db.select(...)` consumes the next queued row set in call order.
 * `getRemediationRun` issues the run row, then its target rows, and, only for a
 * script run whose caller may read scripts, the script's parameter definitions.
 */
const h = vi.hoisted(() => {
  const selectQueue: unknown[][] = [];

  function makeSelectChain(rows: unknown[]) {
    const chain: Record<string, unknown> = {};
    const pass = () => chain;
    chain.from = pass;
    chain.innerJoin = pass;
    chain.leftJoin = pass;
    chain.where = pass;
    chain.orderBy = pass;
    chain.groupBy = pass;
    chain.limit = pass;
    chain.offset = pass;
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  }

  const mockSelect = vi.fn(() => makeSelectChain(selectQueue.shift() ?? []));
  return { selectQueue, mockSelect };
});

vi.mock('../../db', () => ({ db: { select: h.mockSelect } }));

vi.mock('../../db/schema', () => ({
  devices: { id: 'd.id', orgId: 'd.orgId', siteId: 'd.siteId', hostname: 'd.hostname', displayName: 'd.displayName' },
  organizations: { id: 'o.id', name: 'o.name' },
  scripts: { id: 's.id', parameters: 's.parameters' },
}));

vi.mock('../../db/schema/fleetFindings', () => ({
  fleetFindings: { id: 'ff.id', orgId: 'ff.orgId' },
  fleetFindingDevices: { findingId: 'ffd.findingId', deviceId: 'ffd.deviceId' },
  fleetRemediationRuns: { id: 'frr.id', orgId: 'frr.orgId', createdAt: 'frr.createdAt' },
  fleetRemediationRunTargets: {
    runId: 'frt.runId', targetDeviceUuid: 'frt.targetDeviceUuid', hostnameSnapshot: 'frt.hostnameSnapshot',
    siteIdSnapshot: 'frt.siteIdSnapshot', status: 'frt.status', skipReason: 'frt.skipReason',
    deviceCommandId: 'frt.deviceCommandId', resultSummary: 'frt.resultSummary',
    queuedAt: 'frt.queuedAt', completedAt: 'frt.completedAt',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ op: 'and', args }),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  inArray: (column: unknown, values: unknown[]) => ({ op: 'inArray', column, values }),
  desc: (column: unknown) => ({ op: 'desc', column }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql', strings, values, mapWith() { return this; },
  }),
}));

import { getFleetFinding, getRemediationRun, listFleetFindings } from './query';

const ORG_1 = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RUN_1 = 'ee111111-1111-4111-8111-111111111111';
const FINDING_1 = 'f1111111-1111-4111-8111-111111111111';
const SITE_1 = 's1111111-1111-4111-8111-111111111111';
const SITE_2 = 's2222222-2222-4222-8222-222222222222';
const DEVICE_1 = 'd1111111-1111-4111-8111-111111111111';
const DEVICE_2 = 'd2222222-2222-4222-8222-222222222222';

function makeAuth(allowedSiteIds?: string[]): any {
  return {
    user: { id: USER_ID, email: 'tech@example.test', name: 'Tech', isPlatformAdmin: false },
    scope: 'organization',
    orgId: ORG_1,
    accessibleOrgIds: [ORG_1],
    canAccessOrg: () => true,
    orgCondition: () => undefined,
    allowedSiteIds,
  };
}

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_1,
    orgId: ORG_1,
    findingId: FINDING_1,
    findingRevision: 3,
    actionKind: 'command',
    scriptId: null,
    commandType: 'reboot',
    parameterSnapshot: {},
    status: 'succeeded',
    targetCount: 2,
    succeededCount: 2,
    failedCount: 0,
    skippedCount: 0,
    createdBy: USER_ID,
    createdAt: new Date('2026-08-07T12:00:00.000Z'),
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function targetRow(deviceId: string, siteIdSnapshot: string | null) {
  return {
    runId: RUN_1,
    targetDeviceUuid: deviceId,
    hostnameSnapshot: 'WS-01',
    siteIdSnapshot,
    status: 'succeeded',
    skipReason: null,
    deviceCommandId: 'cmd-1',
    resultSummary: null,
    queuedAt: null,
    completedAt: null,
  };
}

beforeEach(() => {
  h.selectQueue.length = 0;
  h.mockSelect.mockClear();
});

describe('getRemediationRun — site-axis fail-closed', () => {
  it('returns null when the run row is not found or not in an accessible org', async () => {
    h.selectQueue.push([]);
    expect(await getRemediationRun(makeAuth(), RUN_1)).toBeNull();
  });

  it('returns null for a site-restricted caller with zero in-scope targets', async () => {
    // The run is in the caller's org (RLS lets the row through), but every one
    // of its targets is at a site the caller cannot see. Returning the run with
    // an empty `targets` array would still disclose that a fleet-wide reboot
    // happened, how many devices it hit, and who fired it.
    h.selectQueue.push([runRow()]);
    h.selectQueue.push([targetRow(DEVICE_1, SITE_2), targetRow(DEVICE_2, SITE_2)]);

    expect(await getRemediationRun(makeAuth([SITE_1]), RUN_1)).toBeNull();
  });

  it('returns null for a caller with an EMPTY allowedSiteIds list (no sites at all)', async () => {
    h.selectQueue.push([runRow()]);
    h.selectQueue.push([targetRow(DEVICE_1, SITE_1)]);

    expect(await getRemediationRun(makeAuth([]), RUN_1)).toBeNull();
  });

  it('returns null when a site-restricted caller sees a run whose targets carry no site snapshot', async () => {
    // `siteIdSnapshot` is nullable (a skipped target for a device that no
    // longer exists). Unattributable targets must not be treated as visible.
    h.selectQueue.push([runRow()]);
    h.selectQueue.push([targetRow(DEVICE_1, null)]);

    expect(await getRemediationRun(makeAuth([SITE_1]), RUN_1)).toBeNull();
  });

  it('returns the run with only the in-scope targets under partial visibility', async () => {
    h.selectQueue.push([runRow()]);
    h.selectQueue.push([targetRow(DEVICE_1, SITE_1), targetRow(DEVICE_2, SITE_2)]);

    const run = await getRemediationRun(makeAuth([SITE_1]), RUN_1);

    expect(run).not.toBeNull();
    expect(run!.id).toBe(RUN_1);
    // Counts are projected from the same in-scope target set: the run's
    // global totals would reveal that it also touched devices in a hidden site.
    expect(run!.targetCount).toBe(1);
    expect(run!.succeededCount).toBe(1);
    expect(run!.failedCount).toBe(0);
    expect(run!.skippedCount).toBe(0);
    expect(run!.targets).toHaveLength(1);
    expect(run!.targets[0]!.deviceId).toBe(DEVICE_1);
  });

  it('returns every target and the stored counts for an unrestricted caller (allowedSiteIds undefined)', async () => {
    h.selectQueue.push([runRow({ targetCount: 5, succeededCount: 4, skippedCount: 1 })]);
    h.selectQueue.push([targetRow(DEVICE_1, SITE_1), targetRow(DEVICE_2, SITE_2)]);

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run).not.toBeNull();
    expect(run!.targets).toHaveLength(2);
    expect(run!.targetCount).toBe(5);
    expect(run!.succeededCount).toBe(4);
  });

  it('returns a target-less run for an unrestricted caller (not a 404 — nothing is being hidden)', async () => {
    // Only the site axis fails closed. An unrestricted caller looking at a run
    // that genuinely has no target rows must still see the run.
    h.selectQueue.push([runRow({ targetCount: 0 })]);
    h.selectQueue.push([]);

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run).not.toBeNull();
    expect(run!.targets).toEqual([]);
  });
});

const SCRIPT_1 = 'c1111111-1111-4111-8111-111111111111';

function scriptRun(overrides: Record<string, unknown> = {}) {
  return runRow({
    actionKind: 'script',
    scriptId: SCRIPT_1,
    commandType: null,
    parameterSnapshot: { path: 'C:\\Temp', licence: 'LIC-12345', password: 'hunter2-hunter2' },
    ...overrides,
  });
}

/**
 * Script executions and the script pages need `scripts:read` for a script's
 * parameters; device command history shows command payloads under
 * `devices:read` with sensitive keys masked. A remediation run follows the same
 * two rules.
 */
describe('getRemediationRun — parameter snapshot', () => {
  it('gives a script run snapshot of null to a caller who may not read scripts', async () => {
    h.selectQueue.push([scriptRun()], [targetRow(DEVICE_1, SITE_1)]);

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run).toHaveProperty('parameterSnapshot', null);
    expect(JSON.stringify(run)).not.toContain('LIC-12345');
    // The definitions are not even looked up.
    expect(h.mockSelect).toHaveBeenCalledTimes(2);
  });

  it('gives a script reader the values, with secret and server-resolved parameters masked', async () => {
    h.selectQueue.push(
      [scriptRun()],
      [targetRow(DEVICE_1, SITE_1)],
      [{ parameters: [
        { name: 'path', type: 'string', source: 'runtime' },
        { name: 'licence', source: 'tenantSecret', variableKey: 'licence_key' },
        { name: 'password', type: 'string' },
      ] }],
    );

    const run = await getRemediationRun(makeAuth(), RUN_1, { canReadScripts: true });

    expect(run!.parameterSnapshot).toEqual({
      path: 'C:\\Temp',
      licence: '[REDACTED]',
      password: '[REDACTED]',
    });
  });

  it('masks a parameter whose stored definition cannot be parsed but names a source', async () => {
    h.selectQueue.push(
      [scriptRun({ parameterSnapshot: { licence: 'LIC-12345', path: 'x' } })],
      [targetRow(DEVICE_1, SITE_1)],
      [{ parameters: [null, 'junk', { name: 'licence', source: 'somethingNew' }] }],
    );

    const run = await getRemediationRun(makeAuth(), RUN_1, { canReadScripts: true });

    expect(run!.parameterSnapshot).toEqual({ licence: '[REDACTED]', path: 'x' });
  });

  it('gives null when the script cannot be read, because nothing says which values are secret', async () => {
    h.selectQueue.push([scriptRun()], [targetRow(DEVICE_1, SITE_1)], []);

    const run = await getRemediationRun(makeAuth(), RUN_1, { canReadScripts: true });

    expect(run!.parameterSnapshot).toBeNull();
  });

  it('shows a command run payload with sensitive keys masked, as device command history does', async () => {
    h.selectQueue.push(
      [runRow({ commandType: 'restart_service', parameterSnapshot: { serviceName: 'Spooler', token: 'tok-123456' } })],
      [targetRow(DEVICE_1, SITE_1)],
    );

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run!.parameterSnapshot).toEqual({ serviceName: 'Spooler', token: '[REDACTED]' });
    expect(h.mockSelect).toHaveBeenCalledTimes(2);
  });
});

describe('getRemediationRun — target results', () => {
  const RESULT = JSON.stringify({ status: 'completed', exitCode: 0, stdout: 'OUTPUT-MARKER', stderr: '' });
  const target = (resultSummary: string) => ({ ...targetRow(DEVICE_1, SITE_1), resultSummary });

  it.each([
    ['the script result', RESULT],
    // Cut at the stored maximum, so it is no longer JSON.
    ['a cut script result', RESULT.slice(0, 60)],
    ['a failure text', 'OUTPUT-MARKER'],
  ])('withholds %s of a script run from a caller who may not read scripts', async (_label, summary) => {
    h.selectQueue.push([scriptRun()], [target(summary)]);

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run!.targets[0]).toMatchObject({ status: 'succeeded', resultSummary: null });
    expect(JSON.stringify(run)).not.toContain('OUTPUT-MARKER');
  });

  it('gives a script reader the result of a script run', async () => {
    h.selectQueue.push([scriptRun()], [target(RESULT)], [{ parameters: [] }]);

    const run = await getRemediationRun(makeAuth(), RUN_1, { canReadScripts: true });

    expect(run!.targets[0]!.resultSummary).toBe(RESULT);
  });

  it('keeps the result of a command run', async () => {
    h.selectQueue.push([runRow()], [target('{"status":"completed"}')]);

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run!.targets[0]!.resultSummary).toBe('{"status":"completed"}');
  });
});

const at = (minute: number) => new Date(Date.UTC(2026, 7, 7, 12, minute));

/** A run over a visible and a hidden device, whose stored roll-up covers both. */
const mixedRun = (overrides: Record<string, unknown> = {}) => runRow({
  status: 'partial', targetCount: 2, succeededCount: 1, failedCount: 1,
  startedAt: at(1), completedAt: at(50), ...overrides,
});

describe('getRemediationRun — progress as a limited caller sees it', () => {
  it('derives status and times from the visible targets only', async () => {
    h.selectQueue.push(
      [mixedRun()],
      [{ ...targetRow(DEVICE_1, SITE_1), queuedAt: at(5), completedAt: at(9) }],
    );

    const run = await getRemediationRun(makeAuth([SITE_1]), RUN_1);

    expect(run).toMatchObject({
      status: 'succeeded',
      targetCount: 1, succeededCount: 1, failedCount: 0, skippedCount: 0,
      startedAt: at(5).toISOString(),
      completedAt: at(9).toISOString(),
      // Kept, as script execution and automation run reads keep them.
      createdBy: USER_ID,
    });
    expect(JSON.stringify(run)).not.toContain(at(1).toISOString());
    expect(JSON.stringify(run)).not.toContain(at(50).toISOString());
  });

  it('reports a finished visible device as finished while a hidden one still runs', async () => {
    h.selectQueue.push(
      [mixedRun({ status: 'running', failedCount: 0, completedAt: null })],
      [{ ...targetRow(DEVICE_1, SITE_1), queuedAt: at(5), completedAt: at(9) }],
    );

    const run = await getRemediationRun(makeAuth([SITE_1]), RUN_1);

    expect(run).toMatchObject({ status: 'succeeded', completedAt: at(9).toISOString() });
  });

  it('reports a run as queued while no visible device has been started', async () => {
    h.selectQueue.push(
      [mixedRun({ status: 'running', completedAt: null })],
      [{ ...targetRow(DEVICE_1, SITE_1), status: 'pending', queuedAt: null, completedAt: null }],
    );

    const run = await getRemediationRun(makeAuth([SITE_1]), RUN_1);

    expect(run).toMatchObject({ status: 'queued', startedAt: null, completedAt: null });
  });

  it('keeps the stored status and times for an unrestricted caller', async () => {
    h.selectQueue.push(
      [mixedRun()],
      [
        { ...targetRow(DEVICE_1, SITE_1), queuedAt: at(5), completedAt: at(9) },
        { ...targetRow(DEVICE_2, SITE_2), status: 'failed', queuedAt: at(5), completedAt: at(49) },
      ],
    );

    const run = await getRemediationRun(makeAuth(), RUN_1);

    expect(run).toMatchObject({
      status: 'partial', startedAt: at(1).toISOString(), completedAt: at(50).toISOString(),
    });
  });
});

function findingRow(overrides: Record<string, unknown> = {}) {
  const t = at(0);
  return {
    id: FINDING_1, orgId: ORG_1, orgName: 'Org', kind: 'log_correlation', semanticKey: 'k',
    algorithmVersion: 1, status: 'dismissed', severity: 'warning', title: 'T', summary: 'S',
    evidence: {}, deviceCount: 1, revision: 1, firstSeenAt: t, lastSeenAt: t, lastReconciledAt: null,
    acknowledgedAt: null, acknowledgedBy: null, dismissedAt: t, dismissedBy: USER_ID,
    dismissNotes: 'WS-HIDDEN is being replaced', resolvedAt: null, resolutionReason: null,
    createdAt: t, updatedAt: t, ...overrides,
  };
}

const memberRow = (deviceId: string, siteId: string) => ({
  deviceId, siteId, sourceKind: 'k', sourceRowId: null, memberEvidence: {}, firstSeenAt: at(0),
  lastSeenAt: at(0), hostname: 'WS-01', displayName: null, osType: 'windows',
});

describe('getFleetFinding — run list as a limited caller sees it', () => {
  // The aggregates come from SQL; this pins what is built from them.
  const aggregate = (overrides: Record<string, unknown>) => ({
    ...mixedRun(), targetCount: 1, succeededCount: 1, failedCount: 0, skippedCount: 0,
    inFlightCount: 0, startedCount: 1, firstQueuedAt: at(5), lastCompletedAt: at(9), ...overrides,
  });

  it('derives status and times from the visible aggregates', async () => {
    h.selectQueue.push([findingRow()], [memberRow(DEVICE_1, SITE_1)], [aggregate({})]);

    const finding = await getFleetFinding(makeAuth([SITE_1]), FINDING_1);

    expect(finding!.runs[0]).toMatchObject({
      status: 'succeeded', startedAt: at(5).toISOString(), completedAt: at(9).toISOString(),
    });
    // The aggregates are an input, not part of the answer.
    expect(finding!.runs[0]).not.toHaveProperty('inFlightCount');
    expect(finding!.runs[0]).not.toHaveProperty('firstQueuedAt');
  });

  it('keeps the stored values for an unrestricted caller', async () => {
    h.selectQueue.push([findingRow()], [memberRow(DEVICE_1, SITE_1)], [mixedRun()]);

    const finding = await getFleetFinding(makeAuth(), FINDING_1);

    expect(finding!.runs[0]).toMatchObject({
      status: 'partial', startedAt: at(1).toISOString(), completedAt: at(50).toISOString(),
    });
  });
});

describe('dismissal note', () => {
  const memberLink = { findingId: FINDING_1, deviceId: DEVICE_1 };
  const filters = { statuses: ['dismissed'], limit: 50, offset: 0 } as any;

  it('is null for a site-limited caller, in the detail and in the list', async () => {
    h.selectQueue.push([findingRow()], [memberRow(DEVICE_1, SITE_1)], []);
    expect(await getFleetFinding(makeAuth([SITE_1]), FINDING_1)).toHaveProperty('dismissNotes', null);

    h.selectQueue.push([findingRow()], [memberLink]);
    const list = await listFleetFindings(makeAuth([SITE_1]), filters);
    expect(list.findings[0]).toHaveProperty('dismissNotes', null);
  });

  it('is null for a device-limited caller', async () => {
    h.selectQueue.push([findingRow()], [memberRow(DEVICE_1, SITE_1)], []);
    const finding = await getFleetFinding({ ...makeAuth(), allowedDeviceIds: [DEVICE_1] }, FINDING_1);
    expect(finding).toHaveProperty('dismissNotes', null);
  });

  it('stays for an unrestricted caller, also when the cached metadata is replaced', async () => {
    h.selectQueue.push([findingRow({ deviceCount: 9 })], [memberRow(DEVICE_1, SITE_1)], []);
    const finding = await getFleetFinding(makeAuth(), FINDING_1);
    expect(finding).toMatchObject({ summary: null, dismissNotes: 'WS-HIDDEN is being replaced' });
  });
});
