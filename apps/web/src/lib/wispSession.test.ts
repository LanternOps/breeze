/**
 * #10142: "no grant" (a server answer) must stay distinguishable from "no
 * answer" — a session created plain on a blip would be plain for good.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ scope: 'partner' as string | null, partner: 0, fetchWispThread: vi.fn(), getPartnersMe: vi.fn() }));
vi.mock('./api/partnersMe', () => ({ getPartnersMe: h.getPartnersMe }));
vi.mock('./authScope', () => ({ getJwtClaims: () => ({ scope: h.scope, orgId: null, partnerId: `p-${h.partner}` }) }));
vi.mock('./wispGrant', () => ({ fetchWispThread: h.fetchWispThread }));

import { findActiveWispGrant, WispThreadError, wispSessionOrgId } from './wispSession';

const active = { grantId: 'g-1', status: 'active' };

describe('findActiveWispGrant', () => {
  beforeEach(() => {
    h.scope = 'partner';
    h.partner += 1;
    h.fetchWispThread.mockReset();
    h.getPartnersMe.mockReset().mockResolvedValue({ ok: true, status: 200, data: { wispEnabled: true } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('asks the org first, then partner-wide', async () => {
    h.fetchWispThread.mockRejectedValueOnce(new WispThreadError('none', 404)).mockResolvedValueOnce(active);
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'grant', grant: active });
    expect(h.fetchWispThread.mock.calls).toEqual([['org-a'], [null]]);
  });

  it('the 200 "no grant for this scope" rejection (#10200) moves on to partner-wide, and for both scopes is "none"', async () => {
    const { WispThreadReadError } = await vi.importActual<typeof import('./wispGrant')>('./wispGrant');
    const noGrant = () => new WispThreadReadError('none', 200, 'no_active_grant');
    h.fetchWispThread.mockRejectedValueOnce(noGrant()).mockResolvedValueOnce(active);
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'grant', grant: active });
    h.fetchWispThread.mockReset().mockRejectedValue(noGrant());
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'none' });
    expect(h.fetchWispThread.mock.calls).toEqual([['org-a'], [null]]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([404, 403, 402])('%i is a definitive "no grant"', async (status) => {
    h.fetchWispThread.mockRejectedValue(new WispThreadError('no', status));
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'none' });
  });

  it.each([500, 503, 429, 408, null])('%s is no answer, and the partner-wide scope is not guessed past it', async (status) => {
    h.fetchWispThread.mockRejectedValue(new WispThreadError('down', status));
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'unknown' });
    expect(h.fetchWispThread).toHaveBeenCalledTimes(1);
  });

  it('an untyped throw is no answer', async () => {
    h.fetchWispThread.mockRejectedValue(new Error('boom'));
    await expect(findActiveWispGrant(null)).resolves.toEqual({ kind: 'unknown' });
  });

  it('where the server has Wisp off the thread is not asked for', async () => {
    h.getPartnersMe.mockResolvedValue({ ok: true, status: 200, data: { wispEnabled: false } });
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'none' });
    expect(h.fetchWispThread).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', async () => ({ ok: false, status: 503, data: null })],
    ['unreadable', async () => ({ ok: true, status: 200, data: null })],
    ['incomplete', async () => ({ ok: true, status: 200, data: {} })],
    ['unanswered', async () => { throw new TypeError('Failed to fetch'); }],
  ])('a %s question about Wisp is no "off": the thread is asked as before', async (_name, me) => {
    h.getPartnersMe.mockImplementation(me);
    h.fetchWispThread.mockResolvedValue(active);
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'grant', grant: active });
  });

  it('once Wisp is known to be on, a repeated look does not ask about it again', async () => {
    h.fetchWispThread.mockResolvedValue(active);
    await findActiveWispGrant('org-a');
    await findActiveWispGrant('org-a');
    expect(h.getPartnersMe).toHaveBeenCalledTimes(1);
    expect(h.fetchWispThread).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['refuses to say', { ok: false, status: 403, data: null }],
    ['does not say', { ok: true, status: 200, data: {} }],
  ])('a server that %s whether Wisp is on is not asked again, for this partner', async (_name, me) => {
    h.getPartnersMe.mockResolvedValue(me);
    h.fetchWispThread.mockResolvedValue(active);
    await findActiveWispGrant('org-a');
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'grant', grant: active });
    expect(h.getPartnersMe).toHaveBeenCalledTimes(1);
    expect(h.fetchWispThread).toHaveBeenCalledTimes(2);
    h.partner += 1;
    await findActiveWispGrant('org-a');
    expect(h.getPartnersMe).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['is down', async () => ({ ok: false, status: 503, data: null })],
    ['cannot be reached', async () => { throw new TypeError('Failed to fetch'); }],
  ])('a server that %s has not answered: the next look asks again, and hears "off"', async (_name, me) => {
    h.getPartnersMe.mockImplementationOnce(me).mockResolvedValue({ ok: true, status: 200, data: { wispEnabled: false } });
    h.fetchWispThread.mockResolvedValue(active);
    await findActiveWispGrant('org-a');
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'none' });
    expect(h.getPartnersMe).toHaveBeenCalledTimes(2);
  });

  it('a non-partner token is never asked', async () => {
    h.scope = 'organization';
    await expect(findActiveWispGrant('org-a')).resolves.toEqual({ kind: 'none' });
    expect(h.fetchWispThread).not.toHaveBeenCalled();
    expect(h.getPartnersMe).not.toHaveBeenCalled();
  });
});

describe('wispSessionOrgId', () => {
  it('anchors to the focus org, else the grant org, else none', () => {
    expect(wispSessionOrgId({ focusOrgId: 'f', scopeOrgId: 's' })).toBe('f');
    expect(wispSessionOrgId({ focusOrgId: null, scopeOrgId: 's' })).toBe('s');
    expect(wispSessionOrgId({ focusOrgId: null, scopeOrgId: null })).toBeNull();
  });
});
