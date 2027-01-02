import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// Verify upsertAgentWarranty maps agent-reported coverage kind to the right
// persisted status / is_subscription flag without a live DB (#1320).
const insertMock = vi.fn();
const selectMock = vi.fn();
const updateMock = vi.fn();

vi.mock('../db', () => ({
  db: {
    insert: (...args: unknown[]) => insertMock(...args),
    // An unqueued read (the pre-write status read, #10804) finds no row.
    select: (...args: unknown[]) => selectMock(...args)
      ?? { from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) },
    update: (...args: unknown[]) => updateMock(...args),
  },
}));

vi.mock('../db/schema', () => ({
  deviceWarranty: {
    deviceId: 'deviceWarranty.deviceId',
    dataSource: 'deviceWarranty.dataSource',
    warrantyEndDate: 'deviceWarranty.warrantyEndDate',
  },
  deviceHardware: {
    deviceId: 'deviceHardware.deviceId',
    serialNumber: 'deviceHardware.serialNumber',
    manufacturer: 'deviceHardware.manufacturer',
    model: 'deviceHardware.model',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    isEphemeral: 'devices.isEphemeral',
    isVirtual: 'devices.isVirtual',
    purchaseDateSource: 'devices.purchaseDateSource',
  },
  manualAssets: {
    id: 'manualAssets.id',
    purchaseDateSource: 'manualAssets.purchaseDateSource',
  },
}));

const providerMock = vi.fn();
vi.mock('./warrantyProviders', () => ({
  getProviderForManufacturer: (...args: unknown[]) => providerMock(...args),
  normalizeManufacturer: (m: string) => m.toLowerCase(),
}));

const evaluateWarrantyAlertsMock = vi.fn().mockResolvedValue(null);
vi.mock('./warrantyAlertEvaluator', () => ({
  evaluateWarrantyAlerts: (...args: unknown[]) => evaluateWarrantyAlertsMock(...args),
}));

vi.mock('../jobs/deviceGroupJobs', () => ({ requestDeviceGroupReevaluationAfterCommit: vi.fn() }));

import { syncWarrantyForDevice, syncWarrantyForSubject, upsertAgentWarranty } from './warrantySync';
import { requestDeviceGroupReevaluationAfterCommit } from '../jobs/deviceGroupJobs';

const DEVICE_ID = '44444444-4444-4444-4444-444444444444';
const ORG_ID = '11111111-1111-1111-1111-111111111111';

/** Capture the values passed to db.insert().values(...).onConflictDoUpdate(...). */
function captureUpsert() {
  const onConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
  const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
  insertMock.mockReturnValue({ values });
  return { values, onConflictDoUpdate };
}

/** Capture db.update(table).set(...).where(...). */
function captureUpdate() {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = vi.fn().mockReturnValue({ where });
  updateMock.mockReturnValue({ set });
  return { set, where };
}

function inDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

/** Compile a captured drizzle `where(...)` condition (SQL text + bound
 *  params) so a test can assert on the actual guard, not just that `where`
 *  was called. The mocked schema (above) binds column refs as plain strings,
 *  so `sql`${col} IS DISTINCT FROM 'manual'`` compiles the column reference
 *  itself into `params`, while the operator and literal ride in `sql`. */
function compileWhere(condition: unknown): { sql: string; params: unknown[] } {
  const dialect = new PgDialect();
  return dialect.sqlToQuery(condition as Parameters<PgDialect['sqlToQuery']>[0]);
}

