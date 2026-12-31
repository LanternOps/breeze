import { beforeEach, describe, expect, it, vi } from 'vitest';

// Capture the upsert arguments without touching a real pool.
type Row = Record<string, unknown>;

const insertedValues: Row[] = [];
const conflictSets: Row[] = [];
/** The device's stored report as the fake fact read below sees it, and what each announcement named. */
const stored = vi.hoisted(() => ({ row: undefined as Record<string, unknown> | undefined }));
const announce = vi.hoisted(() => vi.fn());

vi.mock('../../db', () => ({
  db: {
    insert: () => ({
      values: (v: Row) => {
        insertedValues.push(v);
        return {
          onConflictDoUpdate: async (arg: { set: Row }) => {
            conflictSets.push(arg.set);
            stored.row = arg.set;
          }
        };
      }
    }),
    select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) })
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn())
}));

vi.mock('../../jobs/deviceGroupJobs', async (original) => ({
  ...await original<typeof import('../../jobs/deviceGroupJobs')>(),
  requestDeviceGroupReevaluationAfterCommit: announce
}));

// The real read is one SQL statement (deviceFactValues.integration.test.ts). This
// one gives a few facts of the row the upsert stored last, so what is announced
// depends on the write running between the two reads.
vi.mock('../../services/deviceFacts/changes', async (original) => ({
  ...await original<typeof import('../../services/deviceFacts/changes')>(),
  readFactValues: async (_projection: unknown, names: readonly string[]) => {
    const row = stored.row;
    const volumes = (row?.encryptionDetails as { volumes?: Array<{ protected: boolean }> } | null | undefined)?.volumes;
    const known: Record<string, unknown> = {
      reported: Boolean(row),
      recoveryKeyEscrowed: false,
      provider: row?.provider ?? null,
      realTimeProtection: row?.realTimeProtection ?? null,
      firewallEnabled: row?.firewallEnabled ?? null,
      threatsDetected: row?.threatCount ?? null,
      encryptionStatus: volumes ? (volumes.every((v) => v.protected) ? 'encrypted' : 'partial') : null
    };
    return Object.fromEntries(names.map((name) => [`securityStatus.${name}`, known[name] ?? null]));
  }
}));

import { DEVICE_FACTS } from '@breeze/shared';
import { upsertSecurityStatusForDevice } from './helpers';
import { securityStatusIngestSchema } from './schemas';

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// The exact shape from the #3593 report: Defender registered but disabled,
// an unmapped third-party product providing the real-time protection.
const AV_PRODUCTS = [
  {
    displayName: 'Windows Defender',
    provider: 'windows_defender',
    realTimeProtection: false,
    definitionsUpToDate: true,
    productState: 393472
  },
  {
    displayName: 'Acme Endpoint Shield',
    provider: 'other',
    realTimeProtection: true,
    definitionsUpToDate: true,
    productState: 266240
  }
];

function firstInsert(): Row {
  const row = insertedValues[0];
  if (!row) throw new Error('no insert recorded');
  return row;
}

function lastSet(): Row {
  const row = conflictSets.at(-1);
  if (!row) throw new Error('no onConflictDoUpdate recorded');
  return row;
}

