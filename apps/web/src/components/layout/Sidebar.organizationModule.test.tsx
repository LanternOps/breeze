import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Service Management mode for organization users, end to end in the shell:
// the real auth store, org store, AuthOverlay and Sidebar. Only the network and
// parts of the menu that have nothing to do with the mode are stubbed.
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => {}) }));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => [] }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import AuthOverlay from '../auth/AuthOverlay';
import Sidebar from './Sidebar';
import { apiLogout, fetchAndApplyPreferences, handleSessionExpired, useAuthStore, type User } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const GRANTS = ['tickets', 'time_entries', 'devices'].map((resource) => ({ resource, action: 'read' }));
const TICKETS = 'a[href="/tickets"]';
const TIMESHEETS = 'a[href="/timesheet"]';
const DEVICES = 'a[href="/devices"]';

const person = (id: string, extra: Partial<User> = {}): User =>
  ({ id, email: `${id}@example.com`, name: id, mfaEnabled: false, ...extra });
const tokens = (scope: 'organization' | 'partner' | 'system', partnerId = 'p-1', sub?: string) => ({
  accessToken: `h.${btoa(JSON.stringify({
    ...(sub ? { sub } : {}), scope, orgId: scope === 'organization' ? 'org-1' : null, partnerId: scope === 'system' ? null : partnerId,
  }))}.s`,
  expiresInSeconds: 900,
});

let me: () => Promise<Response>;
/** What GET /orgs/partners/me answers; null is the refusal of a user without `organizations.read`. */
let partnersMe: Record<string, unknown> | null;
let requests: string[] = [];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
/** `/users/me` answers for `id`; without `mode` it is a server from before the field. */
const meAnswers = (id: string, mode?: string, scope = 'organization') => {
  me = async () => json({ id, scope, permissions: GRANTS, preferences: {}, ...(mode === undefined ? {} : { serviceManagementMode: mode }) });
};
const asked = (path: string) => requests.filter((url) => new URL(url, 'http://x').pathname.endsWith(path)).length;
const mode = () => useOrgStore.getState().serviceManagementMode;

function shell() {
  return render(<><AuthOverlay /><Sidebar currentPath="/" /></>);
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 100)); });