describe('upsertAgentWarranty coverage-kind mapping', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records an active subscription as subscription_active + is_subscription=true', async () => {
    const { values, onConflictDoUpdate } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_plist',
      manufacturer: 'Apple',
      serialNumber: 'ABC123',
      coverageEndDate: inDays(28), // rolling renewal date, would otherwise read "expiring"
      coverageStartDate: inDays(-100),
      coverageType: 'AppleCare+',
      coverageKind: 'subscription',
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'subscription_active', isSubscription: true })
    );
    // onConflictDoUpdate carries the same status/flag
    expect(onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ set: expect.objectContaining({ status: 'subscription_active', isSubscription: true }) })
    );
  });

  it('records fixed-term coverage with a computed status + is_subscription=false', async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_plist',
      manufacturer: 'Apple',
      serialNumber: 'XYZ789',
      coverageEndDate: inDays(400), // well in the future ⇒ active
      coverageStartDate: inDays(-100),
      coverageType: 'Limited Warranty',
      coverageKind: 'fixed',
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'active', isSubscription: false })
    );
  });

  it('defaults to fixed-term behavior when no coverage kind is reported (back-compat)', async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_plist',
      manufacturer: 'Apple',
      serialNumber: 'XYZ789',
      coverageEndDate: inDays(10), // within warn window ⇒ expiring
      coverageStartDate: inDays(-100),
      coverageType: 'Limited Warranty',
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'expiring', isSubscription: false })
    );
  });

  it("treats an empty-string coverage kind as fixed-term (the value the agent actually sends for unclassified labels)", async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_plist',
      manufacturer: 'Apple',
      serialNumber: 'XYZ789',
      coverageEndDate: inDays(10), // within warn window ⇒ expiring
      coverageStartDate: inDays(-100),
      coverageType: 'Limited Warranty',
      coverageKind: '', // timestamp-only / labelless / localized / plist fallback
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'expiring', isSubscription: false })
    );
  });
});

describe('syncWarrantyForDevice — virtual machine exclusion (#3201)', () => {
  // Reuses the file-level insertMock/db mock; adds a select chain, since the
  // sync path reads hardware then the device row before touching a provider.
  function queueReads(...results: unknown[][]) {
    const queue = [...results];
    selectMock.mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(queue.shift() ?? []) }) }),
    }));
  }

  const VM_HARDWARE = [{
    serialNumber: 'VMware-42 0f 1a',
    manufacturer: 'VMware, Inc.',
    model: 'VMware Virtual Platform',
  }];
  const PHYSICAL_HARDWARE = [{
    serialNumber: 'ABC1234',
    manufacturer: 'Dell Inc.',
    model: 'Latitude 7420',
  }];

  beforeEach(() => {
    selectMock.mockReset();
    providerMock.mockReset();
    providerMock.mockReturnValue(undefined);
    insertMock.mockReturnValue({
      values: () => ({ onConflictDoUpdate: () => Promise.resolve(undefined) }),
    });
  });

  it('never consults a vendor provider for a virtual machine', async () => {
    queueReads(VM_HARDWARE, [{ orgId: ORG_ID, isEphemeral: false, isVirtual: true }]);
    await syncWarrantyForDevice(DEVICE_ID);
    expect(providerMock).not.toHaveBeenCalled();
  });

  it('still consults a provider for a physical device', async () => {
    queueReads(PHYSICAL_HARDWARE, [{ orgId: ORG_ID, isEphemeral: false, isVirtual: false }]);
    await syncWarrantyForDevice(DEVICE_ID);
    expect(providerMock).toHaveBeenCalledWith('Dell Inc.');
  });

  it('still excludes ephemeral Quick Support devices', async () => {
    queueReads(PHYSICAL_HARDWARE, [{ orgId: ORG_ID, isEphemeral: true, isVirtual: false }]);
    await syncWarrantyForDevice(DEVICE_ID);
    expect(providerMock).not.toHaveBeenCalled();
  });

  it('force: an explicit user refresh DOES sync a virtual machine', async () => {
    queueReads(VM_HARDWARE, [{ orgId: ORG_ID, isEphemeral: false, isVirtual: true }]);
    await syncWarrantyForDevice(DEVICE_ID, { force: true });
    expect(providerMock).toHaveBeenCalledWith('VMware, Inc.');
  });

  it('force does NOT bypass the ephemeral skip — that is an ownership rule', async () => {
    queueReads(PHYSICAL_HARDWARE, [{ orgId: ORG_ID, isEphemeral: true, isVirtual: false }]);
    await syncWarrantyForDevice(DEVICE_ID, { force: true });
    expect(providerMock).not.toHaveBeenCalled();
  });
});

