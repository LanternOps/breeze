import { act, render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InheritanceTabDto } from '@breeze/shared';

import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { PARTNERS_ME_FIXTURE } from './partnerSettings/partnersMeFixture';
import { usePartnerSettingsDraftStore } from './partnerSettings/partnerSettingsDraftStore';
import { invalidateInheritance, useInheritanceStore } from './partnerSettings/useTabInheritance';

const authState = vi.hoisted(() => ({ user: { id: 'u-1', canManagePartnerWide: true as boolean, permissions: undefined as unknown } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel(authState),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: vi.fn(() => ({ scope: null, orgId: null, partnerId: null })), useJwtClaims: () => ({ status: 'resolved', claims: { scope: null, orgId: null, partnerId: null } }) }));
vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/useCallerVerificationEnabled', () => ({ useCallerVerificationEnabled: () => false }));
vi.mock('./KnownGuestsSettings', () => ({ default: () => <div data-testid="stub-known-guests" /> }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const SECURITY: InheritanceTabDto = {
  tab: 'security',
  orgCount: 12,
  fields: [
    { id: 'security.requireMfa', kind: 'locks', partnerSet: true, inForce: true, platformDefault: false, sealed: false, counts: { ownValue: 2, overrides: 0, shadowed: 2 } },
    { id: 'security.sessionTimeout', kind: 'locks', partnerSet: true, inForce: true, platformDefault: null, sealed: false, counts: { ownValue: 0, overrides: 0, shadowed: 0 } },
  ],
};
const ORGS = {
  field: 'security.requireMfa',
  rows: [{ orgId: 'o-1', orgName: 'Alpha Dental', ownValue: { set: true, value: false }, inEffect: false }],
  nextCursor: null,
};

let wide = false;
const media = { listeners: new Set<(e: { matches: boolean }) => void>() };

beforeEach(() => {
  vi.clearAllMocks();
  wide = false;
  authState.user.canManagePartnerWide = true;
  authState.user.permissions = undefined;
  window.matchMedia = vi.fn((query: string) => ({
    get matches() { return query === '(min-width: 1920px)' && wide; },
    media: query,
    addEventListener: (_: string, l: (e: { matches: boolean }) => void) => media.listeners.add(l),
    removeEventListener: (_: string, l: (e: { matches: boolean }) => void) => media.listeners.delete(l),
  })) as unknown as typeof window.matchMedia;
  usePartnerSettingsDraftStore.getState().reset();
  useInheritanceStore.getState().reset();
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/orgs/partners/me') return json(PARTNERS_ME_FIXTURE);
    if (url === '/orgs/partners/me/settings-inheritance?tab=security') return json({ data: SECURITY });
    if (url.startsWith('/orgs/partners/me/settings-inheritance/orgs?field=security.requireMfa')) return json({ data: ORGS });
    return json({ data: [] });
  });
});

afterEach(() => { window.location.hash = ''; });

async function renderPage(hash: string) {
  window.location.hash = hash;
  render(<PartnerSettingsPage />);
  await screen.findByTestId('partner-settings-panel-heading');
  return userEvent.setup();
}

