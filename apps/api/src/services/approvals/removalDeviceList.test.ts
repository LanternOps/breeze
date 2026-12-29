import { describe, expect, it, vi } from 'vitest';

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('../sentry', () => ({ captureException }));
// The read fails before any query: the chat card degrades to no list and the failure is reported.
vi.mock('../../db', () => ({
  db: {},
  runOutsideDbContext: () => { throw new Error('connection refused'); },
  withSystemDbAccessContext: vi.fn(),
}));

import {
  buildApprovalDeviceList, removalPinnedDeviceIds, resolveCallerRemovalDeviceList, type PinnedDeviceRow,
} from './removalDeviceList';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const row = (n: number, extra: Partial<PinnedDeviceRow> = {}): PinnedDeviceRow => ({
  id: id(n), orgId: ORG, siteId: SITE, hostname: `host-${n}`, displayName: null, ...extra,
});

describe('removalPinnedDeviceIds (#14795)', () => {
  it('normalises the ids the way the pin does: lowercased and deduplicated', () => {
    expect(removalPinnedDeviceIds('manage_software_inventory', {
      action: 'remove', deviceIds: [id(1).toUpperCase(), id(1), id(2), 7],
    })).toEqual([id(1), id(2)]);
  });

  it('is null for any call that is not a removal with devices', () => {
    expect(removalPinnedDeviceIds('manage_software_inventory', { action: 'clear', deviceIds: [id(1)] })).toBeNull();
    expect(removalPinnedDeviceIds('manage_software_inventory', { action: 'remove', deviceIds: [] })).toBeNull();
    expect(removalPinnedDeviceIds('run_script', { action: 'remove', deviceIds: [id(1)] })).toBeNull();
    expect(removalPinnedDeviceIds('manage_software_inventory', null)).toBeNull();
  });
});

describe('buildApprovalDeviceList (#14795)', () => {
  it('names viewable devices by display name then hostname, counts the rest, and never names a refused device', () => {
    const rows = new Map([
      [id(1), row(1, { displayName: 'Zulu desk' })],
      [id(2), row(2)],
      [id(3), row(3, { displayName: 'Secret lab' })],
      [id(4), row(4, { orgId: OTHER_ORG })],
    ]);
    const list = buildApprovalDeviceList([id(1), id(2), id(3), id(4), id(5)], ORG, 'Acme', rows, (d) => d.id !== id(3));
    expect(list).toEqual({
      orgName: 'Acme',
      devices: [
        { id: id(2), displayName: null, hostname: 'host-2' },
        { id: id(1), displayName: 'Zulu desk', hostname: 'host-1' },
      ],
      total: 5,
      notViewable: 1,
      notFound: 2,
    });
    expect(JSON.stringify(list)).not.toContain('Secret lab');
  });
});

describe('resolveCallerRemovalDeviceList (#14795)', () => {
  it('reports a failed read and returns no list, so the chat card still renders (the approval is unaffected)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const list = await resolveCallerRemovalDeviceList(
      'manage_software_inventory', { action: 'remove', deviceIds: [id(1)] }, ORG, { canAccessOrg: () => true },
    );
    expect(list).toBeNull();
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'connection refused' }));
    errors.mockRestore();
  });
});
