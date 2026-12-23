import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';

const scope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => <div data-testid="stub-health" /> }));
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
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
    const { unmount } = render(<BackupDashboard />);
    await waitFor(() => expect(screen.getByTestId('org-required-state')).toHaveTextContent('The Restore tab works for one organization'));
    expect(orgSwitchKeptHash()).toBe('restore?snapshot=snap-1');
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('does not offer a tab that is not available', () => {
    render(<BackupDashboard />);
    expect(screen.queryByRole('button', { name: /Encryption/ })).toBeNull();
  });
});