describe('vendor ship date → purchase date (Hardware Lifecycle)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('writes a vendor-sourced purchase date on the device when the lookup reports a ship date', async () => {
    captureUpsert();
    const { set, where } = captureUpdate();
    providerMock.mockReturnValue({
      lookup: vi.fn().mockResolvedValue(new Map([['SN1', {
        found: true, entitlements: [], warrantyStartDate: '2024-01-10', warrantyEndDate: inDays(400), shipDate: '2024-01-05',
      }]])),
    });

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: { kind: 'device', deviceId: DEVICE_ID } });

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ purchaseDate: '2024-01-05', purchaseDateSource: 'vendor' }));

    // The manual-value guard: a caller-typed purchase date must never be
    // silently overwritten by a vendor ship date. Deleting the guard from
    // the source's `where(...)` must fail this assertion, not just the
    // `set` shape above.
    expect(where).toHaveBeenCalledTimes(1);
    const compiled = compileWhere(where.mock.calls[0]![0]);
    expect(compiled.sql).toContain("IS DISTINCT FROM 'manual'");
    expect(compiled.params).toContain('devices.purchaseDateSource');
    expect(compiled.params).toContain(DEVICE_ID);
  });

  it('does not touch the purchase date when the vendor reports none', async () => {
    captureUpsert();
    captureUpdate();
    providerMock.mockReturnValue({
      lookup: vi.fn().mockResolvedValue(new Map([['SN1', {
        found: true, entitlements: [], warrantyStartDate: '2024-01-10', warrantyEndDate: inDays(400),
      }]])),
    });

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: { kind: 'device', deviceId: DEVICE_ID } });

    expect(updateMock).not.toHaveBeenCalled();
  });

  it('targets the manual asset row for a manual-asset subject', async () => {
    captureUpsert();
    const { set, where } = captureUpdate();
    providerMock.mockReturnValue({
      lookup: vi.fn().mockResolvedValue(new Map([['SN2', {
        found: true, entitlements: [], warrantyStartDate: null, warrantyEndDate: inDays(100), shipDate: '2023-06-01',
      }]])),
    });

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Lenovo', serialNumber: 'SN2', subject: { kind: 'manualAsset', manualAssetId: 'ma-1' } });

    expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'manualAssets.id' }));
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ purchaseDate: '2023-06-01', purchaseDateSource: 'vendor' }));

    expect(where).toHaveBeenCalledTimes(1);
    const compiled = compileWhere(where.mock.calls[0]![0]);
    expect(compiled.sql).toContain("IS DISTINCT FROM 'manual'");
    expect(compiled.params).toContain('manualAssets.purchaseDateSource');
    expect(compiled.params).toContain('ma-1');
  });
});

describe('upsertAgentWarranty entitlement provider (#5511 W01, defect 1)', () => {
  beforeEach(() => vi.clearAllMocks());

  it("labels an HP CMSL entitlement 'hp', not 'apple'", async () => {
    const { values, onConflictDoUpdate } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_cmsl',
      manufacturer: 'HP',
      serialNumber: 'HP-SERIAL-1',
      coverageEndDate: inDays(400),
      coverageStartDate: inDays(-100),
      coverageType: 'HP 3y Next Business Day Onsite',
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        entitlements: [expect.objectContaining({ provider: 'hp' })],
      }),
    );
    // The UPDATE arm carries the same value — a fix applied to only one of the
    // two would mislabel every row after the first report.
    expect(onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: expect.objectContaining({
          entitlements: [expect.objectContaining({ provider: 'hp' })],
        }),
      }),
    );
  });

  it("still labels a macOS plist entitlement 'apple'", async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_plist',
      manufacturer: 'Apple',
      serialNumber: 'APPLE-SERIAL-1',
      coverageEndDate: inDays(400),
      coverageStartDate: inDays(-100),
      coverageType: 'AppleCare+',
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        entitlements: [expect.objectContaining({ provider: 'apple' })],
      }),
    );
  });

  it('synthesises no entitlement at all when the vendor cannot be attributed', async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_future',
      manufacturer: 'Acme Whitebox',
      serialNumber: 'ACME-1',
      coverageEndDate: inDays(400),
      coverageStartDate: inDays(-100),
      coverageType: 'Some coverage',
    });

    // A mislabelled entitlement is worse than a missing one: everything
    // downstream reads entitlements[].provider as ground truth.
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ entitlements: [] }));
  });
});

