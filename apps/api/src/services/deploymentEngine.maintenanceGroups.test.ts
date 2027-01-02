/**
 * The maintenance-window check reads the device's stored groups through the
 * shared member reader (`executionGroupMembers.ts`), not its own membership query.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, storedGroupIdsForDeviceMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  storedGroupIdsForDeviceMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: selectMock, transaction: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('./executionGroupMembers', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  storedGroupIdsForDevice: storedGroupIdsForDeviceMock,
  storedGroupIdsForDevices: vi.fn(),
}));

import { isDeviceInMaintenanceWindow } from './deploymentEngine';

const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';

/** Every string/array value reachable in a drizzle `sql` object (bound params). */
function boundValues(node: unknown, seen = new Set<unknown>(), out: unknown[] = []): unknown[] {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) boundValues(item, seen, out);
    return out;
  }
  const record = node as Record<string, unknown>;
  if ('table' in record && 'name' in record) return out; // a column reference
  if ('value' in record && typeof record.value === 'string') out.push(record.value);
  if (Array.isArray(record.queryChunks)) boundValues(record.queryChunks, seen, out);
  else if ('value' in record) boundValues(record.value, seen, out);
  return out;
}

let windowWhere: unknown;

/** devices -> organizations -> maintenance windows, by call order. A membership table read gets no row. */
function queueReads(windowRows: unknown[]) {
  selectMock.mockReset();
  windowWhere = undefined;
  selectMock
    .mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: async () => [{ orgId: 'org-1', siteId: 'site-1' }] }) }),
    })
    .mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: async () => [{ partnerId: 'partner-1' }] }) }),
    })
    .mockReturnValueOnce({
      from: () => ({
        where: async (predicate: unknown) => {
          windowWhere = predicate;
          return windowRows;
        },
      }),
    });
}

describe('isDeviceInMaintenanceWindow group membership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('takes the device groups from the shared reader and puts them in the window query', async () => {
    storedGroupIdsForDeviceMock.mockResolvedValue([G1, G2]);
    queueReads([{ id: 'window-1' }]);

    await expect(isDeviceInMaintenanceWindow(DEVICE)).resolves.toBe(true);

    expect(storedGroupIdsForDeviceMock).toHaveBeenCalledTimes(1);
    expect(storedGroupIdsForDeviceMock).toHaveBeenCalledWith(DEVICE);
    const values = boundValues(windowWhere);
    expect(values).toContain(G1);
    expect(values).toContain(G2);
    // Only the three reads the check owns: device, organization, windows.
    expect(selectMock).toHaveBeenCalledTimes(3);
  });

  it('passes an empty group array for a device in no group', async () => {
    storedGroupIdsForDeviceMock.mockResolvedValue([]);
    queueReads([]);

    await expect(isDeviceInMaintenanceWindow(DEVICE)).resolves.toBe(false);

    expect(storedGroupIdsForDeviceMock).toHaveBeenCalledWith(DEVICE);
    const values = boundValues(windowWhere);
    expect(values).not.toContain(G1);
    expect(values).not.toContain(G2);
  });
});
