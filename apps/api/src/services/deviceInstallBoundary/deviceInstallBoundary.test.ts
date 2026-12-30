/**
 * #8318 wave 1a — static contracts of the install incarnation boundary. The
 * live-schema contract (every FK to devices classified) and the all-category
 * proof run against Postgres in
 * __tests__/integration/installBoundaryContract.integration.test.ts and
 * installBoundary.integration.test.ts.
 */
import { getTableColumns } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_FACTS } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db';
import { devices } from '../../db/schema';
import { requestDeviceGroupReevaluationAfterCommit } from '../../jobs/deviceGroupJobs';
import {
  BOUNDARY_HANDLER_IDS,
  INSTALL_BOUNDARY_HANDLERS,
  runInstallIncarnationBoundary,
} from './index';
import { INSTALL_BOUNDARY_RESET_COLUMNS } from './handlers/deviceRow';
import { installStateHandler } from './handlers/installState';
import {
  classifiedTablesByHandler,
  FK_LESS_DEVICE_REFERENCES,
  INSTALL_BOUNDARY_CLASSIFICATION,
} from './classification';

vi.mock('../../jobs/deviceGroupJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/deviceGroupJobs')>()),
  requestDeviceGroupReevaluationAfterCommit: vi.fn(),
}));

describe('install boundary handlers', () => {
  it('runs every handler once, the device row first and the commands second', () => {
    const ids = INSTALL_BOUNDARY_HANDLERS.map((h) => h.id);
    expect([...ids].sort()).toEqual([...BOUNDARY_HANDLER_IDS].sort());
    expect(ids[0]).toBe('device_row');
    expect(ids[1]).toBe('commands');
  });

  it('every table a handler lists is classified as handled by it, and vice versa', () => {
    const byManifest = classifiedTablesByHandler();
    for (const handler of INSTALL_BOUNDARY_HANDLERS) {
      expect([...handler.tables].sort(), handler.id).toEqual([...(byManifest.get(handler.id) ?? [])].sort());
    }
    const known = new Set<string>([...BOUNDARY_HANDLER_IDS, 'rebind_confirm']);
    for (const handlerId of byManifest.keys()) expect(known.has(handlerId), handlerId).toBe(true);
  });

  it('every FK-less reference names a classified table', () => {
    for (const ref of FK_LESS_DEVICE_REFERENCES) {
      expect(INSTALL_BOUNDARY_CLASSIFICATION[ref.table], ref.table).toBeDefined();
    }
  });

  it('refuses to run outside a system DB context', async () => {
    await expect(
      runInstallIncarnationBoundary({ deviceId: '00000000-0000-0000-0000-000000000001', expectedIncarnation: 1, actorUserId: null }),
    ).rejects.toThrow(/withSystemDbAccessContext/);
  });
});

/**
 * Protocol columns the boundary deliberately keeps. `rebindProtocolVersion`
 * (wave 1b): the new install reports it at enroll, so it is not reset at the
 * boundary (§4.1).
 */
const NOT_RESET_AT_BOUNDARY: ReadonlySet<string> = new Set<string>(['rebindProtocolVersion']);

describe('device row reset (§5.5 capability columns)', () => {
  it('resets every declared protocol capability of the old install', () => {
    const capabilityColumns = Object.keys(getTableColumns(devices))
      .filter((key) => /ProtocolVersion$/.test(key) && !NOT_RESET_AT_BOUNDARY.has(key));
    expect(capabilityColumns.length).toBeGreaterThan(10);
    const reset = Object.keys(INSTALL_BOUNDARY_RESET_COLUMNS);
    const missing = capabilityColumns.filter((key) => !reset.includes(key));
    expect(INSTALL_BOUNDARY_RESET_COLUMNS).toHaveProperty('backupManifestProtocolVersion', null);
    expect(missing, 'a new *ProtocolVersion column must join INSTALL_BOUNDARY_RESET_COLUMNS').toEqual([]);
  });

  it('forgets the old install\'s last patch scan, whose patch rows go too', () => {
    expect(INSTALL_BOUNDARY_RESET_COLUMNS).toHaveProperty('lastPatchScanAt', null);
  });

  it('keeps the possible-replacement flag: it is row history, not install state (#8318 §7.3)', () => {
    const reset = Object.keys(INSTALL_BOUNDARY_RESET_COLUMNS);
    for (const key of ['possibleReplacementOfDeviceId', 'possibleReplacementReason', 'possibleReplacementDetectedAt']) {
      expect(getTableColumns(devices), key).toHaveProperty(key);
      expect(reset, key).not.toContain(key);
    }
  });

  it('resets each column to its "not declared" value', () => {
    const columns = getTableColumns(devices) as Record<string, { notNull: boolean }>;
    for (const [key, value] of Object.entries(INSTALL_BOUNDARY_RESET_COLUMNS)) {
      expect(columns[key], key).toBeDefined();
      if (value === null) expect(columns[key]!.notNull, `${key} is reset to NULL`).toBe(false);
    }
  });
});

describe('the OneDrive state of the old install (#15690)', () => {
  const ctx = {
    deviceId: '00000000-0000-0000-0000-000000000001', orgId: '00000000-0000-0000-0000-000000000002',
    ownershipEpoch: 1, previousIncarnation: 1, newIncarnation: 2, at: new Date(), actorUserId: null,
  };
  /** Runs the handler; each statement on `table` returns one row, every other none. */
  async function runWithRowsIn(table: string | null) {
    const execute = vi.spyOn(db, 'execute').mockImplementation((async (query: never) =>
      (table && new PgDialect().sqlToQuery(query).sql.includes(`DELETE FROM ${table} `) ? [{ device_id: ctx.deviceId }] : [])) as never);
    try { return await installStateHandler.run(ctx); } finally { execute.mockRestore(); }
  }
  beforeEach(() => { vi.mocked(requestDeviceGroupReevaluationAfterCommit).mockClear(); });

  it('a reinstall that removes the state announces every OneDrive fact', async () => {
    expect(await runWithRowsIn('onedrive_device_state')).toMatchObject({ 'onedrive_device_state.deleted': 1 });
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledTimes(1);
    expect(requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledWith({
      deviceId: ctx.deviceId, orgId: ctx.orgId, eventType: 'device.updated',
      changedFields: DEVICE_FACTS.onedrive.fields.map(({ key }) => key), reason: 'onedrive_state_removed',
    });
  });

  it('without a state it announces none', async () => {
    for (const table of [null, 'device_time_status']) {
      expect(await runWithRowsIn(table)).toMatchObject({ 'onedrive_device_state.deleted': 0 });
    }
    expect(requestDeviceGroupReevaluationAfterCommit).not.toHaveBeenCalled();
  });
});
