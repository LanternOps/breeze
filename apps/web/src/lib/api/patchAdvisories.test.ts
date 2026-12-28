import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));

import { activatePatchAdvisory, AdvisoryListError, listPatchAdvisories, withdrawPatchAdvisory } from './patchAdvisories';

const res = (status: number, body: unknown = {}) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

describe('patch advisories API', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('reads the list without the ambient orgId (the route rejects unknown query keys)', async () => {
    fetchWithAuth.mockResolvedValue(res(200, { data: [] }));
    await listPatchAdvisories();
    expect(fetchWithAuth).toHaveBeenCalledWith('/admin/patch-advisories', { skipOrgIdInjection: true });
  });

  it.each([[401], [403]])('a %s read is "unauthorized"', async (status) => {
    fetchWithAuth.mockResolvedValue(res(status));
    await expect(listPatchAdvisories()).rejects.toMatchObject({ kind: 'unauthorized' });
  });

  it('a 500 and a body with no list are both errors, not "no advisories"', async () => {
    fetchWithAuth.mockResolvedValueOnce(res(500));
    await expect(listPatchAdvisories()).rejects.toBeInstanceOf(AdvisoryListError);
    fetchWithAuth.mockResolvedValueOnce(res(200, {}));
    await expect(listPatchAdvisories()).rejects.toMatchObject({ kind: 'error' });
  });

  it('activate and withdraw post to the id, withdraw with the reason', async () => {
    fetchWithAuth.mockResolvedValue(res(200));
    await activatePatchAdvisory('a/1');
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/admin/patch-advisories/a%2F1/activate', expect.objectContaining({ method: 'POST', skipOrgIdInjection: true }));
    await withdrawPatchAdvisory('a1', 'fixed upstream');
    const [url, init] = fetchWithAuth.mock.calls.at(-1)!;
    expect(url).toBe('/admin/patch-advisories/a1/withdraw');
    expect(JSON.parse(init.body)).toEqual({ reason: 'fixed upstream' });
  });
});
