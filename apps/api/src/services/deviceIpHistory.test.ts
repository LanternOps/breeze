import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type UpdateRecord = { payload: Record<string, unknown>; condition: any; inSavepoint?: boolean };
type ActiveRow = { id: string; interfaceName: string; ipAddress: string; ipType: string; lastSeen?: Date };

const txState = vi.hoisted(() => ({
  activeRows: [] as ActiveRow[],
  updates: [] as UpdateRecord[],
  inserts: [] as unknown[],
  txOps: [] as string[],
  // The single-statement path taken when a frame changes nothing.
  touchedRows: [] as Array<{ id: string }>,
  activeProbe: [] as Array<{ id: string }>,
  outerUpdates: [] as UpdateRecord[],
  // Rows of this device that are no longer active, oldest deactivation first.
  inactiveRows: [] as Array<{ id: string }>,
  // Depth of withDbTransactionIfHeld (a savepoint when a context is held).
  savepointDepth: 0,
  probeInSavepoint: [] as boolean[],
  failRefresh: null as Error | null,
  // Statements of the single-statement path, and whether each ran in a savepoint.
  outerStatements: [] as Array<{ kind: 'update' | 'select'; inSavepoint: boolean }>,
  // Inactive rows another transaction (retention) deleted after the reuse read.
  goneIds: new Set<string>(),
}));

// Daily new-row budget counters (services/ingestQuota.ts shape).
const quota = vi.hoisted(() => ({ client: null as unknown, counters: new Map<string, number>() }));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => quota.client) }));

function quotaRedis() {
  return {
    mget: vi.fn(async (...keys: string[]) => keys.flat().map((k) => {
      const v = quota.counters.get(k);
      return v === undefined ? null : String(v);
    })),
    multi: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const chain: Record<string, unknown> = {
        incrby: (key: string, by: number) => {
          ops.push(() => {
            const next = (quota.counters.get(key) ?? 0) + by;
            quota.counters.set(key, next);
            return next;
          });
          return chain;
        },
        expire: () => { ops.push(() => 1); return chain; },
        exec: async () => ops.map((op) => [null, op()]),
      };
      return chain;
    }),
  };
}

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((column: unknown, value: unknown) => ({ kind: 'eq', column, value })),
  and: vi.fn((...conditions: unknown[]) => ({ kind: 'and', conditions })),
  or: vi.fn((...conditions: unknown[]) => ({ kind: 'or', conditions })),
  lt: vi.fn((column: unknown, value: unknown) => ({ kind: 'lt', column, value })),
  asc: vi.fn((column: unknown) => ({ kind: 'asc', column })),
  inArray: vi.fn((column: unknown, values: unknown[]) => ({ kind: 'inArray', column, values })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ kind: 'sql', text: strings.join('?'), values })),
}));

vi.mock('../db/schema', () => ({
  deviceIpHistory: {
    id: 'id',
    deviceId: 'deviceId',
    orgId: 'orgId',
    interfaceName: 'interfaceName',
    ipAddress: 'ipAddress',
    ipType: 'ipType',
    assignmentType: 'assignmentType',
    macAddress: 'macAddress',
    subnetMask: 'subnetMask',
    gateway: 'gateway',
    dnsServers: 'dnsServers',
    firstSeen: 'firstSeen',
    lastSeen: 'lastSeen',
    isActive: 'isActive',
    deactivatedAt: 'deactivatedAt',
    updatedAt: 'updatedAt',
  },
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => {
    txState.savepointDepth += 1;
    try {
      return await fn();
    } finally {
      txState.savepointDepth -= 1;
    }
  }),
  db: {
    update: vi.fn(() => ({
      set: vi.fn((payload: Record<string, unknown>) => ({
        where: vi.fn((condition: any) => {
          txState.outerStatements.push({ kind: 'update', inSavepoint: txState.savepointDepth > 0 });
          txState.outerUpdates.push({ payload, condition, inSavepoint: txState.savepointDepth > 0 });
          return {
            returning: vi.fn(async () => {
              if (txState.failRefresh) throw txState.failRefresh;
              return txState.touchedRows;
            }),
          };
        }),
      })),
    })),
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            txState.probeInSavepoint.push(txState.savepointDepth > 0);
            txState.outerStatements.push({ kind: 'select', inSavepoint: txState.savepointDepth > 0 });
            return txState.activeProbe;
          }),
        })),
      })),
    })),
    transaction: vi.fn(async (handler: (tx: any) => Promise<unknown>) => {
      const tx = {
        execute: vi.fn(async () => {
          txState.txOps.push('execute');
          return [];
        }),
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => {
              txState.txOps.push('select');
              return Object.assign(Promise.resolve(txState.activeRows), {
                orderBy: vi.fn(() => ({
                  limit: vi.fn((n: number) => {
                    txState.txOps.push('selectInactive');
                    const rows = txState.inactiveRows.slice(0, n);
                    return Object.assign(Promise.resolve(rows), {
                      for: vi.fn(async (mode: string) => {
                        txState.txOps.push(`lockInactive:${mode}`);
                        return rows;
                      }),
                    });
                  }),
                })),
              });
            }),
          })),
        })),
        update: vi.fn(() => ({
          set: vi.fn((payload: Record<string, unknown>) => ({
            where: vi.fn((condition: any) => {
              txState.txOps.push('update');
              txState.updates.push({ payload, condition });
              const id = condition?.conditions?.find?.((c: any) => c?.kind === 'eq' && c.column === 'id')?.value;
              return Object.assign(Promise.resolve([]), {
                returning: vi.fn(async () => (id && !txState.goneIds.has(id) ? [{ id }] : [])),
              });
            }),
          })),
        })),
        insert: vi.fn(() => ({
          values: vi.fn((values: unknown) => {
            txState.txOps.push('insert');
            txState.inserts.push(values);
            return Promise.resolve([]);
          }),
        })),
      };

      return handler(tx);
    }),
  },
}));

