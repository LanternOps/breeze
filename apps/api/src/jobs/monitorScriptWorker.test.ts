import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDb, dispatchMock, resolveMonitorsMock, loadVariablesMock, captureMock, txState, neSpy, eqSpy } = vi.hoisted(() => ({
  mockDb: { select: vi.fn(), execute: vi.fn() },
  dispatchMock: vi.fn(),
  resolveMonitorsMock: vi.fn(),
  loadVariablesMock: vi.fn(),
  captureMock: vi.fn(),
  // How many system transactions are open right now (#3445).
  txState: { depth: 0 },
  neSpy: vi.fn(),
  eqSpy: vi.fn(),
}));

// Plain-string mocked schema columns below cannot round-trip through a real
// drizzle SQL compiler (no Column/Table shape for PgDialect to read), so the
// only way to prove a predicate like `ne(organizations.type, 'quick_support')`
// is actually emitted is to spy on the drizzle-orm helper call itself rather
// than inspect the resulting SQL tree.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    ne: ((...args: Parameters<typeof actual.ne>) => {
      neSpy(...args);
      return actual.ne(...args);
    }) as typeof actual.ne,
    eq: ((...args: Parameters<typeof actual.eq>) => {
      eqSpy(...args);
      return actual.eq(...args);
    }) as typeof actual.eq,
  };
});

vi.mock('../db', () => ({
  db: mockDb,
  // The savepoint of one monitor; what it rolls back is shown on real Postgres
  // (monitorScriptTickIsolation.integration.test.ts).
  withDbTransaction: async (fn: () => unknown) => fn(),
  withSystemDbAccessContext: async (fn: () => unknown) => {
    txState.depth += 1;
    try {
      return await fn();
    } finally {
      txState.depth -= 1;
    }
  },
  runOutsideDbContext: async (fn: () => unknown) => {
    const saved = txState.depth;
    txState.depth = 0;
    try {
      return await fn();
    } finally {
      txState.depth = saved;
    }
  },
}));

vi.mock('../db/schema', () => ({
  monitorDefinitions: {
    id: 'monitorDefinitions.id',
    kind: 'monitorDefinitions.kind',
    enabled: 'monitorDefinitions.enabled',
    orgId: 'monitorDefinitions.orgId',
    partnerId: 'monitorDefinitions.partnerId',
    condition: 'monitorDefinitions.condition',
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    type: 'organizations.type',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    osType: 'devices.osType',
    status: 'devices.status',
    agentId: 'devices.agentId',
    hostname: 'devices.hostname',
    siteId: 'devices.siteId',
    customFields: 'devices.customFields',
    isEphemeral: 'devices.isEphemeral',
  },
  scriptExecutions: {
    monitorId: 'scriptExecutions.monitorId',
    deviceId: 'scriptExecutions.deviceId',
    createdAt: 'scriptExecutions.createdAt',
  },
  scripts: {
    id: 'scripts.id',
  },
}));

vi.mock('../services/scriptDispatch', () => ({
  dispatchScriptToDevice: dispatchMock,
}));

vi.mock('../services/sentry', () => ({ captureException: captureMock }));

vi.mock('../services/tenantVariableResolution', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/tenantVariableResolution')>(),
  loadTenantVariableScope: loadVariablesMock,
}));

// The per-device answer, asked for every device the batch names.
vi.mock('../services/monitors/monitorBatchResolver', () => ({
  resolveMonitorsForDevices: async (ids: string[]) => new Map(await Promise.all(
    ids.map(async (id) => [id, await resolveMonitorsMock(id)] as const),
  )),
}));

import { monitorDefinitions, organizations, devices, scriptExecutions, scripts } from '../db/schema';
import { processScriptMonitorTick } from './monitorScriptWorker';

const MONITOR_ID = 'monitor-1';
const DEVICE_ID = 'device-1';
const ORG_ID = 'org-1';
const SCRIPT_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-09-13T12:00:00.000Z');