describe('upsertAgentWarranty entitlements array (#5511 W01, D10)', () => {
  beforeEach(() => vi.clearAllMocks());

  it("stores every reported entitlement, each stamped with the derived provider", async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_cmsl',
      manufacturer: 'HP',
      serialNumber: 'HP-SERIAL-1',
      coverageStartDate: '2024-03-01',
      coverageEndDate: '2027-02-28',
      coverageType: 'HP 3y Next Business Day Onsite',
      entitlements: [
        { serviceLevelDescription: 'HP 3y NBD Onsite', entitlementType: 'Hardware Support', startDate: '2024-03-01', endDate: '2027-02-28' },
        { serviceLevelDescription: 'HP Pickup and Return', entitlementType: 'Hardware Support', startDate: '2024-03-01', endDate: '2026-02-28' },
      ],
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        entitlements: [
          { provider: 'hp', serviceLevelDescription: 'HP 3y NBD Onsite', entitlementType: 'Hardware Support', startDate: '2024-03-01', endDate: '2027-02-28' },
          { provider: 'hp', serviceLevelDescription: 'HP Pickup and Return', entitlementType: 'Hardware Support', startDate: '2024-03-01', endDate: '2026-02-28' },
        ],
      }),
    );
  });

  it('preserves HP dates rather than re-deriving them from the coverage window', async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_cmsl',
      manufacturer: 'HP',
      serialNumber: 'HP-SERIAL-2',
      coverageStartDate: '2024-03-01',
      coverageEndDate: '2027-02-28',
      coverageType: 'HP 3y Next Business Day Onsite',
      entitlements: [{ entitlementType: 'Battery', startDate: '2024-03-01', endDate: '2025-03-01' }],
    });

    const written = values.mock.calls[0]![0] as { entitlements: Array<{ endDate: string }> };
    expect(written.entitlements[0]!.endDate).toBe('2025-03-01');
  });

  it('re-slices to the bound so a non-HTTP caller cannot bypass the schema', async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_cmsl',
      manufacturer: 'HP',
      serialNumber: 'HP-SERIAL-3',
      coverageStartDate: '2024-03-01',
      coverageEndDate: '2027-02-28',
      coverageType: 'x',
      entitlements: Array.from({ length: 40 }, (_, i) => ({ entitlementType: `e${i}` })),
    });

    const written = values.mock.calls[0]![0] as { entitlements: unknown[] };
    expect(written.entitlements).toHaveLength(25);
  });

  it('falls back to the single synthesised window when the collector reports none', async () => {
    const { values } = captureUpsert();

    await upsertAgentWarranty(DEVICE_ID, ORG_ID, {
      source: 'agent_plist',
      manufacturer: 'Apple',
      serialNumber: 'APPLE-1',
      coverageStartDate: '2024-01-01',
      coverageEndDate: '2027-01-01',
      coverageType: 'AppleCare+',
      entitlements: null,
    });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        entitlements: [expect.objectContaining({ provider: 'apple', entitlementType: 'AppleCare+' })],
      }),
    );
  });
});

