import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import BreezeDefaultsPage from './BreezeDefaultsPage';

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
    // The remote_access card's boolean settings render via summarize() as
    // "<key>: on" — exercises the boolean→on/off + key-humanization branch.
    await waitFor(() => expect(screen.getByText('Remote Access')).toBeInTheDocument());
    expect(screen.getByText('webrtc desktop: on')).toBeInTheDocument();
  });

  it('lists every setting of a default, also those inside a group', async () => {
    render(<BreezeDefaultsPage />);
    const card = (await screen.findByText('Remote Access')).closest('.rounded-lg')!;
    expect(card.querySelectorAll('li')).toHaveLength(8);
    expect(card).toHaveTextContent('allowed ports: 2 items');
    expect(screen.getByText('timezone auto fix: off')).toBeInTheDocument();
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
});