beforeEach(() => {
  requests = [];
  partnersMe = { name: 'Acme MSP', serviceManagementMode: 'native', settings: {} };
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  useOrgStore.setState({ serviceManagementMode: 'native', serviceManagementPartnerId: null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/users/me')) return me();
    if (url.endsWith('/orgs/partners/me')) return partnersMe ? json(partnersMe) : json({ error: 'Forbidden' }, 403);
    if (url.endsWith('/auth/logout')) return json({ success: true });
    return json({}, 404);
  }));
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(), onchange: null,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  useAuthStore.getState().logout();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Service Management mode for organization users', () => {
  it.each(['off', 'external'])('takes %s from /users/me on a load of an open session, with one read and none of the partner', async (answer) => {
    meAnswers('org-user', answer);
    useAuthStore.getState().login(person('org-user', { permissions: GRANTS }), tokens('organization'));
    const { container } = shell();

    await waitFor(() => expect(mode()).toBe(answer));
    await waitFor(() => expect(container.querySelector(TICKETS)).toBeNull());
    expect(container.querySelector(TIMESHEETS)).toBeNull();
    expect(container.querySelector(DEVICES)).not.toBeNull();
    await settle();
    expect(asked('/users/me')).toBe(1);
    expect(asked('/orgs/partners/me')).toBe(0);
  });

  it('does not ask again after the sign-in has asked, nor when the shell mounts again', async () => {
    meAnswers('org-user', 'off');
    useAuthStore.getState().login(person('org-user'), tokens('organization'));
    await fetchAndApplyPreferences();
    for (let i = 0; i < 2; i++) {
      shell();
      await settle();
      expect(mode()).toBe('off');
      cleanup();
    }
    expect(asked('/users/me')).toBe(1);
  });

  it('gives the pages back when the partner turned the service desk on again', async () => {
    useOrgStore.setState({ serviceManagementMode: 'off' });
    meAnswers('org-user', 'native');
    useAuthStore.getState().login(person('org-user', { permissions: GRANTS, serviceManagementMode: 'off' }), tokens('organization'));
    const { container } = shell();

    await waitFor(() => expect(container.querySelector(TICKETS)).not.toBeNull());
    expect(mode()).toBe('native');
  });

  it.each([['an older server that does not send it', undefined], ['a value this build does not know', 'brand_new']])(
    'counts %s as native', async (_case, answer) => {
      useOrgStore.setState({ serviceManagementMode: 'off' });
      meAnswers('org-user', answer);
      useAuthStore.getState().login(person('org-user', { permissions: GRANTS, serviceManagementMode: 'off' }), tokens('organization'));
      const { container } = shell();

      await waitFor(() => expect(mode()).toBe('native'));
      expect(container.querySelector(TICKETS)).not.toBeNull();
    });

  it('keeps the last known mode when the read fails, and does not ask again', async () => {
    useOrgStore.setState({ serviceManagementMode: 'off' });
    me = async () => json({ error: 'boom' }, 500);
    useAuthStore.getState().login(person('org-user', { permissions: GRANTS, serviceManagementMode: 'off' }), tokens('organization'));
    const { container } = shell();

    await waitFor(() => expect(asked('/users/me')).toBe(1));
    await settle();
    expect(asked('/users/me')).toBe(1);
    expect(mode()).toBe('off');
    expect(container.querySelector(TICKETS)).toBeNull();
  });

  describe('before the answer', () => {
    it('never shows the pages of a service desk that is off on the first sign-in', async () => {
      let answer: (r: Response) => void = () => {};
      me = () => new Promise((resolve) => { answer = resolve; });
      // The sign-in page's order: the bare user, then the read that brings the permissions.
      useAuthStore.getState().login(person('org-user'), tokens('organization'));
      const { container } = shell();
      const read = fetchAndApplyPreferences();
      await settle();
      expect(container.querySelector(TICKETS)).toBeNull();
      expect(container.querySelector(DEVICES)).toBeNull();

      const painted: boolean[] = [];
      const watch = () => { painted.push(container.querySelector(TICKETS) !== null); frame = requestAnimationFrame(watch); };
      let frame = requestAnimationFrame(watch);
      answer(json({ id: 'org-user', scope: 'organization', permissions: GRANTS, preferences: {}, serviceManagementMode: 'off' }));
      await read;
      await waitFor(() => expect(container.querySelector(DEVICES)).not.toBeNull());
      await settle();
      cancelAnimationFrame(frame);
      expect(painted.length).toBeGreaterThan(0);
      expect(painted).not.toContain(true);
      expect(mode()).toBe('off');
    });

    it('shows them to an open session that never learned the mode', async () => {
      me = () => new Promise(() => {});
      useAuthStore.getState().login(person('org-user', { permissions: GRANTS }), tokens('organization'));
      const { container } = shell();
      await settle();
      expect(container.querySelector(TICKETS)).not.toBeNull();
    });

    it('uses the mode kept in the browser on every later load', async () => {
      me = () => new Promise(() => {});
      useOrgStore.setState({ serviceManagementMode: 'off' });
      useAuthStore.getState().login(person('org-user', { permissions: GRANTS, serviceManagementMode: 'off' }), tokens('organization'));
      const { container } = shell();
      expect(container.querySelector(TICKETS)).toBeNull();
      await settle();
      expect(container.querySelector(DEVICES)).not.toBeNull();
      expect(container.querySelector(TICKETS)).toBeNull();
    });
  });

  it('a sign-out and a sign-in as a person of another partner does not take over the old mode', async () => {
    meAnswers('org-user', 'off');
    useAuthStore.getState().login(person('org-user', { permissions: GRANTS }), tokens('organization'));
    shell();
    await waitFor(() => expect(mode()).toBe('off'));
    cleanup();

    await act(async () => { await apiLogout('user_request'); });
    expect(mode()).toBe('native');
    expect(localStorage.getItem('breeze-org')).toBeNull();

    // Same document, a server that does not send the field: nothing corrects a leftover.
    meAnswers('other-user');
    useAuthStore.getState().login(person('other-user', { permissions: GRANTS }), tokens('organization'));
    const { container } = shell();
    await settle();
    expect(mode()).toBe('native');
    expect(container.querySelector(TICKETS)).not.toBeNull();
  });

  // A session that expires does not go through the sign-out: the browser keeps the value.
  it.each(['organization', 'system'] as const)('an expired session leaves no mode behind for the next %s user', async (scope) => {
    useOrgStore.setState({ serviceManagementMode: 'off' });
    me = () => new Promise(() => {});
    useAuthStore.getState().login(person('next-user', { permissions: GRANTS }), tokens(scope));
    const { container } = shell();
    await waitFor(() => expect(mode()).toBe('native'));
    expect(container.querySelector(TICKETS)).not.toBeNull();
  });

  it('partner users keep their own read: /users/me neither runs for the mode nor decides it', async () => {
    partnersMe = { ...partnersMe, serviceManagementMode: 'off' };
    meAnswers('msp-user', 'native', 'partner');
    useAuthStore.getState().login(person('msp-user', { permissions: GRANTS, serviceManagementMode: 'native' }), tokens('partner'));
    const { container } = shell();

    await waitFor(() => expect(mode()).toBe('off'));
    await waitFor(() => expect(container.querySelector(TICKETS)).toBeNull());
    await settle();
    expect(asked('/users/me')).toBe(0);
    expect(asked('/orgs/partners/me')).toBe(1);

    // Another feature reads /users/me later: its value is kept, not used.
    meAnswers('msp-user', 'external', 'partner');
    await act(async () => { await fetchAndApplyPreferences(); });
    expect(useAuthStore.getState().user?.serviceManagementMode).toBe('external');
    expect(mode()).toBe('off');
  });

  describe('two partners in one browser', () => {
    const offFor = (partnerId: string) =>
      useOrgStore.setState({ serviceManagementMode: 'off', serviceManagementPartnerId: partnerId });

    it('an expired session of one partner leaves nothing for a partner user of another who may not read the partner', async () => {
      meAnswers('org-user', 'off');
      useAuthStore.getState().login(person('org-user', { permissions: GRANTS }), tokens('organization', 'p-1', 'org-user'));
      shell();
      await waitFor(() => expect(mode()).toBe('off'));
      expect(useOrgStore.getState().serviceManagementPartnerId).toBe('p-1');
      act(() => { handleSessionExpired(); });
      cleanup();
      // The expiry does not run the sign-out hooks: the browser still has the value.
      expect(mode()).toBe('off');

      partnersMe = null;
      me = async () => json({ error: 'boom' }, 500);
      useAuthStore.getState().login(person('msp-user', { permissions: GRANTS }), tokens('partner', 'p-2', 'msp-user'));
      const { container } = shell();
      await waitFor(() => expect(mode()).toBe('native'));
      await waitFor(() => expect(asked('/orgs/partners/me')).toBe(1));
      await settle();
      expect(mode()).toBe('native');
      expect(useOrgStore.getState().serviceManagementPartnerId).toBe('p-2');
      expect(container.querySelector(TICKETS)).not.toBeNull();
    });

    it('a sign-out and a sign-in on one document, with the menu mounted all the time', async () => {
      partnersMe = { name: 'First MSP', serviceManagementMode: 'off', settings: {} };
      useAuthStore.getState().login(person('msp-1', { permissions: GRANTS }), tokens('partner', 'p-1', 'msp-1'));
      const { container } = shell();
      await waitFor(() => expect(mode()).toBe('off'));

      await act(async () => { await apiLogout('user_request'); });
      expect(useOrgStore.getState()).toMatchObject({ serviceManagementMode: 'native', serviceManagementPartnerId: null });

      meAnswers('org-2', 'native');
      act(() => useAuthStore.getState().login(person('org-2', { permissions: GRANTS }), tokens('organization', 'p-2', 'org-2')));
      await waitFor(() => expect(useOrgStore.getState().serviceManagementPartnerId).toBe('p-2'));
      await settle();
      expect(mode()).toBe('native');
      expect(container.querySelector(TICKETS)).not.toBeNull();
    });

    it('a refresh that takes over the session of another partner starts again and reads that partner', async () => {
      partnersMe = { name: 'First MSP', serviceManagementMode: 'off', settings: {} };
      useAuthStore.getState().login(person('msp-1', { permissions: GRANTS }), tokens('partner', 'p-1', 'msp-1'));
      const { container } = shell();
      await waitFor(() => expect(mode()).toBe('off'));

      partnersMe = null;
      me = async () => json({ id: 'msp-2', scope: 'partner', permissions: GRANTS, serviceManagementMode: 'external' });
      act(() => useAuthStore.getState().setTokens(tokens('partner', 'p-2', 'msp-2')));
      await waitFor(() => expect(mode()).toBe('native'));
      await waitFor(() => expect(asked('/orgs/partners/me')).toBe(2));
      await settle();
      expect(mode()).toBe('native');
      expect(container.querySelector(TICKETS)).not.toBeNull();
      // Nothing of the other person is written onto the stored one.
      expect(useAuthStore.getState().user?.serviceManagementMode).toBeUndefined();
    });

    it('a late partner answer for the previous token does not decide for the next one', async () => {
      let answerFirst: (r: Response) => void = () => {};
      const plainFetch = globalThis.fetch;
      let first = true;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/orgs/partners/me') && first) {
          first = false;
          return new Promise<Response>((resolve) => { answerFirst = resolve; });
        }
        return plainFetch(input, init);
      }));
      useAuthStore.getState().login(person('msp-1', { permissions: GRANTS }), tokens('partner', 'p-1', 'msp-1'));
      shell();
      await settle();
      partnersMe = { name: 'Second MSP', serviceManagementMode: 'external', settings: {} };
      act(() => useAuthStore.getState().setTokens(tokens('partner', 'p-2', 'msp-2')));
      await waitFor(() => expect(mode()).toBe('external'));
      await act(async () => { answerFirst(json({ name: 'First MSP', serviceManagementMode: 'off', settings: {} })); });
      await settle();
      expect(useOrgStore.getState()).toMatchObject({ serviceManagementMode: 'external', serviceManagementPartnerId: 'p-2' });
    });

    it('a partner read still open at the sign-out is not shared with the next person', async () => {
      const plainFetch = globalThis.fetch;
      let answerFirst: (r: Response) => void = () => {};
      let first = true;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/orgs/partners/me') && first) {
          first = false;
          return new Promise<Response>((resolve) => { answerFirst = resolve; });
        }
        return plainFetch(input, init);
      }));
      useAuthStore.getState().login(person('msp-1', { permissions: GRANTS }), tokens('partner', 'p-1', 'msp-1'));
      shell();
      await settle();
      await act(async () => { await apiLogout('user_request'); });
      cleanup(); // the sign-in page has no menu

      partnersMe = { name: 'Second MSP', serviceManagementMode: 'external', settings: {} };
      useAuthStore.getState().login(person('msp-2', { permissions: GRANTS }), tokens('partner', 'p-2', 'msp-2'));
      shell();
      await settle();
      await act(async () => { answerFirst(json({ name: 'First MSP', serviceManagementMode: 'off', settings: {} })); });
      await settle();
      expect(useOrgStore.getState()).toMatchObject({ serviceManagementMode: 'external', serviceManagementPartnerId: 'p-2' });
    });

    it('a refresh to another organization user does not use the mode of the stored one', async () => {
      meAnswers('org-1-user', 'off');
      useAuthStore.getState().login(person('org-1-user', { permissions: GRANTS }), tokens('organization', 'p-1', 'org-1-user'));
      shell();
      await waitFor(() => expect(mode()).toBe('off'));
      act(() => useAuthStore.getState().setTokens(tokens('organization', 'p-2', 'org-2-user')));
      await waitFor(() => expect(mode()).toBe('native'));
      await settle();
      expect(mode()).toBe('native');
    });

    it('a later token of the same partner changes nothing', async () => {
      meAnswers('org-user', 'off');
      useAuthStore.getState().login(person('org-user', { permissions: GRANTS }), tokens('organization', 'p-1', 'org-user'));
      shell();
      await waitFor(() => expect(mode()).toBe('off'));
      act(() => useAuthStore.getState().setTokens({ ...tokens('organization', 'p-1', 'org-user'), expiresInSeconds: 600 }));
      act(() => useAuthStore.getState().setTokens(tokens('organization', 'p-1', 'colleague')));
      await settle();
      expect(mode()).toBe('off');
    });

    it('a value kept before the partner was stored next to it counts for the present partner, without a flash', async () => {
      useOrgStore.setState({ serviceManagementMode: 'off', serviceManagementPartnerId: null });
      const seen: string[] = [];
      const stop = useOrgStore.subscribe((s) => seen.push(s.serviceManagementMode));
      partnersMe = { name: 'Acme MSP', serviceManagementMode: 'off', settings: {} };
      useAuthStore.getState().login(person('msp-user', { permissions: GRANTS }), tokens('partner', 'p-1', 'msp-user'));
      shell();
      await waitFor(() => expect(asked('/orgs/partners/me')).toBe(1));
      await settle();
      stop();
      expect(seen).not.toContain('native');
      expect(useOrgStore.getState()).toMatchObject({ serviceManagementMode: 'off', serviceManagementPartnerId: 'p-1' });
    });

    it('a system session takes over neither the mode nor its partner', async () => {
      offFor('p-1');
      useAuthStore.getState().login(person('admin', { permissions: GRANTS }), tokens('system'));
      shell();
      await waitFor(() => expect(useOrgStore.getState())
        .toMatchObject({ serviceManagementMode: 'native', serviceManagementPartnerId: null }));
    });
  });

  describe('a partner user who may not read the partner', () => {
    it('gets the mode from /users/me after the refusal, with one read', async () => {
      partnersMe = null;
      meAnswers('msp-user', 'off', 'partner');
      useAuthStore.getState().login(person('msp-user', { permissions: GRANTS }), tokens('partner', 'p-1', 'msp-user'));
      const { container } = shell();
      await waitFor(() => expect(mode()).toBe('off'));
      await waitFor(() => expect(container.querySelector(TICKETS)).toBeNull());
      await settle();
      expect(asked('/users/me')).toBe(1);
      expect(asked('/orgs/partners/me')).toBe(1);
      expect(useOrgStore.getState().serviceManagementPartnerId).toBe('p-1');
    });

    it('uses what the sign-in already read, without another request', async () => {
      partnersMe = null;
      meAnswers('msp-user', 'off', 'partner');
      useAuthStore.getState().login(person('msp-user'), tokens('partner', 'p-1', 'msp-user'));
      await fetchAndApplyPreferences();
      shell();
      await waitFor(() => expect(mode()).toBe('off'));
      await settle();
      expect(asked('/users/me')).toBe(1);
    });

    it('keeps the last known mode of the same partner when that read fails too', async () => {
      partnersMe = null;
      me = async () => json({ error: 'boom' }, 500);
      useOrgStore.setState({ serviceManagementMode: 'off', serviceManagementPartnerId: 'p-1' });
      // What this person's profile said earlier is older than the kept mode.
      useAuthStore.getState().login(person('msp-user', { permissions: GRANTS, serviceManagementMode: 'native' }), tokens('partner', 'p-1', 'msp-user'));
      shell();
      await waitFor(() => expect(asked('/users/me')).toBe(1));
      await settle();
      expect(mode()).toBe('off');
    });

    it('waits for a read of /users/me that is already under way instead of using an older value', async () => {
      partnersMe = null;
      let answer: (r: Response) => void = () => {};
      me = () => new Promise((resolve) => { answer = resolve; });
      useOrgStore.setState({ serviceManagementMode: 'off', serviceManagementPartnerId: 'p-1' });
      useAuthStore.getState().login(person('msp-user', { permissions: GRANTS, serviceManagementMode: 'native' }), tokens('partner', 'p-1', 'msp-user'));
      const read = fetchAndApplyPreferences();
      shell();
      await waitFor(() => expect(asked('/orgs/partners/me')).toBe(1));
      await settle();
      expect(mode()).toBe('off');
      await act(async () => {
        answer(json({ id: 'msp-user', scope: 'partner', permissions: GRANTS, serviceManagementMode: 'external' }));
        await read;
      });
      await waitFor(() => expect(mode()).toBe('external'));
      expect(asked('/users/me')).toBe(1);
    });

    it('any other failure of the partner read keeps the last mode and asks nothing more', async () => {
      const plainFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/orgs/partners/me')) { requests.push(String(input)); return json({}, 404); }
        return plainFetch(input, init);
      }));
      meAnswers('msp-user', 'native', 'partner');
      useOrgStore.setState({ serviceManagementMode: 'off', serviceManagementPartnerId: 'p-1' });
      useAuthStore.getState().login(person('msp-user', { permissions: GRANTS, serviceManagementMode: 'native' }), tokens('partner', 'p-1', 'msp-user'));
      shell();
      await waitFor(() => expect(asked('/orgs/partners/me')).toBe(1));
      await settle();
      expect(mode()).toBe('off');
      expect(asked('/users/me')).toBe(0);
    });
  });
});
