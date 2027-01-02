/** The agent versions are for the Defaults tab: they are read when it is opened (#14905). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: vi.fn(() => ({ scope: 'partner', orgId: null, partnerId: 'partner-1' })),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
  loginPathWithNext: () => '/login',
}));
vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/useCallerVerificationEnabled', () => ({ useCallerVerificationEnabled: () => false }));
vi.mock('../../stores/featuresStore', () => ({
  useFeaturesStore: Object.assign(
    (sel: (s: { loaded: boolean }) => unknown) => sel({ loaded: false }),
    { getState: () => ({ load: async () => {}, configOk: true, features: { sendingDomains: false } }) },
  ),
}));

const PARTNER = {
  id: 'partner-1', name: 'Acme MSP', slug: 'acme', type: 'partner', plan: 'pro', createdAt: '2026-02-09T00:00:00.000Z',
  settings: { timezone: 'UTC', dateFormat: 'MM/DD/YYYY', timeFormat: '12h', language: 'en', contact: {}, address: {} },
};
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: 'OK', json: async () => body }) as unknown as Response;
const inHeader = (partner: string) =>
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: partner, isLoading: false, adoptPartnerId: vi.fn() } as never);

let partnerWorks: boolean;
let version: string;
beforeEach(() => {
  partnerWorks = true;
  version = '1.2.3';
  window.location.hash = '';
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    if (url === '/orgs/partners/me') return partnerWorks ? json(PARTNER) : json({}, 500);
    if (url === '/agent-versions/pinnable') return json({ components: { agent: { versions: [version], promoted: [] }, watchdog: { versions: [], promoted: [] } } });
    return json({ data: [] });
  });
  inHeader('partner-1');
});
const asked = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === '/agent-versions/pinnable').length;
const opened = () => screen.findByTestId('partner-settings-panel-heading');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const open = async (tab: string) => { fireEvent.click(screen.getByTestId(`partner-settings-tab-${tab}`)); await settle(); };

describe('PartnerSettingsPage: the agent versions', () => {
  it('are not read for another tab, and once when Defaults is opened', async () => {
    render(<PartnerSettingsPage />);
    await opened();
    await settle();
    expect(asked()).toBe(0);
    await open('defaults');
    expect(asked()).toBe(1);
    expect(await screen.findAllByRole('option', { name: /1\.2\.3/ })).not.toHaveLength(0);
    await open('regional');
    await open('defaults');
    expect(asked()).toBe(1);
  });

  it('are read for an address that names Defaults', async () => {
    window.location.hash = '#defaults';
    render(<PartnerSettingsPage />);
    expect(await screen.findAllByRole('option', { name: /1\.2\.3/ })).not.toHaveLength(0);
    expect(asked()).toBe(1);
  });

  it('are read again after a change of the partner', async () => {
    window.location.hash = '#defaults';
    const { rerender } = render(<PartnerSettingsPage />);
    await settle();
    version = '4.5.6';
    inHeader('partner-2');
    rerender(<PartnerSettingsPage />);
    expect(await screen.findAllByRole('option', { name: /4\.5\.6/ })).not.toHaveLength(0);
    expect(screen.queryAllByRole('option', { name: /1\.2\.3/ })).toHaveLength(0);
    expect(asked()).toBe(2);
  });

  it('of the partner before are read again when Defaults is opened after the change', async () => {
    window.location.hash = '#defaults';
    const { rerender } = render(<PartnerSettingsPage />);
    await settle();
    await open('regional');
    version = '4.5.6';
    inHeader('partner-2');
    rerender(<PartnerSettingsPage />);
    await settle();
    expect(asked()).toBe(1);
    await open('defaults');
    expect(asked()).toBe(2);
    expect(await screen.findAllByRole('option', { name: /4\.5\.6/ })).not.toHaveLength(0);
  });

  it('are read by "Retry" after the settings could not be', async () => {
    partnerWorks = false;
    window.location.hash = '#defaults';
    render(<PartnerSettingsPage />);
    const retry = await screen.findByRole('button', { name: /retry|try again/i });
    expect(asked()).toBe(0);
    partnerWorks = true;
    fireEvent.click(retry);
    expect(await screen.findAllByRole('option', { name: /1\.2\.3/ })).not.toHaveLength(0);
    expect(asked()).toBe(1);
  });

  it('a saved pin is called unregistered only by an answer', async () => {
    let answer: (r: Response) => void = () => {};
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url === '/orgs/partners/me') return json({ ...PARTNER, settings: { ...PARTNER.settings, defaults: { agentVersionPins: { agent: '1.2.3', watchdog: 'latest' } } } });
      if (url === '/agent-versions/pinnable') return new Promise<Response>((resolve) => { answer = resolve; });
      return json({ data: [] });
    });
    window.location.hash = '#defaults';
    render(<PartnerSettingsPage />);
    const pin = await screen.findByTestId('agent-pin-partner-agent');
    expect(pin).toHaveValue('1.2.3');
    expect(pin).toHaveTextContent('1.2.3');
    expect(pin).not.toHaveTextContent(/unregistered/i);
    expect(screen.getByTestId('agent-pin-partner-watchdog')).toHaveValue('');
    await act(async () => answer(json({ components: { agent: { versions: ['4.5.6'], promoted: [] }, watchdog: { versions: [], promoted: [] } } })));
    expect(pin).toHaveTextContent(/1\.2\.3 \(unregistered\)/i);
  });

  it('that could not be read call no saved pin unregistered, and are asked for again when Defaults is opened again', async () => {
    let works = false;
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (url === '/orgs/partners/me') return json({ ...PARTNER, settings: { ...PARTNER.settings, defaults: { agentVersionPins: { agent: '1.2.3' } } } });
      if (url === '/agent-versions/pinnable') return works ? json({ components: { agent: { versions: ['1.2.3', '4.5.6'], promoted: [] }, watchdog: { versions: [], promoted: [] } } }) : json({}, 500);
      return json({ data: [] });
    });
    window.location.hash = '#defaults';
    render(<PartnerSettingsPage />);
    const pin = await screen.findByTestId('agent-pin-partner-agent');
    await settle();
    expect(pin).toHaveValue('1.2.3');
    expect(pin).not.toHaveTextContent(/unregistered/i);
    expect(asked()).toBe(1);
    works = true;
    await open('company');
    await open('defaults');
    expect(asked()).toBe(2);
    expect(screen.getByTestId('agent-pin-partner-agent')).toHaveTextContent('4.5.6');
  });

  it('are read for the partner of now also after an address without a tab, which leaves Defaults open', async () => {
    window.location.hash = '#defaults';
    const { rerender } = render(<PartnerSettingsPage />);
    await settle();
    await act(async () => { window.location.hash = ''; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    version = '4.5.6';
    inHeader('partner-2');
    rerender(<PartnerSettingsPage />);
    expect(await screen.findAllByRole('option', { name: /4\.5\.6/ })).not.toHaveLength(0);
  });
});