import { db, withDbTransactionIfHeld } from '../db';
import * as ipHistory from './deviceIpHistory';

const { processDeviceIPHistoryUpdate } = ipHistory;
const budgetApi = ipHistory as unknown as {
  IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY: number;
  checkIpHistoryNewRowBudget: (deviceId: string) => Promise<boolean>;
  recordIpHistoryNewRows: (deviceId: string, rows: number) => Promise<void>;
};

/** One report through the same three steps the heartbeat doors take. */
async function report(deviceId: string, update: Parameters<typeof processDeviceIPHistoryUpdate>[2]) {
  const newRowsAllowed = await budgetApi.checkIpHistoryNewRowBudget(deviceId);
  const result = await (processDeviceIPHistoryUpdate as any)(deviceId, 'org-1', update, { newRowsAllowed });
  await budgetApi.recordIpHistoryNewRows(deviceId, result?.insertedRows ?? 0);
  return { newRowsAllowed, insertedRows: result?.insertedRows as number | undefined };
}

function insertedCount(): number {
  return txState.inserts.reduce<number>((n, batch) => n + (batch as unknown[]).length, 0);
}

function resetTxState() {
  txState.activeRows = [];
  txState.updates = [];
  txState.inserts = [];
  txState.txOps = [];
  txState.touchedRows = [];
  txState.activeProbe = [];
  txState.outerUpdates = [];
  txState.inactiveRows = [];
  txState.savepointDepth = 0;
  txState.probeInSavepoint = [];
  txState.failRefresh = null;
  txState.outerStatements = [];
  txState.goneIds = new Set();
  quota.counters.clear();
  quota.client = null;
}

function deactivationUpdate() {
  return txState.updates.find((record) => record.payload?.isActive === false);
}

function deactivatedIds(): string[] {
  const deactivation = deactivationUpdate();
  const inArrayNode = deactivation?.condition?.conditions?.find?.((item: any) => item?.kind === 'inArray');
  return [...(inArrayNode?.values ?? [])].sort();
}

function activeRowLimit(): number {
  const limit = (ipHistory as Record<string, unknown>).DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT;
  expect(typeof limit).toBe('number');
  return limit as number;
}

/** `count` active rows on eth0, row-0 seen longest ago. */
function activeRowsSeenInOrder(count: number): ActiveRow[] {
  const base = Date.parse('2026-01-01T00:00:00Z');
  return Array.from({ length: count }, (_, i) => ({
    id: `row-${i}`,
    interfaceName: 'eth0',
    ipAddress: `10.${Math.floor(i / 250)}.${i % 250}.1`,
    ipType: 'ipv4',
    lastSeen: new Date(base + i * 60_000),
  }));
}

