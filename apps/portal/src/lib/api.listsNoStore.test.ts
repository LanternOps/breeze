import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { portalApi } from './api';

/**
 * The API lets a browser keep a list's answer for 15 to 30 seconds and reuse it
 * for longer: an invoice paid a moment ago would still be listed as owed.
 */
const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async () =>
    new Response(JSON.stringify({ data: [], pagination: { page: 2, limit: 100, total: 0 } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const page = { page: 2, limit: 100 };
describe('lists never come from the browser cache', () => {
  it.each([
    ['devices', () => portalApi.getDevices(page)],
    ['tickets', () => portalApi.getTickets(page)],
    ['assets', () => portalApi.getAssets(page)],
    ['invoices', () => portalApi.getInvoices(page)],
    ['quotes', () => portalApi.getQuotes(page)],
    ['reports/runs', () => portalApi.getReportRuns(page)],
    ['network/assets', () => portalApi.getNetworkAssets(page)],
    ['approvals', () => portalApi.getApprovals()],
  ])('%s', async (path, read) => {
    await read();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`/portal/${path}`);
    expect(init.cache).toBe('no-store');
    // A header of its own would need the API's CORS list (local development).
    expect([...new Headers(init.headers).keys()]).toEqual([]);
  });

  it('leaves every other read to the cache', async () => {
    await portalApi.getInvoice('inv-1');
    expect(fetchMock.mock.calls[0][1].cache).toBeUndefined();
  });
});
