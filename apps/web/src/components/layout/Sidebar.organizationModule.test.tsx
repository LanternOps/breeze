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
import { apiLogout, fetchAndApplyPreferences, useAuthStore, type User } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const GRANTS = ['tickets', 'time_entries', 'devices'].map((resource) => ({ resource, action: 'read' }));
const TICKETS = 'a[href="/tickets"]';
const TIMESHEETS = 'a[href="/timesheet"]';
const DEVICES = 'a[href="/devices"]';

const person = (id: string, extra: Partial<User> = {}): User =>
  ({ id, email: `${id}@example.com`, name: id, mfaEnabled: false, ...extra });
const tokens = (scope: 'organization' | 'partner' | 'system') => ({
  accessToken: `h.${btoa(JSON.stringify({ scope, orgId: scope === 'organization' ? 'org-1' : null, partnerId: 'p-1' }))}.s`,
  expiresInSeconds: 900,
});

let me: () => Promise<Response>;
let partnersMe: Record<string, unknown>;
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
  useOrgStore.setState({ serviceManagementMode: 'native' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/users/me')) return me();
    if (url.endsWith('/orgs/partners/me')) return json(partnersMe);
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
});
