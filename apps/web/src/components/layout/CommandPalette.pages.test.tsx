import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const navigateToMock = vi.hoisted(() => vi.fn(async () => 'soft' as const));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('../../lib/authScope', async (importOriginal) => {
  const claims = { scope: 'partner' };
  return {
    ...(await importOriginal<typeof import('../../lib/authScope')>()),
    getJwtClaims: () => claims,
    useJwtClaims: () => ({ status: 'resolved', claims }),
  };
});
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

import CommandPalette from './CommandPalette';
import { i18n } from '../../lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';

const DEVICE = '0f0e0d0c-0b0a-4908-8706-050403020100';
const ORG = '1f0e0d0c-0b0a-4908-8706-050403020100';
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

let correlation: () => Promise<Response>;
function setFeatures(over: Record<string, boolean>) {
  useFeaturesStore.setState((state) => ({ features: { ...state.features, ...over } }));
}
function open() {
  render(<CommandPalette />);
  act(() => { useUiStore.getState().openCommandPalette(); });
}
const search = (q: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value: q } });
function titlesIn(section: 'pages' | 'settings'): string[] {
  const el = screen.queryByTestId(`palette-section-${section}`);
  return el ? within(el).getAllByTestId('palette-item-title').map((e) => e.textContent ?? '') : [];
}

const initialFeatures = useFeaturesStore.getState().features;
beforeEach(async () => {
  correlation = async () => json({ mlFeatureFlags: {} });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async (url: string) =>
    url.includes('/config/ml-feature-flags') ? correlation() : json({ results: [] }));
  navigateToMock.mockClear();
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  useOrgStore.setState({ currentOrgId: null });
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false, canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] },
  } as never);
  await i18n.changeLanguage('en');
});
afterEach(() => {
  useFeaturesStore.setState({ features: initialFeatures });
  window.history.replaceState(null, '', '/');
});

describe('CommandPalette: pages and tabs in no menu (#14905)', () => {
  it.each([
    ['held versions', '/patches#held-versions'],
    ['webhooks', '/integrations#webhooks'],
  ])('Enter on %s opens that tab', (name, href) => {
    open();
    search(name);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigateToMock).toHaveBeenCalledWith(href);
  });

  it('finds Unassigned devices while pre-assignment is on, and not while it is off', () => {
    open();
    search('unassigned devices');
    expect(titlesIn('pages')).toEqual([]);
    act(() => setFeatures({ preAssignmentEnrollment: true }));
    expect(titlesIn('pages')[0]).toBe('Unassigned Devices');
  });

  it('finds Vendor updates only while the server has them', () => {
    open();
    search('vendor updates');
    expect(titlesIn('pages')).not.toContain('Vendor updates');
    act(() => setFeatures({ vendorUpdates: true }));
    expect(titlesIn('pages')[0]).toBe('Vendor updates');
  });

  it('puts Settings first when the better match is there', () => {
    open();
    search('billing');
    const sections = screen.getAllByTestId(/^palette-section-(pages|settings)$/).map((el) => el.dataset.testid);
    expect(sections).toEqual(['palette-section-settings', 'palette-section-pages']);
    expect(titlesIn('settings')[0]).toBe('Billing');
  });

  it('on an open device, the name of a tab switches to it', () => {
    window.history.replaceState(null, '', `/devices/${DEVICE}`);
    open();
    search('boot performance');
    fireEvent.click(within(screen.getByTestId('palette-section-pages')).getByRole('button', { name: /Boot performance/ }));
    expect(window.location.hash).toBe('#boot-performance');
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('elsewhere, the name of a device tab leads to the devices and says why', () => {
    open();
    search('boot performance');
    const hit = within(screen.getByTestId('palette-section-pages')).getByRole('button', { name: /Devices/ });
    expect(hit).toHaveTextContent('Open a device, then Boot performance');
    fireEvent.click(hit);
    expect(navigateToMock).toHaveBeenCalledWith('/devices');
  });
});

describe('CommandPalette: with an organization in the header', () => {
  beforeEach(() => { useOrgStore.setState({ currentOrgId: ORG, organizations: [{ id: ORG, name: 'Acme' }] as never }); });
  afterEach(() => { useOrgStore.setState({ organizations: [] }); });

  it('Enter on "branding" opens the branding of the partner', () => {
    open();
    search('branding');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigateToMock).toHaveBeenCalledWith('/settings/partner#branding');
  });

  it('says whose settings the others are', () => {
    open();
    search('branding');
    expect(screen.getByTestId('palette-section-pages')).toHaveTextContent('Organization Settings · Acme');
  });
});

describe('CommandPalette: Alert Correlations follows the switch of the organization', () => {
  it('is hidden until the answer, then offered', async () => {
    useOrgStore.setState({ currentOrgId: ORG });
    let answer!: (value: Response) => void;
    correlation = () => new Promise((resolve) => { answer = resolve; });
    open();
    search('correlations');
    expect(titlesIn('pages')).not.toContain('Alert Correlations');
    await act(async () => { answer(json({ mlFeatureFlags: { 'ml.alert_correlation.enabled': { enabled: true } } })); });
    await waitFor(() => expect(titlesIn('pages')[0]).toBe('Alert Correlations'));
  });

  it('stays hidden while it is switched off', async () => {
    useOrgStore.setState({ currentOrgId: ORG });
    let read = false;
    correlation = async () => { read = true; return json({ mlFeatureFlags: { 'ml.alert_correlation.enabled': { enabled: false } } }); };
    open();
    await waitFor(() => expect(read).toBe(true));
    await act(async () => {});
    search('correlations');
    expect(titlesIn('pages')).not.toContain('Alert Correlations');
  });

  const asked = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes('ml-feature-flags')).length;

  it('asks once, however often the palette is opened within a minute', async () => {
    useOrgStore.setState({ currentOrgId: ORG });
    open();
    await act(async () => {});
    act(() => { useUiStore.setState({ isCommandPaletteOpen: false }); });
    await act(async () => { useUiStore.getState().openCommandPalette(); });
    expect(asked()).toBe(1);
  });

  it('forgets the answer of the former organization', async () => {
    useOrgStore.setState({ currentOrgId: ORG });
    open();
    search('correlations');
    await waitFor(() => expect(titlesIn('pages')).toContain('Alert Correlations'));
    correlation = () => new Promise(() => {});
    act(() => { useOrgStore.setState({ currentOrgId: DEVICE }); });
    expect(titlesIn('pages')).not.toContain('Alert Correlations');
  });

  it('asks nothing before the palette is opened', () => {
    useOrgStore.setState({ currentOrgId: ORG });
    render(<CommandPalette />);
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes('ml-feature-flags'))).toBe(false);
  });
});