describe('processDeviceIPHistoryUpdate', () => {
  beforeEach(() => {
    resetTxState();
    vi.clearAllMocks();
    // The fixtures' report times are minutes before "now" (reports dated more
    // than a day back are treated as dated now).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-02-20T16:10:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('deactivates removed IP assignments by exact key', async () => {
    txState.activeRows = [
      { id: 'row-1', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' },
      { id: 'row-2', interfaceName: 'eth0', ipAddress: '10.0.0.11', ipType: 'ipv4' },
    ];

    await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
      removedIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }],
      detectedAt: '2026-02-20T16:00:00Z',
    });

    const deactivation = deactivationUpdate();
    expect(deactivation).toBeDefined();

    const inArrayNode = deactivation?.condition?.conditions?.find?.((item: any) => item?.kind === 'inArray');
    expect(inArrayNode?.values).toEqual(['row-1']);
  });

  it('keeps IPv4 and IPv6 assignments independent on the same interface', async () => {
    txState.activeRows = [
      { id: 'row-ipv4', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' },
    ];

    await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
      changedIPs: [{ interfaceName: 'eth0', ipAddress: '2001:db8::10', ipType: 'ipv6', assignmentType: 'static' }],
      detectedAt: '2026-02-20T16:00:00Z',
    });

    expect(deactivationUpdate()).toBeUndefined();
    expect(txState.inserts).toHaveLength(1);

    const insertBatch = txState.inserts[0] as Array<Record<string, unknown>>;
    expect(insertBatch[0]?.ipType).toBe('ipv6');
    expect(insertBatch[0]?.ipAddress).toBe('2001:db8::10');
  });

  it('is idempotent for repeated exact active assignments', async () => {
    txState.activeRows = [
      { id: 'row-1', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' },
    ];

    const payload = {
      changedIPs: [{
        interfaceName: 'eth0',
        ipAddress: '10.0.0.10',
        ipType: 'ipv4',
        assignmentType: 'dhcp',
      }],
      detectedAt: '2026-02-20T16:00:00Z',
    };

    await processDeviceIPHistoryUpdate('dev-1', 'org-1', payload);
    await processDeviceIPHistoryUpdate('dev-1', 'org-1', payload);

    expect(txState.inserts).toHaveLength(0);
    expect(deactivationUpdate()).toBeUndefined();

    const metadataRefreshes = txState.updates.filter((record) => record.payload?.assignmentType === 'dhcp');
    expect(metadataRefreshes.length).toBe(2);
  });

  // #5803: the agent now reports per-adapter resolvers. Removing every
  // resolver arrives as an absent field (Go omitempty) and must clear the
  // stored list rather than keep the stale one.
  it('persists per-adapter dnsServers on insert and clears them when the agent reports none', async () => {
    await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
      changedIPs: [{
        interfaceName: 'Ethernet', ipAddress: '10.0.0.10', ipType: 'ipv4', assignmentType: 'static',
        gateway: '10.0.0.1', dnsServers: ['10.0.0.53', '2001:DB8::53'],
      }],
      detectedAt: '2026-02-20T16:00:00Z',
    });
    const insertBatch = txState.inserts[0] as Array<Record<string, unknown>>;
    expect(insertBatch[0]?.dnsServers).toEqual(['10.0.0.53', '2001:db8::53']);

    resetTxState();
    txState.activeRows = [
      { id: 'row-1', interfaceName: 'Ethernet', ipAddress: '10.0.0.10', ipType: 'ipv4' },
    ];
    await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
      changedIPs: [{
        interfaceName: 'Ethernet', ipAddress: '10.0.0.10', ipType: 'ipv4', assignmentType: 'static', gateway: '10.0.0.1',
      }],
      detectedAt: '2026-02-20T16:05:00Z',
    });
    expect(txState.inserts).toHaveLength(0);
    const refresh = txState.updates.find((record) => record.payload?.gateway === '10.0.0.1');
    expect(refresh?.payload.dnsServers).toEqual([]);
  });

  describe('active rows per device', () => {
    it('sizes the active-row limit above what one report can name', () => {
      // Each of the three lists carries at most 100 entries; current and
      // changed together can name 200 addresses, all of which must fit.
      expect(activeRowLimit()).toBeGreaterThanOrEqual(200);
    });

    it('deactivates the least recently seen rows not in the report when new addresses would pass the limit', async () => {
      const limit = activeRowLimit();
      txState.activeRows = activeRowsSeenInOrder(limit);

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        // row-0 is the oldest but is reported as current: it must stay active.
        currentIPs: [{ interfaceName: 'eth0', ipAddress: txState.activeRows[0]!.ipAddress, ipType: 'ipv4' }],
        changedIPs: [
          { interfaceName: 'wlan0', ipAddress: '192.168.50.2', ipType: 'ipv4' },
          { interfaceName: 'wlan0', ipAddress: '192.168.50.3', ipType: 'ipv4' },
          { interfaceName: 'wlan0', ipAddress: '192.168.50.4', ipType: 'ipv4' },
        ],
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect((txState.inserts[0] as unknown[]).length).toBe(3);
      expect(deactivatedIds()).toEqual(['row-1', 'row-2', 'row-3']);
      expect(deactivationUpdate()?.payload.deactivatedAt).toEqual(new Date('2026-02-20T16:00:00Z'));
    });

    it('brings a device already above the limit back to it', async () => {
      const limit = activeRowLimit();
      txState.activeRows = activeRowsSeenInOrder(limit + 10);

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        changedIPs: [{ interfaceName: 'eth0', ipAddress: txState.activeRows[limit + 5]!.ipAddress, ipType: 'ipv4' }],
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(txState.inserts).toHaveLength(0);
      expect(deactivatedIds()).toEqual(Array.from({ length: 10 }, (_, i) => `row-${i}`).sort());
    });

    it('leaves the active set alone while it is under the limit', async () => {
      txState.activeRows = activeRowsSeenInOrder(5);

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        changedIPs: [{ interfaceName: 'wlan0', ipAddress: '192.168.50.2', ipType: 'ipv4' }],
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(txState.inserts).toHaveLength(1);
      expect(deactivationUpdate()).toBeUndefined();
    });

    it('takes a per-device lock before reading the active set', async () => {
      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        changedIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }],
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(txState.txOps[0]).toBe('execute');
      expect(txState.txOps.indexOf('select')).toBeGreaterThan(0);
    });
  });

  it('never dates a row after the server clock', async () => {
    txState.activeRows = [{ id: 'row-1', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }];
    const before = Date.now();

    await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
      removedIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }],
      changedIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.11', ipType: 'ipv4' }],
      detectedAt: '2099-01-01T00:00:00Z',
    });

    const after = Date.now();
    const deactivatedAt = deactivationUpdate()?.payload.deactivatedAt as Date;
    expect(deactivatedAt.getTime()).toBeLessThanOrEqual(after);
    expect(deactivatedAt.getTime()).toBeGreaterThanOrEqual(before);
    const inserted = (txState.inserts[0] as Array<{ firstSeen: Date }>)[0]!;
    expect(inserted.firstSeen.getTime()).toBeLessThanOrEqual(after);
  });

  describe('a report that changes nothing', () => {
    const current = [
      { interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' },
      { interfaceName: 'eth0', ipAddress: '2001:db8::10', ipType: 'ipv6' },
    ];

    it('refreshes last-seen in one statement and opens no history transaction', async () => {
      txState.touchedRows = [{ id: 'row-1' }, { id: 'row-2' }];

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        currentIPs: current,
        changedIPs: [],
        removedIPs: [],
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(db.transaction).not.toHaveBeenCalled();
      expect(txState.outerUpdates).toHaveLength(1);
      expect(txState.outerUpdates[0]!.payload).toMatchObject({ lastSeen: new Date('2026-02-20T16:00:00Z') });
      expect(JSON.stringify(txState.outerUpdates[0]!.condition)).toContain('"kind":"lt"');
    });

    it('does nothing more when the addresses were seen moments ago', async () => {
      txState.touchedRows = [];
      txState.activeProbe = [{ id: 'row-1' }];

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        currentIPs: current,
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(db.transaction).not.toHaveBeenCalled();
      expect(txState.inserts).toHaveLength(0);
    });

    it('runs the last-seen refresh and the active-row probe inside a savepoint, not on the caller transaction', async () => {
      txState.touchedRows = [];
      txState.activeProbe = [{ id: 'row-1' }];

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        currentIPs: current,
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(txState.outerUpdates).toHaveLength(1);
      expect(txState.outerUpdates[0]!.inSavepoint).toBe(true);
      expect(txState.probeInSavepoint).toEqual([true]);
    });

    it('a failing refresh stops at the savepoint and is reported with its database code', async () => {
      const failure = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      txState.failRefresh = failure;
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        currentIPs: current,
        detectedAt: '2026-02-20T16:00:00Z',
      })).rejects.toBe(failure);

      expect(txState.outerUpdates[0]!.inSavepoint).toBe(true);
      const wrapped = vi.mocked(withDbTransactionIfHeld).mock.results[0];
      expect(wrapped?.type).toBe('return');
      await expect(wrapped!.value).rejects.toBe(failure);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('dbError=57014'), failure);
      errorSpy.mockRestore();
    });

    it('runs its statements inside a savepoint, so a failed refresh cannot abort the caller transaction', async () => {
      txState.touchedRows = [];
      txState.activeProbe = [{ id: 'row-1' }];

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        currentIPs: current,
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(txState.outerStatements.map((s) => s.kind)).toEqual(['update', 'select']);
      for (const statement of txState.outerStatements) {
        expect(statement.inSavepoint).toBe(true);
      }
    });

    it('still seeds a device that has no active rows', async () => {
      txState.touchedRows = [];
      txState.activeProbe = [];

      await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
        currentIPs: current,
        detectedAt: '2026-02-20T16:00:00Z',
      });

      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect((txState.inserts[0] as unknown[]).length).toBe(2);
    });
  });
  describe('new address rows per device per day', () => {
    // An honest agent adds a row only when an address appears that is not
    // already active: a network change. A laptop that roams, sleeps and
    // reconnects its VPN all day changes networks every few minutes at most,
    // with an IPv4 address, a stable and a temporary IPv6 address and a VPN
    // address each time: 300 changes x 4 = 1,200 rows. The budget must sit
    // above that.
    const HONEST_DAILY_MAXIMUM = 1_200;

    function addresses(seq: number, count: number) {
      return Array.from({ length: count }, (_, i) => ({
        interfaceName: `if${seq % 7}`,
        ipAddress: `10.${(seq >> 8) & 255}.${seq & 255}.${i + 1}`,
        ipType: 'ipv4',
      }));
    }

    beforeEach(() => {
      quota.client = quotaRedis();
    });

    it('sizes the daily budget above an honest device and well below what the request limits admit', () => {
      const budget = budgetApi.IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY;
      expect(typeof budget).toBe('number');
      expect(budget).toBeGreaterThan(HONEST_DAILY_MAXIMUM);
      // 120 changing reports a minute x 100 entries is ~17 M rows a day.
      expect(budget).toBeLessThanOrEqual(10_000);
    });

    it('stops creating rows at the budget for a device that keeps changing its reported addresses', async () => {
      const budget = budgetApi.IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY;
      // The device has older history it can overwrite.
      txState.inactiveRows = Array.from({ length: 100 }, (_, i) => ({ id: `old-${i}` }));

      let refused = 0;
      for (let seq = 0; seq < Math.ceil(budget / 100) + 20; seq++) {
        const { newRowsAllowed } = await report('dev-1', { changedIPs: addresses(seq, 100), detectedAt: '2026-02-20T16:00:00Z' });
        if (!newRowsAllowed) refused += 1;
      }

      expect(refused).toBeGreaterThanOrEqual(19);
      // At most one report past the budget.
      expect(insertedCount()).toBeLessThanOrEqual(budget + 100);
    });

    it('never reaches the budget for an honest device that changes networks all day', async () => {
      let refused = 0;
      for (let seq = 0; seq < HONEST_DAILY_MAXIMUM / 4; seq++) {
        txState.activeRows = [];
        const { newRowsAllowed } = await report('dev-1', { changedIPs: addresses(seq, 4), detectedAt: '2026-02-20T16:00:00Z' });
        if (!newRowsAllowed) refused += 1;
      }

      expect(refused).toBe(0);
      expect(insertedCount()).toBe(HONEST_DAILY_MAXIMUM);
    });

    it('at the budget, records new addresses over the oldest inactive rows so the current addresses stay right', async () => {
      txState.activeRows = [{ id: 'row-cur', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }];
      txState.inactiveRows = [{ id: 'old-1' }, { id: 'old-2' }];

      const result = await (processDeviceIPHistoryUpdate as any)('dev-1', 'org-1', {
        currentIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }],
        changedIPs: [
          { interfaceName: 'wlan0', ipAddress: '192.168.1.20', ipType: 'ipv4', assignmentType: 'dhcp' },
          { interfaceName: 'wlan0', ipAddress: '2001:db8::20', ipType: 'ipv6' },
        ],
        detectedAt: '2026-02-20T16:00:00Z',
      }, { newRowsAllowed: false });

      expect(txState.inserts).toHaveLength(0);
      expect(result?.insertedRows).toBe(0);
      const reused = txState.updates.filter((u) => u.payload.isActive === true);
      expect(reused.map((u) => u.payload.ipAddress).sort()).toEqual(['192.168.1.20', '2001:db8::20']);
      for (const u of reused) {
        expect(u.payload).toMatchObject({ deactivatedAt: null, firstSeen: new Date('2026-02-20T16:00:00Z') });
      }
      const reusedIds = reused.map((u) => u.condition?.conditions?.find?.((c: any) => c?.kind === 'eq' && c.column === 'id')?.value).sort();
      expect(reusedIds).toEqual(['old-1', 'old-2']);
    });

    it('locks the inactive rows it reuses, so retention cannot delete one under it', async () => {
      txState.inactiveRows = [{ id: 'old-1' }];

      await (processDeviceIPHistoryUpdate as any)('dev-1', 'org-1', {
        changedIPs: [{ interfaceName: 'wlan0', ipAddress: '192.168.1.20', ipType: 'ipv4' }],
        detectedAt: '2026-02-20T16:00:00Z',
      }, { newRowsAllowed: false });

      expect(txState.txOps).toContain('lockInactive:update');
    });

    it('a reused row deleted before its update is recorded as a new row, not dropped', async () => {
      txState.inactiveRows = [{ id: 'old-1' }, { id: 'old-2' }];
      txState.goneIds = new Set(['old-1']);

      const result = await (processDeviceIPHistoryUpdate as any)('dev-1', 'org-1', {
        changedIPs: [
          { interfaceName: 'wlan0', ipAddress: '192.168.1.20', ipType: 'ipv4' },
          { interfaceName: 'wlan0', ipAddress: '2001:db8::20', ipType: 'ipv6' },
        ],
        detectedAt: '2026-02-20T16:00:00Z',
      }, { newRowsAllowed: false });

      const idOf = (u: UpdateRecord) =>
        u.condition?.conditions?.find?.((c: any) => c?.kind === 'eq' && c.column === 'id')?.value;
      const recorded = [
        ...txState.updates
          .filter((u) => u.payload.isActive === true && !txState.goneIds.has(idOf(u)))
          .map((u) => u.payload.ipAddress),
        ...(txState.inserts as Array<Array<{ ipAddress: string }>>).flat().map((r) => r.ipAddress),
      ].sort();
      expect(recorded).toEqual(['192.168.1.20', '2001:db8::20']);
      expect(result?.insertedRows).toBe(1);
    });

    it('at the budget, still inserts when the device has no inactive row to reuse (its rows stay bounded by the active limit)', async () => {
      txState.inactiveRows = [];

      const result = await (processDeviceIPHistoryUpdate as any)('dev-1', 'org-1', {
        changedIPs: [{ interfaceName: 'wlan0', ipAddress: '192.168.1.20', ipType: 'ipv4' }],
        detectedAt: '2026-02-20T16:00:00Z',
      }, { newRowsAllowed: false });

      expect(insertedCount()).toBe(1);
      expect(result?.insertedRows).toBe(1);
    });

    it('treats an unavailable budget store as no new rows (rows stay bounded, current addresses still recorded)', async () => {
      quota.client = null;
      expect(await budgetApi.checkIpHistoryNewRowBudget('dev-1')).toBe(false);
    });

    it('counts only rows actually inserted against the budget', async () => {
      txState.activeRows = [{ id: 'row-1', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }];

      await report('dev-1', {
        changedIPs: [
          { interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4', assignmentType: 'static' },
          { interfaceName: 'eth0', ipAddress: '10.0.0.11', ipType: 'ipv4' },
        ],
        detectedAt: '2026-02-20T16:00:00Z',
      });

      const day = new Date().toISOString().slice(0, 10);
      expect(quota.counters.get(`ingest_quota:ip_history_new_rows:rows:device:dev-1:${day}`)).toBe(1);
    });
  });

  it('never dates a row more than a day before the server clock', async () => {
    txState.activeRows = [{ id: 'row-1', interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }];
    const before = Date.now();

    await processDeviceIPHistoryUpdate('dev-1', 'org-1', {
      removedIPs: [{ interfaceName: 'eth0', ipAddress: '10.0.0.10', ipType: 'ipv4' }],
      detectedAt: '2001-01-01T00:00:00Z',
    });

    const deactivatedAt = deactivationUpdate()?.payload.deactivatedAt as Date;
    expect(deactivatedAt.getTime()).toBeGreaterThanOrEqual(before - 24 * 60 * 60 * 1000);
  });
});
