import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES, networkAssetListQuerySchema } from '@breeze/shared';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const MY_SITE = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_SITE = 'bbbbbbbb-0000-4000-8000-000000000002';

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    const scope = c.req.header('x-scope') ?? 'organization';
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope,
      orgId: scope === 'organization' ? ORG_ID : null,
      accessibleOrgIds: scope === 'system' ? null : [ORG_ID],
      canAccessOrg: (id: string) => scope === 'system' || id === ORG_ID,
      orgCondition: scope === 'system' ? () => undefined : vi.fn(() => ({ org: ORG_ID })),
    });
    const sites = c.req.header('x-restrict-site');
    if (sites !== undefined) c.set('permissions', { allowedSiteIds: sites.split(',').filter(Boolean) });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/networkAssetList/run', () => ({ runNetworkAssetList: vi.fn() }));

import { invalidListQuery, listQueryTimeout } from '../services/deviceListQuery/errors';
import { runNetworkAssetList } from '../services/networkAssetList/run';
import { networkAssetsRoutes } from './networkAssets';

const app = new Hono().route('/network/assets', networkAssetsRoutes);
const run = vi.mocked(runNetworkAssetList);
const get = (query = '', headers: Record<string, string> = {}) => app.request(`/network/assets${query}`, { headers });

describe('GET /network/assets', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockResolvedValue({ data: [], page: 1, limit: 50, total: 0 });
  });

  it('hands the scope and the request with its defaults to the read', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], page: 1, limit: 50, total: 0 });
    expect(run).toHaveBeenCalledExactlyOnceWith({
      scope: expect.objectContaining({ siteId: null, allowedSiteIds: undefined }),
      query: networkAssetListQuerySchema.parse({}),
    });
  });

  it('narrows a caller with a site limit to those sites', async () => {
    await get('', { 'x-restrict-site': MY_SITE });
    expect(run.mock.calls[0]![0].scope.allowedSiteIds).toEqual([MY_SITE]);
  });

  it.each([
    ['another organization', `?orgId=${OTHER_SITE}`, {}, 403, 'Access to this organization denied'],
    ['another site', `?siteId=${OTHER_SITE}`, { 'x-restrict-site': MY_SITE }, 403, 'Access to this site denied'],
    ['no organization as system', '', { 'x-scope': 'system' }, 400, 'orgId is required for system scope'],
  ])('refuses %s and reads nothing', async (_name, query, headers, status, error) => {
    const res = await get(query, headers as Record<string, string>);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['limit', '?limit=7'],
    ['sortDir', '?sortDir=up'],
    ['filter', '?filter=nope'],
    ['orgId', '?orgId=nope'],
  ])('refuses a bad %s with INVALID_LIST_QUERY and names it', async (field, query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: ERROR_CODES.INVALID_LIST_QUERY, error: expect.stringContaining(field) });
    expect(run).not.toHaveBeenCalled();
  });

  it('answers a refusal of the read with its status and code', async () => {
    run.mockRejectedValue(invalidListQuery('This list cannot be sorted by "x"', ['sortBy']));
    const res = await get('?sortBy=x');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This list cannot be sorted by "x"', code: ERROR_CODES.INVALID_LIST_QUERY, details: { path: ['sortBy'] },
    });
  });

  it('answers a read that ran too long with 503 and logs no value of the request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    run.mockRejectedValue(listQueryTimeout(new Error('cancelled'), 'counts'));
    const res = await get('?search=secret-text');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: ERROR_CODES.LIST_QUERY_TIMEOUT });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
      event: 'network_asset_list_timeout', read: 'counts', cancelled: true,
    });
    expect(String(warn.mock.calls[0]![0])).not.toContain('secret-text');
    warn.mockRestore();
  });

  it('does not hide another error behind a refusal', async () => {
    run.mockRejectedValue(new Error('broken'));
    expect((await get()).status).toBe(500);
  });
});