describe('server upsert never overwrites an agent-owned row (#5511 W01 review: TOCTOU)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('guards the device-subject write in SQL, NULL-safe, with both agent sources', async () => {
    const { onConflictDoUpdate } = captureUpsert();
    providerMock.mockReturnValue({
      lookup: vi.fn().mockResolvedValue(new Map([['SN1', {
        found: true, entitlements: [], warrantyStartDate: '2024-01-10', warrantyEndDate: inDays(400),
      }]])),
    });

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: { kind: 'device', deviceId: DEVICE_ID } });

    const setWhere = onConflictDoUpdate.mock.calls[0]![0].setWhere;
    expect(setWhere).toBeDefined();
    const compiled = compileWhere(setWhere);
    expect(compiled.sql).toContain('is null');
    expect(compiled.sql).toContain('not in');
    expect(compiled.params).toEqual(expect.arrayContaining(['agent_plist', 'agent_cmsl']));
  });
});

describe('a sync with nothing better never erases imported or agent data (#9862)', () => {
  /** Queue the advisory `device_warranty` read(s) syncWarrantyForSubject issues. */
  function queueReads(...results: unknown[][]) {
    const queue = [...results];
    selectMock.mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(queue.shift() ?? []) }) }),
    }));
  }

  const DEVICE = { kind: 'device' as const, deviceId: DEVICE_ID };
  const IMPORTED = [{ dataSource: 'import' }];

  function vendorAnswers(result: Record<string, unknown>) {
    providerMock.mockReturnValue({ lookup: vi.fn().mockResolvedValue(new Map([['SN1', result]])) });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    providerMock.mockReset();
  });

  it('no provider: keeps an imported row — no upsert, dates untouched, lastSyncAt not stamped', async () => {
    providerMock.mockReturnValue(null);
    queueReads(IMPORTED);
    captureUpsert();
    const { set, where } = captureUpdate();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Acme', serialNumber: 'SN1', subject: DEVICE });

    expect(insertMock).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
    // The bookkeeping UPDATE is scoped to this one device's row.
    expect(where).toHaveBeenCalledTimes(1);
    const target = compileWhere(where.mock.calls[0]![0]);
    expect(target.params).toEqual(['deviceWarranty.deviceId', DEVICE_ID]);
    const patch = set.mock.calls[0]![0] as Record<string, unknown>;
    expect(patch).toMatchObject({ lastSyncError: null });
    expect(patch.nextSyncAt).toBeInstanceOf(Date);
    // Nothing was fetched: the card polls lastSyncAt to detect a completed lookup.
    expect(patch).not.toHaveProperty('lastSyncAt');
    for (const key of ['warrantyStartDate', 'warrantyEndDate', 'status', 'dataSource', 'entitlements']) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it('no provider and no row: still records an unknown provider row (unchanged)', async () => {
    providerMock.mockReturnValue(null);
    queueReads([]);
    const { values } = captureUpsert();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Acme', serialNumber: 'SN1', subject: DEVICE });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'unknown', dataSource: 'provider' }));
  });

  it('vendor miss: keeps an imported row and stamps the check', async () => {
    vendorAnswers({ found: false, entitlements: [], warrantyStartDate: null, warrantyEndDate: null });
    queueReads(IMPORTED);
    captureUpsert();
    const { set } = captureUpdate();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(insertMock).not.toHaveBeenCalled();
    const patch = set.mock.calls[0]![0] as Record<string, unknown>;
    expect(patch).toMatchObject({ lastSyncError: null });
    expect(patch.lastSyncAt).toBeInstanceOf(Date);
    expect(patch).not.toHaveProperty('warrantyEndDate');
    expect(patch).not.toHaveProperty('dataSource');
  });

  it('vendor miss on an agent-owned row: keeps it and stamps the check (was a silent no-op before)', async () => {
    vendorAnswers({ found: false, entitlements: [], warrantyStartDate: null, warrantyEndDate: null });
    queueReads([{ dataSource: 'agent_plist' }]);
    captureUpsert();
    const { set } = captureUpdate();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(insertMock).not.toHaveBeenCalled();
    const patch = set.mock.calls[0]![0] as Record<string, unknown>;
    expect(patch.lastSyncAt).toBeInstanceOf(Date);
    for (const key of ['warrantyStartDate', 'warrantyEndDate', 'status', 'dataSource', 'entitlements']) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it('vendor lookup error: keeps an imported row and records the error', async () => {
    providerMock.mockReturnValue({ lookup: vi.fn().mockRejectedValue(new Error('vendor 503')) });
    queueReads(IMPORTED);
    captureUpsert();
    const { set } = captureUpdate();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });
    errSpy.mockRestore();

    expect(insertMock).not.toHaveBeenCalled();
    const patch = set.mock.calls[0]![0] as Record<string, unknown>;
    expect(patch).toMatchObject({ lastSyncError: 'vendor 503' });
    expect(patch.lastSyncAt).toBeInstanceOf(Date);
    expect(Number(patch.nextSyncAt) - Number(patch.lastSyncAt)).toBe(86_400_000);
    expect(patch).not.toHaveProperty('warrantyEndDate');
  });

  const VENDOR_BASE = {
    provider: 'dell', serviceLevelDescription: 'Basic Hardware Service', entitlementType: 'INITIAL',
    startDate: '2023-03-31', endDate: '2026-03-31',
  };

  it('vendor hit ending EARLIER than an import: keeps the import, records the vendor answer', async () => {
    // An MSP imported an extended Care Pack to 2028; the OEM API only knows
    // the base warranty to 2026. The vendor answer must not shorten coverage.
    vendorAnswers({ found: true, entitlements: [VENDOR_BASE], warrantyStartDate: '2023-03-31', warrantyEndDate: '2026-03-31' });
    queueReads([{ dataSource: 'import', warrantyEndDate: '2028-06-30' }]);
    captureUpsert();
    const { set, where } = captureUpdate();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(insertMock).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
    const patch = set.mock.calls[0]![0] as Record<string, unknown>;
    // The vendor's own entitlements are recorded beside the imported dates,
    // so the card can say the vendor reports an earlier end.
    expect(patch).toMatchObject({ entitlements: [VENDOR_BASE], lastSyncError: null });
    expect(patch.lastSyncAt).toBeInstanceOf(Date);
    for (const key of ['warrantyStartDate', 'warrantyEndDate', 'status', 'dataSource']) {
      expect(patch).not.toHaveProperty(key);
    }
    // Scoped to this device, and only while the row is still the import it read.
    const target = compileWhere(where.mock.calls[0]![0]);
    expect(target.params).toEqual(expect.arrayContaining(['deviceWarranty.deviceId', DEVICE_ID, 'deviceWarranty.dataSource', 'import']));
    // Alerts run against the row, which still holds the imported (effective) end date.
    expect(evaluateWarrantyAlertsMock).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('vendor hit with NO end date over an import: keeps the import', async () => {
    vendorAnswers({ found: true, entitlements: [], warrantyStartDate: null, warrantyEndDate: null });
    queueReads([{ dataSource: 'import', warrantyEndDate: '2028-06-30' }]);
    captureUpsert();
    captureUpdate();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(insertMock).not.toHaveBeenCalled();
  });

  it('vendor hit ending LATER than an import: the vendor wins', async () => {
    vendorAnswers({ found: true, entitlements: [], warrantyStartDate: '2024-01-10', warrantyEndDate: '2030-01-31' });
    queueReads([{ dataSource: 'import', warrantyEndDate: '2028-06-30' }]);
    const { values, onConflictDoUpdate } = captureUpsert();
    const { set } = captureUpdate();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(set).not.toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      status: 'active', dataSource: 'provider', warrantyEndDate: '2030-01-31',
    }));
    // The SQL guard repeats the rule: a non-vendor row is only replaced while
    // its end date is NULL or not after the vendor's.
    const compiled = compileWhere(onConflictDoUpdate.mock.calls[0]![0].setWhere);
    expect(compiled.params).toEqual(expect.arrayContaining(['deviceWarranty.warrantyEndDate', '2030-01-31']));
    expect(compiled.sql).toContain('<=');
  });

  it('vendor hit ending on the SAME day as an import: the vendor wins (nothing is lost)', async () => {
    vendorAnswers({ found: true, entitlements: [], warrantyStartDate: '2024-01-10', warrantyEndDate: '2028-06-30' });
    queueReads([{ dataSource: 'import', warrantyEndDate: '2028-06-30' }]);
    const { values } = captureUpsert();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ dataSource: 'provider', warrantyEndDate: '2028-06-30' }));
  });

  it('vendor hit ending earlier than a PROVIDER row: the vendor still wins (it is correcting itself)', async () => {
    vendorAnswers({ found: true, entitlements: [], warrantyStartDate: '2023-03-31', warrantyEndDate: '2026-03-31' });
    queueReads([{ dataSource: 'provider', warrantyEndDate: '2028-06-30' }]);
    const { values } = captureUpsert();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ dataSource: 'provider', warrantyEndDate: '2026-03-31' }));
  });

  it('vendor miss with no stored row: the unknown upsert is guarded in SQL against a non-vendor row landing first', async () => {
    vendorAnswers({ found: false, entitlements: [], warrantyStartDate: null, warrantyEndDate: null });
    queueReads([]);
    const { onConflictDoUpdate } = captureUpsert();

    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: DEVICE });

    const compiled = compileWhere(onConflictDoUpdate.mock.calls[0]![0].setWhere);
    expect(compiled.sql).toContain('is null');
    expect(compiled.params).toEqual(expect.arrayContaining(['deviceWarranty.dataSource', 'provider']));
    expect(compiled.params).not.toContain('agent_plist');
  });
});

