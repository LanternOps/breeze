import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));

import { activatePatchAdvisory, AdvisoryListRefused, listPatchAdvisories, withdrawPatchAdvisory } from './patchAdvisories';

const res = (status: number, body: unknown = {}) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

const FIRST = { limit: 50, offset: 0 };

describe('patch advisories API', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('reads one page without the ambient orgId (the route rejects unknown query keys)', async () => {
    fetchWithAuth.mockResolvedValue(res(200, { data: [{ id: 'a1' }], pagination: { total: 731, limit: 50, offset: 50 } }));
    const { signal } = new AbortController();
    await expect(listPatchAdvisories({ limit: 50, offset: 50, search: 'a&b', state: undefined, sort: 'version', order: 'desc' }, signal))
      .resolves.toEqual({ rows: [{ id: 'a1' }], total: 731 });
    expect(fetchWithAuth).toHaveBeenCalledWith('/admin/patch-advisories?limit=50&offset=50&search=a%26b&sort=version&order=desc', { skipOrgIdInjection: true, signal });
  });

  it.each([[401], [403]])('a %s read is a refusal', async (status) => {
    fetchWithAuth.mockResolvedValue(res(status));
    await expect(listPatchAdvisories(FIRST)).rejects.toBeInstanceOf(AdvisoryListRefused);
    await expect(listPatchAdvisories(FIRST)).rejects.toMatchObject({ status });
  });

  it('a 500, a body with no list and one with no total are errors, not "no advisories"', async () => {
    for (const answer of [res(500), res(200, {}), res(200, { data: [] })]) {
      fetchWithAuth.mockResolvedValueOnce(answer);
      const failure = await listPatchAdvisories(FIRST).then(() => null, (err: unknown) => err);
      expect(failure).not.toBeNull();
      expect(failure).not.toBeInstanceOf(AdvisoryListRefused);
    }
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
