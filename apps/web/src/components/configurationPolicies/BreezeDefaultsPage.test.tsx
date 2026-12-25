import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import BreezeDefaultsPage from './BreezeDefaultsPage';

const auth = vi.hoisted(() => ({ permissions: undefined as { resource: string; action: string }[] | undefined }));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: auth.permissions } }),
  fetchWithAuth: vi.fn(async () => ({
    ok: true,
    json: async () => ({
      features: [
        { featureType: 'remote_access', label: 'Remote Access', applied: true,
          inlineSettings: {
            webrtcDesktop: true, vncRelay: true, remoteTools: true, clipboardHostToViewer: false,
            clipboardViewerToHost: true, audioHostToViewer: false, enableProxy: true, maxConcurrentTunnels: 5,
          }, behavior: 'Remote Desktop, VNC, and Remote Tools are ON by default; session limits apply.' },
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
    // Every remote-access switch is shown, sound and the proxy included.
    expect(screen.getByText('audio host to viewer: off')).toBeInTheDocument();
    expect(screen.getByText('enable proxy: on')).toBeInTheDocument();
  });
});