describe('a status change re-evaluates warranty.status dynamic groups (#10804)', () => {
  const reevaluate = vi.mocked(requestDeviceGroupReevaluationAfterCommit);

  function storedStatus(status: string | null) {
    selectMock.mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(status ? [{ status }] : []) }) }),
    }));
  }

  const agentReport = (coverageEndDate: string) => ({
    source: 'agent_plist',
    manufacturer: 'Apple',
    serialNumber: 'SN1',
    coverageEndDate,
    coverageStartDate: inDays(-400),
    coverageType: 'Limited Warranty',
    coverageKind: 'fixed' as const,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    providerMock.mockReset();
    captureUpsert();
  });

  it('agent report: expiring → expired requests a warranty.status re-evaluation', async () => {
    storedStatus('expiring');
    await upsertAgentWarranty(DEVICE_ID, ORG_ID, agentReport(inDays(-1)));

    expect(reevaluate).toHaveBeenCalledTimes(1);
    expect(reevaluate).toHaveBeenCalledWith({
      deviceId: DEVICE_ID,
      orgId: ORG_ID,
      eventType: 'device.updated',
      changedFields: ['warranty.status'],
      reason: 'warranty_status_change',
    });
  });

  it('agent report: an unchanged status enqueues nothing', async () => {
    storedStatus('active');
    await upsertAgentWarranty(DEVICE_ID, ORG_ID, agentReport(inDays(400)));
    expect(reevaluate).not.toHaveBeenCalled();
  });

  it('vendor sync: a new row only re-evaluates when its status is not unknown', async () => {
    storedStatus(null);
    providerMock.mockReturnValue(null);
    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Acme', serialNumber: 'SN1', subject: { kind: 'device', deviceId: DEVICE_ID } });
    // A missing row already reads as unknown in the filter.
    expect(reevaluate).not.toHaveBeenCalled();

    providerMock.mockReturnValue({
      lookup: vi.fn().mockResolvedValue(new Map([['SN1', {
        found: true, entitlements: [], warrantyStartDate: null, warrantyEndDate: inDays(30),
      }]])),
    });
    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: { kind: 'device', deviceId: DEVICE_ID } });
    expect(reevaluate).toHaveBeenCalledTimes(1);
    expect(reevaluate).toHaveBeenCalledWith(expect.objectContaining({ deviceId: DEVICE_ID, changedFields: ['warranty.status'] }));
  });

  it('vendor sync: a manual asset never requests device group re-evaluation', async () => {
    providerMock.mockReturnValue({
      lookup: vi.fn().mockResolvedValue(new Map([['SN1', {
        found: true, entitlements: [], warrantyStartDate: null, warrantyEndDate: inDays(-5),
      }]])),
    });
    await syncWarrantyForSubject({ orgId: ORG_ID, manufacturer: 'Dell', serialNumber: 'SN1', subject: { kind: 'manualAsset', manualAssetId: 'ma-1' } });
    expect(reevaluate).not.toHaveBeenCalled();
  });
});

