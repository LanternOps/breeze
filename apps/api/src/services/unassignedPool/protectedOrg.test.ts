import { beforeEach, describe, expect, it, vi } from 'vitest';

const limit = vi.fn();
const contexts: string[] = [];
vi.mock('../../db', () => ({
  db: { select: vi.fn(() => ({ from: () => ({ where: () => ({ limit }) }) })) },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => {
    contexts.push('system');
    return fn();
  }),
}));

import { isHoldingOrg, managedOrgRefusal } from './protectedOrg';

describe('isHoldingOrg', () => {
  beforeEach(() => limit.mockReset());

  it('is true only for an unassigned_pool row', async () => {
    limit.mockResolvedValueOnce([{ type: 'unassigned_pool' }]);
    await expect(isHoldingOrg('o1')).resolves.toBe(true);
    limit.mockResolvedValueOnce([{ type: 'quick_support' }]);
    await expect(isHoldingOrg('o2')).resolves.toBe(false);
    limit.mockResolvedValueOnce([]);
    await expect(isHoldingOrg('o3')).resolves.toBe(false);
  });
});

describe('managedOrgRefusal', () => {
  beforeEach(() => {
    limit.mockReset();
    contexts.length = 0;
  });

  it('refuses the holding org with the holding-area body', async () => {
    limit.mockResolvedValueOnce([{ type: 'unassigned_pool' }]);
    await expect(managedOrgRefusal('o1')).resolves.toMatchObject({
      code: 'ORG_PROTECTED',
      error: expect.stringContaining('holding area'),
    });
  });

  it('refuses the Quick Support org with its own body', async () => {
    limit.mockResolvedValueOnce([{ type: 'quick_support' }]);
    await expect(managedOrgRefusal('o2')).resolves.toMatchObject({
      code: 'ORG_PROTECTED',
      error: expect.stringContaining('Quick Support'),
    });
  });

  it.each([['customer'], ['internal']])('allows an ordinary %s org', async (type) => {
    limit.mockResolvedValueOnce([{ type }]);
    await expect(managedOrgRefusal('o3')).resolves.toBeNull();
  });

  it('allows a missing row (the caller answers its own 404)', async () => {
    limit.mockResolvedValueOnce([]);
    await expect(managedOrgRefusal('o4')).resolves.toBeNull();
  });

  it('reads the type in a system context, so an org outside the caller set is still classified', async () => {
    limit.mockResolvedValueOnce([{ type: 'quick_support' }]);
    await managedOrgRefusal('o5');
    expect(contexts).toEqual(['system']);
  });
});
