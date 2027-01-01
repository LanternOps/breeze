import { describe, expect, it, vi } from 'vitest';
vi.mock('./api', () => ({ coreRequest: vi.fn() }));
import { coreRequest } from './api';
import { getAlertWritePermission } from './alertWritePermission';

describe('the permission to resolve an alert', () => {
  it.each([
    [{ permissions: undefined }, false],
    [{ permissions: [{ resource: 'alerts', action: 'acknowledge' }] }, false],
    [{ permissions: [{ resource: 'devices', action: 'write' }] }, false],
    [{ permissions: [{ resource: 'alerts', action: 'write' }] }, true],
    [{ permissions: [{ resource: 'alerts', action: '*' }] }, true],
    [{ permissions: [{ resource: '*', action: '*' }] }, true],
    [{ isPlatformAdmin: true, permissions: [] }, true],
  ])('%j => %s', async (profile, expected) => {
    vi.mocked(coreRequest).mockResolvedValue(profile);
    await expect(getAlertWritePermission()).resolves.toBe(expected);
    expect(coreRequest).toHaveBeenCalledWith('/users/me');
  });

  it('a lookup that fails is not a no', async () => {
    vi.mocked(coreRequest).mockRejectedValue(new Error('down'));
    await expect(getAlertWritePermission()).rejects.toThrow('down');
  });
});
