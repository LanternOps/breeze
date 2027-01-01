import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { endWaitingRowsOfDevice, lockPendingRowsOfDevice, lockPendingRowsOfDevices, lockRowsOfDevice } from './softwareDeploymentDeviceExit';

// The locks, and what they hold off, are proven on real Postgres, in
// `__tests__/integration/softwareDeploymentDeviceExit.integration.test.ts`.

const DEVICE = '11111111-1111-4111-8111-111111111111';
const row = (id: string, windowNextCheckAt: Date | null) => ({ id, status: 'pending', windowNextCheckAt });

function transaction(rows: unknown[]) {
  const locked: SQL[] = [];
  const written: Array<{ set: Record<string, unknown>; where: SQL }> = [];
  const tx = {
    select: () => ({ from: () => ({ where: (where: SQL) => ({ orderBy: () => ({ for: async (mode: string) => {
      expect(mode).toBe('update');
      locked.push(where);
      return rows;
    } }) }) }) }),
    update: vi.fn(() => ({ set: (set: Record<string, unknown>) => ({ where: async (where: SQL) => { written.push({ set, where }); } }) })),
  };
  return { tx: tx as never, update: tx.update, locked, written };
}
const params = (query: SQL) => new PgDialect().sqlToQuery(query).params;

describe('endWaitingRowsOfDevice', () => {
  it.each([
    ['moved_org', 'The device moved to another organization. The software was not installed.'],
    ['decommissioned', 'The device was decommissioned. The software was not installed.'],
  ] as const)('ends only the rows that wait (%s)', async (reason, errorMessage) => {
    const { tx, locked, written } = transaction([row('a', new Date(0)), row('b', null), row('c', new Date(0))]);
    expect(await endWaitingRowsOfDevice(tx, { deviceId: DEVICE, reason })).toBe(2);
    expect(locked.map(params)).toEqual([[DEVICE, 'pending']]);
    expect(written).toHaveLength(1);
    expect(written[0]!.set).toEqual({ status: 'cancelled', errorMessage, windowNextCheckAt: null, completedAt: expect.any(Date) });
    expect(params(written[0]!.where)).toEqual(['a', 'c']);
  });

  it('writes nothing when no row waits', async () => {
    const { tx, update } = transaction([row('b', null)]);
    expect(await endWaitingRowsOfDevice(tx, { deviceId: DEVICE, reason: 'moved_org' })).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('the locks alone', () => {
  it('takes the pending rows, or every row for a deletion', async () => {
    const { tx, locked } = transaction([]);
    await lockPendingRowsOfDevice(tx, DEVICE);
    await lockRowsOfDevice(tx, DEVICE);
    await lockPendingRowsOfDevices(tx, [DEVICE, 'other']);
    // Two devices: one statement over both.
    expect(locked.map(params)).toEqual([[DEVICE, 'pending'], [DEVICE], [DEVICE, 'other', 'pending']]);
  });
});
