import { beforeEach, describe, expect, it, vi } from 'vitest';

const listContracts = vi.hoisted(() => vi.fn());
vi.mock('./api/contracts', () => ({ listContracts }));

import { listAllContracts } from './listAllContracts';

const resp = (payload: unknown, status = 200) => ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `ct-${from + i}` }));

describe('listAllContracts', () => {
  beforeEach(() => { listContracts.mockReset(); });

  it('walks the pages until a short one', async () => {
    listContracts.mockResolvedValueOnce(resp({ data: rows(0, 100) })).mockResolvedValueOnce(resp({ data: rows(100, 100) })).mockResolvedValueOnce(resp({ data: [] }));
    expect(await listAllContracts('org-1')).toHaveLength(200);
    expect(listContracts.mock.calls.map((c) => c[0].cursor)).toEqual([undefined, 'ct-99', 'ct-199']);
  });

  it('fails with the status when a page fails, instead of answering with a part', async () => {
    listContracts.mockResolvedValueOnce(resp({ data: rows(0, 100) })).mockResolvedValueOnce(resp({}, 401));
    await expect(listAllContracts('org-1')).rejects.toMatchObject({ status: 401 });
  });

  it('fails when an answer holds no list', async () => {
    listContracts.mockResolvedValueOnce(resp({}));
    await expect(listAllContracts('org-1')).rejects.toThrow();
  });

  it('fails instead of going round when a page brings nothing new', async () => {
    listContracts.mockResolvedValue(resp({ data: rows(0, 100) }));
    await expect(listAllContracts('org-1')).rejects.toThrow();
    expect(listContracts).toHaveBeenCalledTimes(2);
  });
});
