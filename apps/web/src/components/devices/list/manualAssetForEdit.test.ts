import { describe, expect, it, vi } from 'vitest';

import { fetchManualAssetForEdit } from './manualAssetForEdit';

const ROW = { id: 'm-1', orgId: 'org-1', siteId: 'site-1', hostname: 'UPS 50%_a' };
const ok = (data: unknown[]) => new Response(JSON.stringify({ data, pagination: { page: 1, limit: 1000 } }), { status: 200 });

describe('fetchManualAssetForEdit (#14531)', () => {
  it('reads the asset\'s full record from GET /devices/manual, narrowed to its org, site and name', async () => {
    const full = { id: 'm-1', notes: 'keep me', purchaseDate: '2024-01-02', assignedContactId: 'c-1', assetType: 'ups' };
    const fetcher = vi.fn(async (_url: string) => ok([{ id: 'm-other', notes: 'not this one' }, full]));
    await expect(fetchManualAssetForEdit(ROW, fetcher)).resolves.toEqual(full);
    const url = new URL(String(fetcher.mock.calls[0]![0]), 'http://x');
    expect(url.pathname).toBe('/devices/manual');
    expect(url.searchParams.get('orgId')).toBe('org-1');
    expect(url.searchParams.get('siteId')).toBe('site-1');
    expect(url.searchParams.get('search')).toBe('UPS 50%_a');
    expect(url.searchParams.get('limit')).toBe('1000');
  });

  it('answers null when the asset is no longer listed (retired or linked since the page loaded)', async () => {
    const fetcher = vi.fn(async (_url: string) => ok([{ id: 'm-other' }]));
    await expect(fetchManualAssetForEdit(ROW, fetcher)).resolves.toBeNull();
  });

  it('leaves out an empty site', async () => {
    const fetcher = vi.fn(async (_url: string) => ok([]));
    await fetchManualAssetForEdit({ ...ROW, siteId: '' }, fetcher);
    const url = new URL(String(fetcher.mock.calls[0]![0]), 'http://x');
    expect(url.searchParams.has('siteId')).toBe(false);
  });

  it('throws on a failed read, so the caller never opens the dialog with a partial record', async () => {
    const fetcher = vi.fn(async (_url: string) => new Response('{}', { status: 500 }));
    await expect(fetchManualAssetForEdit(ROW, fetcher)).rejects.toBeTruthy();
  });
});
