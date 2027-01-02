import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseListHash } from '../shared/list/useListHashState';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


const ALL = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
const ONE = { ...ALL, scope: 'org', orgId: 'org-1' };
const state = vi.hoisted(() => ({ scope: null as unknown }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => state.scope, getOrgScope: () => state.scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => <div data-testid="stub-health" /> }));
const session = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(session),
}));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  state.scope = ALL;
  session.user = {};
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response('{}'));
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
  useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Contoso' }] as never });
});

describe('backup tabs with all organizations in view', () => {
  it('keeps the tab strip; a tab that needs one organization says so and offers it', async () => {
    render(<BackupDashboard />);
    expect(await screen.findByTestId('stub-health')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Snapshots/ }));
    const prompt = screen.getByTestId('org-required-state');
    expect(prompt).toHaveTextContent('The Snapshots tab works for one organization at a time');
    expect(screen.getByRole('button', { name: 'Contoso' })).toBeInTheDocument();
    expect(screen.queryByTestId('stub-health')).toBeNull();
    expect(window.location.hash).toBe('#snapshots');
    fireEvent.click(screen.getByRole('tab', { name: /Overview/ }));
    expect(screen.getByTestId('stub-health')).toBeInTheDocument();
    // None of the reads that need an organization went out.
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('lists the profiles of all organizations without a choice of one', async () => {
    session.user = { permissions: [{ resource: '*', action: '*' }] };
    window.location.hash = '#profiles';
    render(<BackupDashboard />);
    expect(await screen.findByText('No backup profiles yet')).toBeInTheDocument();
    expect(screen.queryByTestId('org-required-state')).toBeNull();
  });

  it.each([ALL, ONE])('asks before another tab or another address drops the text typed in a profile', async (scope) => {
    state.scope = scope;
    session.user = { permissions: [{ resource: '*', action: '*' }] };
    vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({
      data: [{ id: 'p1', orgId: 'org-1', partnerId: null, name: 'Server', selections: {}, isActive: true, inUseByPolicies: 0 }],
    })));
    window.location.hash = '#profiles&profile=p1';
    render(<BackupDashboard />);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Typed' } });
    fireEvent.click(screen.getByRole('tab', { name: /Overview/ }));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Typed');
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    window.location.hash = '#profiles';
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Typed');
  });

  it.each([ALL, ONE])('says that access is missing on a tab the role cannot read, and asks for nothing', async (scope) => {
    state.scope = scope;
    session.user = { permissions: [{ resource: 'devices', action: 'read' }] };
    window.location.hash = '#snapshots';
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-access-denied')).toBeInTheDocument();
    expect(screen.queryByText(/try again|retry/i)).toBeNull();
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('snapshots'))).toEqual([]);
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

  it('keeps the status filter of the job list between two organizations, and nothing that belongs to the first', () => {
    const failed = { field: 'status', operator: 'equals' as const, value: 'failed' };
    const filter = encodeListFilter({ operator: 'AND', conditions: [failed, { field: 'config', operator: 'equals', value: 'Nightly' }] });
    state.scope = ONE;
    window.location.hash = `#overview&job=job-1&q=server&filters=${filter}`;
    render(<BackupDashboard />);
    const kept = orgSwitchKeptHash()!;
    expect(kept).toMatch(/^filters=[\w-]+$/);
    expect(parseListHash(kept).filter?.conditions).toEqual([failed]);
  });

  it.each(['mssql&class=failed', 'overview&job=job-1', 'overview&config=Nightly'])('keeps nothing of #%s between two organizations', (hash) => {
    state.scope = ONE;
    window.location.hash = hash;
    render(<BackupDashboard />);
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('does not offer a tab that is not available', () => {
    render(<BackupDashboard />);
    expect(screen.queryByRole('button', { name: /Encryption/ })).toBeNull();
  });
});