describe('a failed vendor lookup keeps the coverage already on record', () => {
  // A vendor outage or a rejected credential says nothing about the device's
  // warranty. Overwriting the stored dates with "unknown" turned one expired
  // OAuth secret into a fleet-wide loss of warranty data until each row's next
  // weekly sync.
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    providerMock.mockReset();
    selectMock.mockImplementation(() => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ dataSource: 'provider', status: 'expired' }]) }) }),
    }));
  });
  const subject = {
    orgId: ORG_ID,
    manufacturer: 'Dell Inc.',
    serialNumber: 'ABC1234',
    subject: { kind: 'device' as const, deviceId: DEVICE_ID },
  };
  it.each([
    ['the lookup throws', 'Dell OAuth failed: 401 Unauthorized', () => Promise.reject(new Error('Dell OAuth failed: 401 Unauthorized'))],
    ['the thrown error has no message', '', () => Promise.reject(new Error())],
    ['the lookup returns a per-serial error', 'Dell API 503: unavailable', () => Promise.resolve(new Map([['ABC1234', {
      found: false, entitlements: [], warrantyStartDate: null, warrantyEndDate: null,
      error: 'Dell API 503: unavailable',
    }]]))],
  ])('when %s', async (_name, error, lookup) => {
    providerMock.mockReturnValue({ lookup });
    const { values, onConflictDoUpdate } = captureUpsert();
    await syncWarrantyForSubject(subject);
    const set = onConflictDoUpdate.mock.calls[0]![0].set as Record<string, unknown>;
    // Only bookkeeping changes on a conflict. A first failure inserts unknown.
    expect(set).toEqual({
      lastSyncAt: expect.any(Date), lastSyncError: error,
      nextSyncAt: expect.any(Date), updatedAt: expect.any(Date),
    });
    expect(Number(set.nextSyncAt) - Number(set.lastSyncAt)).toBe(86_400_000);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: DEVICE_ID, orgId: ORG_ID, status: 'unknown', lastSyncError: set.lastSyncError, nextSyncAt: set.nextSyncAt,
    }));
    expect(requestDeviceGroupReevaluationAfterCommit).not.toHaveBeenCalled();
  });

  it('an explicit vendor miss still clears provider coverage and triggers group reconciliation', async () => {
    providerMock.mockReturnValue({
      lookup: async () => new Map([['ABC1234', {
        found: false, entitlements: [], warrantyStartDate: null, warrantyEndDate: null,
      }]]),
    });
    const { onConflictDoUpdate } = captureUpsert();
    await syncWarrantyForSubject(subject);
    const set = onConflictDoUpdate.mock.calls[0]![0].set;
    expect(set).toMatchObject({ status: 'unknown', warrantyEndDate: null, entitlements: [], lastSyncError: null });
    expect(Number(set.nextSyncAt) - Number(set.lastSyncAt)).toBe(7 * 86_400_000);
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledTimes(1);
  });

  it('still overwrites coverage when the vendor answers', async () => {
    providerMock.mockReturnValue({
      lookup: () => Promise.resolve(new Map([['ABC1234', {
        found: true, entitlements: [], warrantyStartDate: '2024-01-01', warrantyEndDate: inDays(400),
      }]])),
    });
    const { onConflictDoUpdate } = captureUpsert();
    captureUpdate();
    await syncWarrantyForSubject(subject);
    const set = onConflictDoUpdate.mock.calls[0]![0].set as Record<string, unknown>;
    expect(set).toMatchObject({ status: 'active', warrantyStartDate: '2024-01-01', lastSyncError: null });
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: DEVICE_ID, orgId: ORG_ID, changedFields: ['warranty.status'],
    }));
  });
});