type TableRef = typeof monitorDefinitions | typeof organizations | typeof devices | typeof scriptExecutions | typeof scripts;

/**
 * Routes `db.select({...}).from(table)...` chains by the TABLE passed to
 * `.from()`, resolving to whatever rows the test registered for that table.
 * Supports both `await ...where(...)` (no orderBy/limit) and
 * `...where().orderBy().limit()` shapes, matching what monitorScriptWorker
 * actually calls per table.
 */
function setupDb(responses: Map<TableRef, unknown[]>) {
  mockDb.select.mockImplementation(() => {
    let rows: unknown[] = [];
    const builder = {
      from(table: TableRef) {
        rows = responses.get(table) ?? [];
        return builder;
      },
      where() {
        return builder;
      },
      // The newest-probe read: devices joined to each one's latest execution.
      innerJoinLateral(latest: unknown[]) {
        const candidates = rows as Array<{ id: string }>;
        rows = latest.flatMap((row) => candidates.map((d) => ({ deviceId: d.id, ...(row as object) })));
        return builder;
      },
      as() {
        return Object.assign([...rows], { createdAt: 'latest.createdAt' });
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return builder;
  });
}

function makeMonitorRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MONITOR_ID,
    orgId: ORG_ID,
    partnerId: null,
    enabled: true,
    condition: {
      scriptId: SCRIPT_ID,
      intervalMinutes: 60,
      timeoutSeconds: 300,
      breachOnNonZeroExit: true,
    },
    ...overrides,
  };
}

function makeDeviceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: DEVICE_ID,
    orgId: ORG_ID,
    osType: 'windows',
    status: 'online',
    agentId: 'agent-1',
    hostname: 'device-1.example',
    siteId: 'site-1',
    customFields: {},
    ...overrides,
  };
}

function makeScriptRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SCRIPT_ID,
    orgId: null,
    version: 1,
    language: 'powershell',
    timeoutSeconds: 300,
    content: 'Write-Output "ok"',
    runAs: 'system',
    ...overrides,
  };
}

function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000);
}

