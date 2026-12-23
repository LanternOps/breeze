import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';

const ALL = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
const ONE = { ...ALL, scope: 'org', orgId: 'org-1' };
const state = vi.hoisted(() => ({ scope: null as unknown }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => state.scope, getOrgScope: () => state.scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => <div data-testid="stub-health" /> }));
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  state.scope = ALL;
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response('{}'));
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
  useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Contoso' }] as never });
});

describe('backup tabs with all organizations in view', () => {
  it('keeps the tab strip; a tab that needs one organization says so and offers it', async () => {
    render(<BackupDashboard />);
    expect(await screen.findByTestId('stub-health')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Snapshots/ }));
    const prompt = screen.getByTestId('org-required-state');
    expect(prompt).toHaveTextContent('The Snapshots tab works for one organization at a time');
    expect(screen.getByRole('button', { name: 'Contoso' })).toBeInTheDocument();
    expect(screen.queryByTestId('stub-health')).toBeNull();
    expect(window.location.hash).toBe('#snapshots');
    fireEvent.click(screen.getByRole('button', { name: /Overview/ }));
    expect(screen.getByTestId('stub-health')).toBeInTheDocument();
    // None of the reads that need an organization went out.
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('opens the tab of a link, and keeps it through the choice of an organization', async () => {
    window.location.hash = '#restore?snapshot=snap-1';
    const { rerender, unmount } = render(<BackupDashboard />);
    await waitFor(() => expect(screen.getByTestId('org-required-state')).toHaveTextContent('The Restore tab works for one organization'));
    expect(orgSwitchKeptHash()).toBe('restore?snapshot=snap-1');
    // The choice reaches the page before the switch asks what to keep.
    state.scope = ONE;
    rerender(<BackupDashboard />);
    expect(orgSwitchKeptHash()).toBe('restore?snapshot=snap-1');
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('keeps nothing between two organizations: the hash can name a snapshot of the first', () => {
    state.scope = ONE;
    window.location.hash = '#restore?snapshot=snap-1';
    render(<BackupDashboard />);
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('does not offer a tab that is not available', () => {
    render(<BackupDashboard />);
    expect(screen.queryByRole('button', { name: /Encryption/ })).toBeNull();
  });
});
