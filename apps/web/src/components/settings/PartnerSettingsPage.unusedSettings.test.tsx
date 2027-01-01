import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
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

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

// What a partner stored while the page still offered these fields. The API
// returns the Slack URL and each webhook as a marker that keeps the stored value.
const UNUSED_NOTIFICATIONS = {
  fromAddress: 'noc@acme.test',
  replyTo: 'help@acme.test',
  useCustomSmtp: true,
  smtpHost: 'smtp.acme.test',
  smtpPort: 587,
  smtpUsername: 'mailer',
  smtpEncryption: 'tls',
  slackWebhookUrl: '********',
  slackChannel: '#ops-alerts',
  webhooks: ['********:0123456789abcdef'],
  preferences: { critical: { email: true } },
};
const PARTNER = {
  id: 'partner-1', name: 'Acme MSP', slug: 'acme', type: 'partner', plan: 'pro',
  createdAt: '2026-02-09T00:00:00.000Z',
  settings: {
    timezone: 'UTC',
    notifications: { ...UNUSED_NOTIFICATIONS, pushoverAppToken: '********', pushoverDefaultSound: 'pushover' },
    branding: { theme: 'dark', primaryColor: '#123456' },
  },
};

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

function route(sendingDomains: boolean) {
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    if (url === '/config') return json({ features: { sendingDomains } });
    if (url === '/orgs/partners/me') return json(PARTNER);
    if (url === '/partner/sending-domains') {
      return json({ capability: { supported: true, provider: 'fake', verifiesByDns: true, eligible: true, maxDomains: 3 }, domains: [], identities: [] });
    }
    return json({ data: [] });
  });
}

const savedBody = async () => {
  await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
  const patches = fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  expect(patches).toHaveLength(1);
  expect(patches[0]![0]).toBe('/orgs/partners/me');
  return JSON.parse(String(patches[0]![1]!.body));
};
const open = async (hash: string, title: string) => {
  window.history.replaceState(null, '', `/settings/partner${hash}`);
  render(<PartnerSettingsPage />);
  await waitFor(() => expect(screen.getByTestId('partner-settings-panel-heading')).toHaveTextContent(title));
};

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  useFeaturesStore.setState({ loaded: false, features: { ...useFeaturesStore.getState().features, sendingDomains: false } });
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false, adoptPartnerId: vi.fn() } as never);
});

describe('partner settings: fields that nothing uses are off the page', () => {
  it('the notifications tab is called after what is left and offers only the Pushover defaults', async () => {
    route(false);
    await open('#notifications', 'Pushover');
    expect(screen.getByTestId('partner-settings-tab-notifications')).toHaveTextContent('PushoverDefault keys, sound and priority');
    expect(screen.getByLabelText('Application Token')).toBeInTheDocument();
    for (const name of [/from address/i, /reply-to/i, /smtp/i, /slack/i, /encryption/i]) {
      expect(screen.queryByLabelText(name)).toBeNull();
    }
  });

  it('the branding tab offers no theme', async () => {
    route(false);
    await open('#branding', 'Branding');
    expect(screen.getByLabelText('Custom CSS')).toBeInTheDocument();
    expect(screen.queryByLabelText('Theme')).toBeNull();
  });
});

describe('partner settings: what is stored in the removed fields stays', () => {
  it('a saved Pushover default sends the removed notification fields exactly as they came', async () => {
    route(false);
    await open('#notifications', 'Pushover');
    expect(screen.getByTestId('partner-settings-save')).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Default Sound'), { target: { value: 'siren' } });
    fireEvent.click(screen.getByTestId('partner-settings-save'));

    expect(await savedBody()).toEqual({
      settings: { notifications: { ...PARTNER.settings.notifications, pushoverDefaultSound: 'siren' } },
    });
  });

  it('a saved branding change sends the stored theme exactly as it came', async () => {
    route(false);
    await open('#branding', 'Branding');
    expect(screen.getByTestId('partner-settings-save')).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Custom CSS'), { target: { value: 'a{}' } });
    fireEvent.click(screen.getByTestId('partner-settings-save'));

    expect(await savedBody()).toEqual({ settings: { branding: { theme: 'dark', primaryColor: '#123456', customCss: 'a{}' } } });
  });
});

describe('partner settings: where alerts and the sender are set now', () => {
  it('names alert delivery, and the sender tab opens with an unsaved Pushover edit kept', async () => {
    route(true);
    await open('#notifications', 'Pushover');
    const note = await screen.findByTestId('partner-notifications-elsewhere');
    expect(within(note).getByRole('link', { name: 'Open alert delivery' })).toHaveAttribute('href', '/alerts/delivery');
    const sender = await within(note).findByRole('link', { name: 'Sender Addresses' });
    expect(sender).toHaveAttribute('href', '/settings/partner#sending-domains');

    fireEvent.change(screen.getByLabelText('Default Sound'), { target: { value: 'siren' } });
    fireEvent.click(sender);
    await waitFor(() => expect(screen.getByTestId('partner-settings-panel-heading')).toHaveTextContent('Sender Addresses'));
    expect(window.location.hash).toBe('#sending-domains');

    fireEvent.click(screen.getByTestId('partner-settings-tab-notifications'));
    expect(await screen.findByLabelText('Default Sound')).toHaveValue('siren');
  });

  it('a person who cannot see the sender tab gets no link to it', async () => {
    route(false);
    await open('#notifications', 'Pushover');
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => url === '/config')).toBe(true));
    const note = screen.getByTestId('partner-notifications-elsewhere');
    expect(within(note).getAllByRole('link')).toHaveLength(1);
    expect(note).not.toHaveTextContent(/sender/i);
  });
});
