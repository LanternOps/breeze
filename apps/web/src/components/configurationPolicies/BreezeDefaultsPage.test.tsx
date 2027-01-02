import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { applyLocale, i18n } from '@/lib/i18n';
import BreezeDefaultsPage from './BreezeDefaultsPage';
import { BREEZE_DEFAULTS_TEXTS } from './breezeDefaultsTexts';
import { fetchWithAuth } from '../../stores/auth';
import policies from '../../locales/en/policies.json';

const auth = vi.hoisted(() => ({ permissions: undefined as { resource: string; action: string }[] | undefined }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: auth.permissions } }),
  fetchWithAuth: vi.fn(async () => ({
    ok: true,
    json: async () => ({
      features: [
        { featureType: 'remote_access', label: 'Remote Access', applied: true,
          inlineSettings: { webrtcDesktop: true, vncRelay: true, remoteTools: true, clipboard: 'both', idleTimeoutMinutes: 5, maxSessions: 1, sessionPrompt: 'off', allowedPorts: [1, 2] }, behavior: 'Remote Desktop, VNC, and Remote Tools are ON by default; session limits apply.' },
        { featureType: 'pam', label: 'Privileged Access', applied: true, inlineSettings: { uacInterceptionEnabled: false }, behavior: 'UAC elevation capture is OFF by default (opt-in via a policy).' },
        { featureType: 'time_sync', label: 'Time Sync', applied: false, inlineSettings: { enabled: false, timezone: { autoFix: false } }, behavior: 'Expected timezone follows the site.' },
        { featureType: 'patch', label: 'Patches', applied: false, inlineSettings: null, behavior: 'Not enforced — no patch deployments are created from policy.' },
      ],
    }),
  })),
}));