describe('processScriptMonitorTick', () => {
  beforeEach(() => {
    mockDb.select.mockReset();
    mockDb.execute.mockReset().mockResolvedValue([{ locked: true }]);
    dispatchMock.mockReset();
    resolveMonitorsMock.mockReset();
    captureMock.mockReset();
    loadVariablesMock.mockReset().mockImplementation(async (orgIds: string[]) => ({ orgIds: new Set(orgIds) }));
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    dispatchMock.mockResolvedValue({
      ok: true,
      commandId: 'cmd-1',
      executionId: 'exec-1',
      delivered: true,
      deliverBy: null,
      deliveryOutcome: 'sent',
      executedAt: null,
      ignoredParameters: [],
      runAs: 'system',
      targetSessionId: null,
    });

    resolveMonitorsMock.mockResolvedValue({
      kind: 'resolved',
      monitors: [
        {
          monitorId: MONITOR_ID,
          enabled: true,
          overrides: null,
          sourcePolicyId: 'policy-1',
          sourceLevel: 'organization',
          inheritedFromParent: false,
        },
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('(a) does not redispatch when the newest execution is younger than the interval', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, [{ createdAt: minutesAgo(10) }]], // 10 min old, interval is 60
        [scripts, [makeScriptRow()]],
      ]),
    );

    const result = await processScriptMonitorTick();

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ monitorsConsidered: 1, devicesConsidered: 1, dispatched: 0, skipped: 1 });
  });

  it('(b) redispatches when the newest execution is older than the interval', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, [{ createdAt: minutesAgo(70) }]], // 70 min old, interval is 60
        [scripts, [makeScriptRow()]],
      ]),
    );

    const result = await processScriptMonitorTick();

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ monitorsConsidered: 1, devicesConsidered: 1, dispatched: 1, skipped: 0 });
  });

  it('(c) does not dispatch when the resolver says this monitor is disabled for the device', async () => {
    resolveMonitorsMock.mockResolvedValue({
      kind: 'resolved',
      monitors: [
        {
          monitorId: MONITOR_ID,
          enabled: false,
          overrides: null,
          sourcePolicyId: 'policy-1',
          sourceLevel: 'device',
          inheritedFromParent: false,
        },
      ],
    });
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        // No execution history needed — disabled short-circuits before the throttle check.
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );

    const result = await processScriptMonitorTick();

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ monitorsConsidered: 1, devicesConsidered: 1, dispatched: 0, skipped: 1 });
  });

  it('(c2) does not dispatch when the device raced a delete — resolver returns device_missing, not a fabricated "zero monitors" (#5677)', async () => {
    resolveMonitorsMock.mockResolvedValue({ kind: 'device_missing' });
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );

    const result = await processScriptMonitorTick();

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ monitorsConsidered: 1, devicesConsidered: 1, dispatched: 0, skipped: 1 });
  });

  it('(d) dispatches with triggerType "monitor" and the monitor definition id', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []], // no prior run at all -> due
        [scripts, [makeScriptRow()]],
      ]),
    );

    await processScriptMonitorTick();

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const call = dispatchMock.mock.calls[0]![0];
    expect(call.triggerType).toBe('monitor');
    expect(call.monitorId).toBe(MONITOR_ID);
    expect(call.device.id).toBe(DEVICE_ID);
    expect(call.timeoutSeconds).toBe(300);
  });

  // A probe is periodic: queueing it for an offline device (the SCRIPT default
  // is the 7-day `standard` queue) parks a new execution every interval and
  // replays the whole backlog when the device comes back.
  it('dispatches with offlinePolicy reject so offline devices are skipped, not queued', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );

    await processScriptMonitorTick();

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0]![0].offlinePolicy).toEqual({ kind: 'reject' });
  });

  it('counts a device_offline refusal as skipped, not an error, and queues no delivery', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );
    const deliver = vi.fn();
    dispatchMock.mockResolvedValue({
      ok: false,
      code: 'device_offline',
      error: 'Device is offline, cannot execute command',
      deliver,
    });

    const result = await processScriptMonitorTick();

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ monitorsConsidered: 1, devicesConsidered: 1, dispatched: 0, skipped: 1, errors: 0 });
    expect(deliver).not.toHaveBeenCalled();
  });

  // #3445: the tick runs in ONE system transaction and the probe's
  // script_executions + device_commands rows are written in it. Sending inside
  // that transaction lets a fast agent answer before the rows are visible to
  // the result path, which then drops the result and strands the execution
  // until the stale reaper times it out.
  it('writes the probe rows inside the tick transaction and sends only after it commits (#3445)', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );
    const events: Array<{ event: string; depth: number }> = [];
    const base = {
      ok: true,
      commandId: 'cmd-1',
      executionId: 'exec-1',
      deliverBy: null,
      ignoredParameters: [],
      runAs: 'system',
      targetSessionId: null,
    };
    dispatchMock.mockImplementation(async (input: { deferDelivery?: boolean }) => {
      events.push({ event: 'rows_created', depth: txState.depth });
      const send = () => {
        events.push({ event: 'sent', depth: txState.depth });
        return { ...base, delivered: true, deliveryOutcome: 'sent', executedAt: NOW };
      };
      if (input.deferDelivery) {
        return { ...base, delivered: false, deliveryOutcome: 'deferred', executedAt: null, deliver: async () => send() };
      }
      return send();
    });

    const result = await processScriptMonitorTick();

    expect(result.dispatched).toBe(1);
    expect(events).toEqual([
      { event: 'rows_created', depth: 1 },
      { event: 'sent', depth: 0 },
    ]);
  });

  it('a throwing deferred delivery does not fail the tick — the committed command waits for the heartbeat (#3445)', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );
    dispatchMock.mockResolvedValue({
      ok: true,
      commandId: 'cmd-1',
      executionId: 'exec-1',
      deliverBy: null,
      ignoredParameters: [],
      runAs: 'system',
      targetSessionId: null,
      delivered: false,
      deliveryOutcome: 'deferred',
      executedAt: null,
      deliver: async () => { throw new Error('socket closed'); },
    });

    const result = await processScriptMonitorTick();

    expect(result.dispatched).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('asks only for online devices, and resolves each once for all monitors (#14572)', async () => {
    eqSpy.mockClear();
    const second = 'monitor-2';
    const resolved = [MONITOR_ID, second].map((monitorId) => ({
      monitorId, enabled: true, overrides: null, sourcePolicyId: 'policy-1', sourceLevel: 'organization', inheritedFromParent: false,
    }));
    resolveMonitorsMock.mockResolvedValue({ kind: 'resolved', monitors: resolved });
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow(), makeMonitorRow({ id: second })]],
        [devices, [makeDeviceRow(), makeDeviceRow({ id: 'device-2' })]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );

    const result = await processScriptMonitorTick();

    expect(eqSpy).toHaveBeenCalledWith(devices.status, 'online');
    expect(resolveMonitorsMock.mock.calls.map(([id]) => id)).toEqual([DEVICE_ID, 'device-2']);
    expect(result).toEqual({ overlapped: false, monitorsConsidered: 2, devicesConsidered: 4, dispatched: 4, skipped: 0, errors: 0 });
  });

  it('a device moved between two device reads of one tick is probed once, in its new organization (#14572)', async () => {
    const responses = new Map<TableRef, unknown[]>([
      [monitorDefinitions, [makeMonitorRow({ id: 'monitor-0' }), makeMonitorRow({ orgId: null, partnerId: 'partner-1' })]],
      [organizations, [{ id: ORG_ID }, { id: 'org-2' }]],
      [scriptExecutions, []],
      [scripts, [makeScriptRow()]],
    ]);
    // The first monitor reads org-1; the partner-wide one then reads org-2, which now holds the device.
    const deviceReads = [[makeDeviceRow()], [makeDeviceRow({ orgId: 'org-2' })]];
    const get = responses.get.bind(responses);
    responses.get = (table) => (table === devices ? deviceReads.shift() ?? [makeDeviceRow({ orgId: 'org-2' })] : get(table));
    setupDb(responses);

    const result = await processScriptMonitorTick();

    expect(dispatchMock.mock.calls.map(([call]) => call.device.orgId)).toEqual(['org-2']);
    expect(result).toMatchObject({ devicesConsidered: 1, dispatched: 1 });
  });

  it('counts every due device of a monitor whose script is gone as an error', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow(), makeDeviceRow({ id: 'device-2' })]],
        [scriptExecutions, []],
        [scripts, []],
      ]),
    );

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 0, skipped: 0, errors: 2 });
    consoleErrorSpy.mockRestore();
  });

  it('reads and sends nothing while another tick holds the lock, and logs it at debug level only (#14572)', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockDb.execute.mockResolvedValue([{ locked: false }]);

    expect(await processScriptMonitorTick()).toEqual({
      overlapped: true, monitorsConsidered: 0, devicesConsidered: 0, dispatched: 0, skipped: 0, errors: 0,
    });
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    debug.mockRestore();
    warn.mockRestore();
  });

  it('never dispatches when no monitor rows are due for consideration', async () => {
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, []],
        [devices, []],
        [scriptExecutions, []],
        [scripts, []],
      ]),
    );

    const result = await processScriptMonitorTick();

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ overlapped: false, monitorsConsidered: 0, devicesConsidered: 0, dispatched: 0, skipped: 0, errors: 0 });
  });

  it('excludes the hidden quick_support org from a partner-wide script monitor fan-out', async () => {
    neSpy.mockClear();
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow({ orgId: null, partnerId: 'partner-1' })]],
        [organizations, [{ id: ORG_ID }]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );

    await processScriptMonitorTick();

    expect(neSpy).toHaveBeenCalledWith(organizations.type, 'quick_support');
  });

  it('excludes ephemeral (Quick Support) devices from the candidate device query', async () => {
    eqSpy.mockClear();
    setupDb(
      new Map<TableRef, unknown[]>([
        [monitorDefinitions, [makeMonitorRow()]],
        [devices, [makeDeviceRow()]],
        [scriptExecutions, []],
        [scripts, [makeScriptRow()]],
      ]),
    );

    await processScriptMonitorTick();

    expect(eqSpy).toHaveBeenCalledWith(devices.isEphemeral, false);
  });

  it('reads the variables of the due devices\' organizations once for a script that uses them, and none for another', async () => {
    const setup = (content: string) => setupDb(new Map<TableRef, unknown[]>([
      [monitorDefinitions, [makeMonitorRow({ orgId: null, partnerId: 'partner-1' })]],
      [organizations, [{ id: ORG_ID }, { id: 'org-2' }]],
      [devices, [makeDeviceRow(), makeDeviceRow({ id: 'device-2', orgId: 'org-2' })]],
      [scriptExecutions, []],
      [scripts, [makeScriptRow({ content })]],
    ]));

    setup('Test-Url {{var.repo_url}}');
    await processScriptMonitorTick();
    expect(loadVariablesMock.mock.calls.map(([orgIds, opts]) => [orgIds, opts.database])).toEqual([[[ORG_ID, 'org-2'], mockDb]]);
    const scope = await loadVariablesMock.mock.results[0]!.value;
    expect(dispatchMock.mock.calls.map(([call]) => call.variableScope)).toEqual([scope, scope]);

    loadVariablesMock.mockClear();
    setup('exit 0');
    await processScriptMonitorTick();
    expect(loadVariablesMock.mock.calls.map(([orgIds]) => orgIds)).toEqual([[]]);
  });

  describe('a check that fails', () => {
    const VALUE = 'value-of-a-customer';
    let log: ReturnType<typeof vi.spyOn>;
    let ids: { broken: string; sound: string };
    let test = 0;

    beforeEach(() => {
      log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // New ids each time: the log is limited by them, for the life of the process.
      test += 1;
      ids = { broken: `broken-${test}`, sound: `sound-${test}` };
      resolveMonitorsMock.mockResolvedValue({
        kind: 'resolved',
        monitors: Object.values(ids).map((monitorId) => ({
          monitorId, enabled: true, overrides: null, sourcePolicyId: 'policy-1', sourceLevel: 'organization', inheritedFromParent: false,
        })),
      });
    });
    afterEach(() => log.mockRestore());

    const twoMonitors = (order: Array<'broken' | 'sound'>, broken: Record<string, unknown> = {}) =>
      order.map((name) => makeMonitorRow({ id: ids[name], ...(name === 'broken' ? broken : {}) }));
    const setup = (monitors: unknown[]) => setupDb(new Map<TableRef, unknown[]>([
      [monitorDefinitions, monitors],
      [organizations, [{ id: ORG_ID }]],
      [devices, [makeDeviceRow(), makeDeviceRow({ id: 'device-2' })]],
      [scriptExecutions, []],
      [scripts, [makeScriptRow()]],
    ]));
    /** The broken monitor's second device throws; every other dispatch waits for its delivery. */
    function failSecondDevice(delivered: string[], error: Error = new Error(VALUE)) {
      dispatchMock.mockImplementation(async ({ monitorId, device }: { monitorId: string; device: { id: string } }) => {
        if (monitorId === ids.broken && device.id === 'device-2') throw error;
        const commandId = `${monitorId} ${device.id}`;
        return { ok: true, commandId, delivered: false, deliver: async () => { delivered.push(commandId); } };
      });
    }

    it.each([[['broken', 'sound']], [['sound', 'broken']]] as Array<[Array<'broken' | 'sound'>]>)(
      'on one device costs that device its turn: one error, and every other check is sent (%j)',
      async (order) => {
        const delivered: string[] = [];
        failSecondDevice(delivered);
        setup(twoMonitors(order));

        const result = await processScriptMonitorTick();

        expect(delivered.sort()).toEqual([`${ids.broken} ${DEVICE_ID}`, `${ids.sound} ${DEVICE_ID}`, `${ids.sound} device-2`]);
        expect(result).toEqual({ overlapped: false, monitorsConsidered: 2, devicesConsidered: 4, dispatched: 3, skipped: 0, errors: 1 });
      },
    );

    it.each([[['broken', 'sound']], [['sound', 'broken']]] as Array<[Array<'broken' | 'sound'>]>)(
      'before the first device costs the monitor its turn, and no other one (%j)',
      async (order) => {
        setup(twoMonitors(order));
        loadVariablesMock.mockReset().mockImplementation(async () => {
          if (loadVariablesMock.mock.calls.length === order.indexOf('broken') + 1) throw new Error(VALUE);
          return {};
        });

        expect(await processScriptMonitorTick()).toEqual({ overlapped: false, monitorsConsidered: 2, devicesConsidered: 2, dispatched: 2, skipped: 0, errors: 1 });
        expect(dispatchMock.mock.calls.map(([call]) => call.monitorId)).toEqual([ids.sound, ids.sound]);
      },
    );

    it('before the dispatch leaves its organizations to the next monitor', async () => {
      setup(twoMonitors(['broken', 'sound'], { orgId: null, partnerId: 'partner-1' }));
      const select = mockDb.select.getMockImplementation()!;
      let deviceReads = 0;
      mockDb.select.mockImplementation((...args: unknown[]) => {
        const builder = select(...args);
        const from = builder.from;
        builder.from = (table: TableRef) => {
          if (table === devices && ++deviceReads === 1) throw new Error(VALUE);
          return from(table);
        };
        return builder;
      });

      expect(await processScriptMonitorTick()).toMatchObject({ monitorsConsidered: 2, dispatched: 2, errors: 1 });
      expect(dispatchMock.mock.calls.map(([call]) => call.monitorId)).toEqual([ids.sound, ids.sound]);
    });

    it('is written to the log once an hour, with ids and the kind of error only', async () => {
      failSecondDevice([], Object.assign(new Error(`Failed query: insert\nparams: ${VALUE}`), { code: '23503', params: [VALUE] }));
      const tick = async () => { setup(twoMonitors(['broken', 'sound'])); return processScriptMonitorTick(); };

      for (let minute = 0; minute < 60; minute++) {
        expect((await tick()).errors).toBe(1);
        vi.advanceTimersByTime(60_000);
      }
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]).toEqual([
        '[monitorScriptWorker] a script monitor could not be checked',
        { monitorId: ids.broken, deviceId: 'device-2', error: 'Error', code: '23503', at: expect.stringContaining('monitorScriptWorker.test.ts') },
      ]);
      expect(captureMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([log.mock.calls, captureMock.mock.calls, String(captureMock.mock.calls[0]![0])])).not.toContain(VALUE);

      await tick();
      expect(log).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['an override that does not fit', async () => {
        resolveMonitorsMock.mockResolvedValue({
          kind: 'resolved',
          monitors: [{ monitorId: ids.broken, enabled: true, overrides: { intervalMinutes: VALUE }, sourcePolicyId: 'policy-1', sourceLevel: 'device', inheritedFromParent: false }],
        });
        setup(twoMonitors(['broken']));
      }],
      ['a condition that does not fit', async () => setup(twoMonitors(['broken'], { condition: { scriptId: VALUE } }))],
      ['no owner', async () => setup(twoMonitors(['broken'], { orgId: null, partnerId: null }))],
    ])('with %s adds one line in ten ticks, without the value', async (_name, arrange) => {
      for (let i = 0; i < 10; i++) {
        await arrange();
        expect((await processScriptMonitorTick()).errors).toBeGreaterThan(0);
      }
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(log.mock.calls)).not.toContain(VALUE);
    });
  });
});