describe('PartnerSettingsPage drill-down layout (#9790 W4, spec §5.5, §6)', () => {
  it('below 1920 the count opens a drawer, and there is no side panel', async () => {
    const user = await renderPage('#security');
    expect(screen.queryByTestId('partner-settings-side-panel')).toBeNull();
    await user.click(await screen.findByTestId('partner-settings-line-security.requireMfa-shadowed'));
    const drawer = await screen.findByTestId('partner-settings-drilldown-drawer');
    expect(within(drawer).getByText('Require MFA for all users')).toBeInTheDocument();
    expect(within(drawer).getByText('Orgs whose own value is not in effect')).toBeInTheDocument();
    expect(await within(drawer).findByTestId('partner-settings-drilldown-row-o-1')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/orgs/partners/me/settings-inheritance/orgs?field=security.requireMfa&bucket=shadowed', expect.objectContaining({ skipOrgIdInjection: true, signal: expect.any(AbortSignal) }));
  });

  it('at 1920 the side panel renders the tab summary, and a count opens in it rather than a drawer', async () => {
    wide = true;
    const user = await renderPage('#security');
    const panel = await screen.findByTestId('partner-settings-side-panel');
    const summary = await within(panel).findByTestId('partner-settings-side-panel-summary');
    expect(summary.textContent).toContain('2 settings lock orgs · 0 can be overridden · 1 has orgs that differ from your defaults');

    await user.click(screen.getByTestId('partner-settings-line-security.requireMfa-shadowed'));
    expect(await within(panel).findByTestId('partner-settings-drilldown-row-o-1')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-settings-drilldown-drawer')).toBeNull();

    await user.click(within(panel).getByTestId('partner-settings-side-panel-back'));
    await user.click(await within(panel).findByTestId('partner-settings-side-panel-field-security.requireMfa'));
    expect(await within(panel).findByTestId('partner-settings-drilldown-row-o-1')).toBeInTheDocument();
  });

  it.each(['#security', '#company', '#branding'])('at 1920 the grid gains the third column on classified tab %s', async (hash) => {
    wide = true;
    await renderPage(hash);
    await screen.findByTestId('partner-settings-side-panel');
    const grid = screen.getByTestId('partner-settings-side-panel').parentElement!;
    expect(grid.className).toContain('grid-cols-[240px_minmax(0,1fr)_360px]');
    expect(grid.className).not.toContain('lg:grid-cols');
  });

  it.each(['#modules', '#known-guests', '#email-templates'])('no third column on %s', async (hash) => {
    wide = true;
    await renderPage(hash);
    await waitFor(() => expect(screen.getByTestId('partner-settings-panel-heading')).toBeInTheDocument());
    expect(screen.queryByTestId('partner-settings-side-panel')).toBeNull();
    expect(document.querySelector('[class*="_360px]"]')).toBeNull();
  });

  it('at 1920 a selected-access user sees the restricted notice in the side panel and nothing is fetched', async () => {
    wide = true;
    authState.user.canManagePartnerWide = false;
    await renderPage('#security');
    const panel = await screen.findByTestId('partner-settings-side-panel');
    expect(panel).toHaveTextContent('Org breakdown requires full partner access');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('settings-inheritance'))).toHaveLength(0);
  });

  it('a role that may not change organizations cannot save, and the page says so', async () => {
    authState.user.permissions = [{ resource: 'organizations', action: 'read' }];
    const user = await renderPage('#company');
    const name = await screen.findByDisplayValue('Acme MSP');
    await user.type(name, ' Ltd');
    expect(screen.getByTestId('partner-settings-save')).toBeDisabled();
    expect(screen.getByTestId('partner-settings-status')).toHaveTextContent('You can view these settings but not change them.');
  });

  it('with the right to change organizations the same edit can be saved', async () => {
    authState.user.permissions = [{ resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' }];
    const user = await renderPage('#company');
    await user.type(await screen.findByDisplayValue('Acme MSP'), ' Ltd');
    expect(screen.getByTestId('partner-settings-save')).toBeEnabled();
  });

  it('an open org list re-reads after a save instead of keeping pre-save rows', async () => {
    const user = await renderPage('#security');
    await user.click(await screen.findByTestId('partner-settings-line-security.requireMfa-shadowed'));
    await screen.findByTestId('partner-settings-drilldown-row-o-1');
    const orgReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/settings-inheritance/orgs?')).length;
    expect(orgReads()).toBe(1);
    act(() => { invalidateInheritance(['security']); });
    await waitFor(() => expect(orgReads()).toBe(2));
    // The counts stay on screen while the tab refetches (no blink).
    expect(screen.getByTestId('partner-settings-line-security.requireMfa')).toBeInTheDocument();
  });

  describe('the search in an open org list', () => {
    const LONG = { ...ORGS, nextCursor: 'cur_1', total: 90 };
    const orgReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/settings-inheritance/orgs?'));
    const box = () => screen.findByTestId('partner-settings-drilldown-search');
    beforeEach(() => {
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) => (
        String(url).includes('/settings-inheritance/orgs?') ? json({ data: LONG }) : answer(url, init)));
    });
    const openAndSearch = async () => {
      const user = await renderPage('#security');
      await user.click(await screen.findByTestId('partner-settings-line-security.requireMfa-shadowed'));
      await user.type(await box(), 'alpha{Enter}');
      await waitFor(() => expect(orgReads().at(-1)).toContain('search=alpha'));
      await screen.findByTestId('partner-settings-drilldown-row-o-1');
      return user;
    };

    it('survives a save: the list is read again for it, and the box keeps the focus', async () => {
      await openAndSearch();
      const before = orgReads().length;
      act(() => { invalidateInheritance(['security']); });
      await waitFor(() => expect(orgReads()).toHaveLength(before + 1));
      expect(orgReads().at(-1)).toContain('search=alpha');
      expect(await box()).toHaveValue('alpha');
      expect(await box()).toHaveFocus();
    });

    it('survives the change between panel and drawer, both ways', async () => {
      await openAndSearch();
      const resize = (next: boolean) => act(() => {
        wide = next;
        for (const listener of [...media.listeners]) listener({ matches: next });
      });
      for (const [next, place] of [[true, 'partner-settings-side-panel'], [false, 'partner-settings-drilldown-drawer']] as const) {
        resize(next);
        const within_ = within(await screen.findByTestId(place));
        expect(await within_.findByTestId('partner-settings-drilldown-search')).toHaveValue('alpha');
        await within_.findByTestId('partner-settings-drilldown-row-o-1');
        expect(orgReads().at(-1)).toContain('search=alpha');
      }
      // Cleared after such a change, the box stays while the whole list is read.
      fireEvent.change(await box(), { target: { value: '' } });
      fireEvent.keyDown(await box(), { key: 'Enter' });
      expect(screen.getByTestId('partner-settings-drilldown-search')).toHaveValue('');
      await waitFor(() => expect(orgReads().at(-1)).not.toContain('search='));
    });

    it('is empty for another setting', async () => {
      wide = true;
      fetchMock.mockImplementation(((answer) => async (url: string, init?: RequestInit) => (
        url.endsWith('/settings-inheritance?tab=security')
          ? json({ data: { ...SECURITY, fields: SECURITY.fields.map((field) => ({ ...field, counts: { ownValue: 2, overrides: 0, shadowed: 2 } })) } })
          : answer(url, init)))(fetchMock.getMockImplementation()!) as never);
      const user = await openAndSearch();
      await user.click(screen.getByTestId('partner-settings-line-security.sessionTimeout-shadowed'));
      await waitFor(() => expect(orgReads().at(-1)).toContain('security.sessionTimeout'));
      expect(orgReads().at(-1)).not.toContain('search=');
      expect(await box()).toHaveValue('');
    });
  });

  it('switching tabs closes an open drill-down', async () => {
    const user = await renderPage('#security');
    await user.click(await screen.findByTestId('partner-settings-line-security.requireMfa-shadowed'));
    await screen.findByTestId('partner-settings-drilldown-drawer');
    window.location.hash = '#defaults';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => expect(screen.queryByTestId('partner-settings-drilldown-drawer')).toBeNull());
  });
});