describe('upsertSecurityStatusForDevice — avProducts persistence (#3641)', () => {
  beforeEach(() => {
    insertedValues.length = 0;
    conflictSets.length = 0;
  });

  // #4340 — the ingest route diffs these against the previously stored row to
  // decide whether a submit is a real change worth an audit record, so they
  // must be the NORMALIZED values actually written.
  it('returns the normalized provider and threat count it wrote', async () => {
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { provider: 'Defender', threatCount: 2 }))
      .resolves.toEqual({ provider: 'windows_defender', threatCount: 2 });
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, {}))
      .resolves.toEqual({ provider: 'other', threatCount: 0 });
  });

  // #8538 — the agent omits realTimeProtection when every applicable AV source
  // failed (#7965) but still marshals provider:"other". "other" must stay a real
  // attribution for an unmapped product; a failed collection stores "unknown".
  it('stores provider unknown when collection failed (provider other, realTimeProtection omitted)', async () => {
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { provider: 'other' }))
      .resolves.toMatchObject({ provider: 'unknown' });
    expect(firstInsert().provider).toBe('unknown');
    expect(lastSet().provider).toBe('unknown');
    expect(firstInsert().realTimeProtection).toBeNull();
  });

  it('keeps provider other for a real reading (unmapped product, realTimeProtection known)', async () => {
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { provider: 'other', realTimeProtection: false }))
      .resolves.toMatchObject({ provider: 'other' });
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { provider: 'other', realTimeProtection: true }))
      .resolves.toMatchObject({ provider: 'other' });
  });

  it('accepts an explicit provider unknown and leaves successful collections alone', async () => {
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { provider: 'unknown' }))
      .resolves.toMatchObject({ provider: 'unknown' });
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { provider: 'windows_defender' }))
      .resolves.toMatchObject({ provider: 'windows_defender' });
  });

  it('persists the per-product array on insert and on conflict update', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, {
      provider: 'windows_defender',
      realTimeProtection: false,
      avProducts: AV_PRODUCTS
    });

    expect(firstInsert()).toMatchObject({
      deviceId: DEVICE_ID,
      orgId: ORG_ID,
      avProducts: AV_PRODUCTS
    });
    // Steady state is the conflict branch — one row per device, so every
    // subsequent post after the first goes through here.
    expect(lastSet().avProducts).toEqual(AV_PRODUCTS);
  });

  it('does not clobber the summary booleans with per-product values', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, {
      provider: 'windows_defender',
      realTimeProtection: false,
      avProducts: AV_PRODUCTS
    });

    // The top-level payload wins; the array is evidence, not an input to the
    // derived boolean. `false` is not nullish, so the fallback must not fire.
    expect(firstInsert()).toMatchObject({
      realTimeProtection: false,
      provider: 'windows_defender'
    });
    expect(lastSet()).toMatchObject({ realTimeProtection: false, provider: 'windows_defender' });
  });

  it('stores null when the agent sends no array (never an empty-array placeholder)', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, {
      provider: 'crowdstrike',
      realTimeProtection: true
    });

    expect(firstInsert()).toMatchObject({ avProducts: null });
    expect(lastSet().avProducts).toBeNull();
  });

  // #7965: an agent whose Security Center + Defender queries both failed omits
  // realTimeProtection (and firewallEnabled when that query failed too). A
  // missing value is "unknown" and must be stored as null, never as false —
  // a stored false fires the antivirus not_protected / realtime_disabled checks.
  it('stores null (unknown) when the payload omits realTimeProtection and firewallEnabled', async () => {
    const parsed = securityStatusIngestSchema.parse({ provider: 'other', threatCount: 0, encryptionStatus: 'unknown' });
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, parsed);

    expect(firstInsert().realTimeProtection).toBeNull();
    expect(firstInsert().firewallEnabled).toBeNull();
    expect(lastSet().realTimeProtection).toBeNull();
    expect(lastSet().firewallEnabled).toBeNull();
  });

  it('still stores an explicit false from older agents as false', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, {
      provider: 'other',
      realTimeProtection: false,
      firewallEnabled: false
    });

    expect(firstInsert()).toMatchObject({ realTimeProtection: false, firewallEnabled: false });
    expect(lastSet()).toMatchObject({ realTimeProtection: false, firewallEnabled: false });
  });

  it('falls back to the per-product value only when the top-level field is omitted', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { avProducts: AV_PRODUCTS });

    expect(firstInsert().realTimeProtection).toBe(true);
    expect(lastSet().realTimeProtection).toBe(true);
  });

  it('truncates over-long strings instead of rejecting the whole submission', () => {
    // displayName is raw WMI text. Rejecting would 400 the entire heartbeat's
    // security status for one long vendor name, and keep doing so every cycle.
    const oversized = securityStatusIngestSchema.safeParse({
      provider: 'windows_defender',
      realTimeProtection: true,
      avProducts: [{ displayName: 'x'.repeat(500), provider: 'y'.repeat(500) }]
    });
    expect(oversized.success).toBe(true);
    expect(oversized.data?.avProducts?.[0]).toEqual({
      displayName: 'x'.repeat(200),
      provider: 'y'.repeat(100)
    });
    // The rest of the payload survives intact — no silent drop.
    expect(oversized.data?.realTimeProtection).toBe(true);

    // The existing 50-product cap still holds.
    const tooMany = securityStatusIngestSchema.safeParse({
      avProducts: Array.from({ length: 51 }, () => ({ displayName: 'AV' }))
    });
    expect(tooMany.success).toBe(false);

    const accepted = securityStatusIngestSchema.safeParse({ avProducts: AV_PRODUCTS });
    expect(accepted.success).toBe(true);
  });
});

describe('upsertSecurityStatusForDevice — announced facts (#15690)', () => {
  const REPORT = {
    provider: 'Defender',
    realTimeProtection: true,
    firewallEnabled: true,
    threatCount: 2,
    encryptionStatus: 'encrypted',
    encryptionDetails: { volumes: [{ mount: 'C:', protected: true }, { mount: 'D:', protected: true }] }
  };

  beforeEach(() => {
    stored.row = undefined;
    announce.mockClear();
  });

  it('a first report announces every fact', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, REPORT);
    // The recovery key is read from the escrowed keys, not from the report.
    const brought = DEVICE_FACTS.security.fields.map((field) => field.key).filter((key) => key !== 'securityStatus.recoveryKeyEscrowed');
    expect(announce).toHaveBeenCalledExactlyOnceWith({
      deviceId: DEVICE_ID, orgId: ORG_ID, eventType: 'device.updated', changedFields: brought, reason: 'security_status_change'
    });
  });

  it('an unchanged report announces nothing', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, REPORT);
    announce.mockClear();
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, structuredClone(REPORT));
    // A value the list does not offer as a fact is no change either.
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, { ...REPORT, definitionsVersion: '1.2.3', lastScanType: 'quick' });
    expect(announce).not.toHaveBeenCalled();
  });

  it('a changed volume announces encryption only', async () => {
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, REPORT);
    announce.mockClear();
    await upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, {
      ...REPORT, encryptionDetails: { volumes: [{ mount: 'C:', protected: true }, { mount: 'D:', protected: false }] }
    });
    expect(announce).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ changedFields: ['securityStatus.encryptionStatus'] }));
  });

  it('returns the provider and threat count as before', async () => {
    const written = { provider: 'windows_defender', threatCount: 2 };
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, REPORT)).resolves.toEqual(written);
    await expect(upsertSecurityStatusForDevice(DEVICE_ID, ORG_ID, REPORT)).resolves.toEqual(written);
  });
});