describe('BreezeDefaultsPage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the applied remote access default and its behavior', async () => {
    render(<BreezeDefaultsPage />);
    await waitFor(() => expect(screen.getByText('Remote Access')).toBeInTheDocument());
    expect(screen.getByText(/Remote Desktop, VNC, and Remote Tools are ON/)).toBeInTheDocument();
  });

  it('renders a not-enforced feature and a create-override link', async () => {
    render(<BreezeDefaultsPage />);
    await waitFor(() => expect(screen.getByText('Patches')).toBeInTheDocument());
    // Two matches expected: the "Not enforced" badge AND the behavior paragraph
    // ("Not enforced — ..."). >= 2 guards against the applied-branch badge silently
    // disappearing while the behavior text still renders.
    expect(screen.getAllByText(/Not enforced/).length).toBeGreaterThanOrEqual(2);
    const links = screen.getAllByRole('link', { name: /create override/i });
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(links[0]).toHaveAttribute('href', expect.stringContaining('/configuration-policies/new'));
  });

  it('offers no override to a user who may not write policies', async () => {
    auth.permissions = [{ resource: 'devices', action: 'read' }];
    render(<BreezeDefaultsPage />);
    await waitFor(() => expect(screen.getByText('Patches')).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: /create override/i })).toBeNull();
    auth.permissions = undefined;
  });

  it('summarizes inlineSettings into human-readable lines', async () => {
    render(<BreezeDefaultsPage />);
    await waitFor(() => expect(screen.getByText('Remote Access')).toBeInTheDocument());
    expect(screen.getByText('WebRTC desktop: on')).toBeInTheDocument();
  });

  it('lists every setting of a default, also those inside a group', async () => {
    render(<BreezeDefaultsPage />);
    const card = (await screen.findByText('Remote Access')).closest('.rounded-lg')!;
    expect(card.querySelectorAll('li')).toHaveLength(8);
    expect(card).toHaveTextContent('allowed ports: 2 items');
    expect(screen.getByText('Correct the time zone automatically: off')).toBeInTheDocument();
  });

  it('does not call a default active when all it does is stay off', async () => {
    render(<BreezeDefaultsPage />);
    const card = (await screen.findByText('Privileged Access')).closest('.rounded-lg')!;
    expect(card).toHaveTextContent('Off by default');
    expect(card).not.toHaveTextContent('Active default');
    expect(screen.getByText('Remote Access').closest('.rounded-lg')).toHaveTextContent('Active default');
  });

  it('leads back to the policies, and finds a feature by its name', async () => {
    render(<BreezeDefaultsPage />);
    await screen.findByText('Remote Access');
    expect(screen.getByRole('heading', { level: 1, name: 'Breeze Defaults' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configuration Policies' })).toHaveAttribute('href', '/configuration-policies');
    fireEvent.change(screen.getByTestId('breeze-defaults-search'), { target: { value: 'patch' } });
    expect(screen.queryByText('Remote Access')).toBeNull();
    expect(screen.getByText('Patches')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('breeze-defaults-search'), { target: { value: 'zzz' } });
    fireEvent.click(screen.getByTestId('breeze-defaults-no-match-clear-filters'));
    expect(screen.getByText('Remote Access')).toBeInTheDocument();
  });

  it('names features, what they do and their settings in the language of the person, and finds them by it', async () => {
    await applyLocale('de-DE');
    render(<BreezeDefaultsPage />);
    const card = (await screen.findByText('Fernzugriff')).closest('.rounded-lg')!;
    expect(card).toHaveTextContent('sind standardmäßig EINGESCHALTET');
    expect(card).toHaveTextContent('Remote-Tools: ein');
    expect(screen.queryByText(/Remote Access|by default|^Patches: |: on$/)).toBeNull();
    fireEvent.change(screen.getByTestId('breeze-defaults-search'), { target: { value: 'fernzugriff' } });
    expect(screen.getByText('Fernzugriff')).toBeInTheDocument();
    expect(screen.queryByText('Privilegierter Zugriff')).toBeNull();
    await i18n.changeLanguage('en');
  });

  it('shows the words of the server for a default that changed there, and for an unknown feature or setting', async () => {
    await applyLocale('de-DE');
    vi.mocked(fetchWithAuth).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ features: [
        { featureType: 'pam', label: 'Privileged Access', applied: true, inlineSettings: {}, behavior: 'Now ON by default.' },
        { featureType: 'new_thing', label: 'New thing', applied: true, inlineSettings: { someNewSwitch: true }, behavior: 'Does things.' },
      ] }),
    } as never);
    render(<BreezeDefaultsPage />);
    expect(await screen.findByText('Now ON by default.')).toBeInTheDocument();
    expect(screen.getByText('New thing')).toBeInTheDocument();
    expect(screen.getByText('some new switch: ein')).toBeInTheDocument();
    await i18n.changeLanguage('en');
  });

  // See breezeDefaultsTexts.ts for what is changed together.
  it('the English texts of the catalog are, feature by feature, those the API sends', () => {
    expect(policies.configurationPolicies.breezeDefaultsPage.behaviors).toEqual(BREEZE_DEFAULTS_TEXTS);
  });

  it.each(['de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])('%s shows no English text for any default', async (locale) => {
    await applyLocale(locale as 'de-DE');
    vi.mocked(fetchWithAuth).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ features: Object.entries(BREEZE_DEFAULTS_TEXTS).map(([featureType, behavior]) => ({ featureType, label: featureType, applied: false, inlineSettings: null, behavior })) }),
    } as never);
    render(<BreezeDefaultsPage />);
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 4 })).toHaveLength(Object.keys(BREEZE_DEFAULTS_TEXTS).length));
    for (const text of Object.values(BREEZE_DEFAULTS_TEXTS)) expect(screen.queryByText(text)).toBeNull();
    await i18n.changeLanguage('en');
  });

  describe('a failed read, when the language comes after it', () => {
    afterEach(() => applyLocale('en'));
    it.each([
      ['an error of the server', { ok: false, status: 503, statusText: 'Down' }, 'Server error', 'Serverfehler'],
      ['an answer without features', { ok: true, json: async () => ({}) }, 'invalid response', 'ungültige Antwort'],
    ])('%s is said in that language', async (_name, res, english, german) => {
      vi.mocked(fetchWithAuth).mockResolvedValueOnce(res as unknown as Response);
      render(<BreezeDefaultsPage />);
      expect(await screen.findByText(new RegExp(english, 'i'))).toBeInTheDocument();
      await act(() => applyLocale('de-DE'));
      expect(screen.getByText(new RegExp(german))).toBeInTheDocument();
      expect(screen.queryByText(new RegExp(english, 'i'))).toBeNull();
    });
  });
});
