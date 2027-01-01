// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import * as api from './trustPageAccess';

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const REQ = '33333333-3333-4333-8333-333333333333';

describe('trustPageAccess client', () => {
  it('reads one page with the total, and sends only what is asked for', async () => {
    const f = vi.fn(async () => ok({ data: { requests: [{ id: REQ }], total: 137, limit: 50, offset: 100 } }));
    expect(await api.pageTrustAccessRequests(f, 'o 1', { limit: 50, offset: 100 })).toEqual({ requests: [{ id: REQ }], total: 137 });
    expect(f).toHaveBeenLastCalledWith('/orgs/o%201/trust-page/access-requests?limit=50&offset=100', { signal: undefined });
    await api.pageTrustAccessRequests(f, 'o1', { status: 'pending_approval', search: 'a&b', sort: 'requester', order: 'desc', limit: 10, offset: 0 });
    expect(f).toHaveBeenLastCalledWith(
      '/orgs/o1/trust-page/access-requests?status=pending_approval&search=a%26b&sort=requester&order=desc&limit=10&offset=0', { signal: undefined },
    );
  });

  it('a failed list throws an ActionError, and an answer without a total is no list', async () => {
    const refused = vi.fn(async () => new Response(JSON.stringify({ error: 'nope', code: 'X' }), { status: 403 }));
    await expect(api.pageTrustAccessRequests(refused, 'o1', { limit: 50, offset: 0 })).rejects.toMatchObject({ status: 403 });
    const cut = vi.fn(async () => ok({ data: { requests: [] } }));
    await expect(api.pageTrustAccessRequests(cut, 'o1', { limit: 50, offset: 0 })).rejects.toThrow(/no total/);
  });

  it('decisions POST to the request path with a JSON body', async () => {
    const f = vi.fn(async () => ok({}));
    await api.approveTrustAccessRequest(f, 'o1', REQ, 'fine');
    expect(f).toHaveBeenLastCalledWith(`/orgs/o1/trust-page/access-requests/${REQ}/approve`, expect.objectContaining({ method: 'POST', body: JSON.stringify({ note: 'fine' }) }));
    await api.approveTrustAccessRequest(f, 'o1', REQ);
    expect(f).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: JSON.stringify({}) }));
    await api.denyTrustAccessRequest(f, 'o1', REQ, 'Sign the NDA');
    expect(f).toHaveBeenLastCalledWith(`/orgs/o1/trust-page/access-requests/${REQ}/deny`, expect.objectContaining({ method: 'POST', body: JSON.stringify({ note: 'Sign the NDA' }) }));
    await api.revokeTrustAccessGrant(f, 'o1', REQ);
    expect(f).toHaveBeenLastCalledWith(`/orgs/o1/trust-page/access-requests/${REQ}/revoke`, expect.objectContaining({ method: 'POST' }));
    await api.resendTrustAccessGrant(f, 'o1', REQ);
    expect(f).toHaveBeenLastCalledWith(`/orgs/o1/trust-page/access-requests/${REQ}/resend`, expect.objectContaining({ method: 'POST' }));
  });
});
