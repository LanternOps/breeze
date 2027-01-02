/** The tabs of the backup page, for what the role of the person can read. */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

const ALL = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
const ONE = { ...ALL, scope: 'org', orgId: 'org-1' };
const state = vi.hoisted(() => ({ scope: null as unknown }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => state.scope, getOrgScope: () => state.scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => <p>The health list</p> }));
vi.mock('./HypervDashboard', () => ({ default: () => <p>The machines</p> }));
vi.mock('./VMRestoreWizard', () => ({ default: () => <p>The restore</p> }));
vi.mock('./InstantBootStatus', () => ({ default: () => null }));
vi.mock('./SnapshotBrowser', () => ({ default: () => <p>The snapshots</p> }));
vi.mock('./MssqlDashboard', () => ({ default: () => <p>The SQL servers</p> }));
const session = vi.hoisted(() => ({ user: {} as Record<string, unknown>, tokens: null as unknown }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  // The read of the permissions, without an answer yet.
  fetchAndApplyPreferences: () => new Promise(() => {}),
  useAuthStore: Object.assign((select: (state: unknown) => unknown) => select(session), { getState: () => session }),
}));

/** `scope` null before the token is there. */
const signIn = (scope: string | null, ...grants: string[]) => {
  session.user = { permissions: grants.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })) };
  session.tokens = scope && { accessToken: `h.${btoa(JSON.stringify({ scope }))}.s` };
};
const tabs = () => screen.queryAllByRole('tab').map((tab) => tab.dataset.testid!.replace('backup-tab-', ''));

beforeEach(() => {
  window.location.hash = '';
  state.scope = ONE;
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async () => new Response(JSON.stringify({ data: {} })));
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_client_encryption'] });
});

describe.each([['one organization', ONE], ['all organizations', ALL]])('the backup tabs with %s in view', (_view, scope) => {
  beforeEach(() => { state.scope = scope; });

  const EVERY = ['overview', 'verification', 'profiles', 'snapshots', 'restore', 'mssql', 'hyperv', 'vault', 'sla', 'encryption', 'recovery-bootstrap'];
  // A user of an organization reads its overview, verification, vault and SLA with backup:read; above it they ask for organizations:read.
  it.each<[string, string | null, string[], string[]]>([
    ['everything', 'partner', ['*:*'], EVERY],
    ['everything, before the scope is known', null, ['*:*'], EVERY],
    ['the backups of the own organization', 'organization', ['backup:read'], EVERY.filter((tab) => tab !== 'mssql' && tab !== 'encryption')],
    ['the backups of a partner, but not its organizations', 'partner', ['backup:read'], ['profiles', 'snapshots', 'restore', 'hyperv', 'recovery-bootstrap']],
    ['the backups, before the scope is known', null, ['backup:read'], ['profiles', 'snapshots', 'restore', 'hyperv', 'recovery-bootstrap']],
    ['the organizations but not the backups', 'partner', ['organizations:read'], ['overview', 'verification', 'mssql', 'hyperv', 'vault', 'sla', 'encryption']],
    ['neither', 'partner', ['devices:read'], []],
  ])('a person who may read %s gets the tabs for that', async (_name, scope, grants, expected) => {
    signIn(scope, ...grants);
    render(<BackupDashboard />);
    expect(tabs()).toEqual(expected);
    // A strip without a tab is not there for a screen reader either.
    expect(!!screen.queryByRole('tablist')).toBe(expected.length > 0);
    // Without the scope the overview may still be theirs, so nothing is said yet.
    expect(!!screen.queryByTestId('backup-access-denied')).toBe(scope !== null && !expected.includes('overview'));
  });

  it('shows no tab and no refusal while the permissions are not known yet', () => {
    session.user = {};
    render(<BackupDashboard />);
    expect(tabs()).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a link to a tab the person does not have says "no access", and the strip still has one stop for the keyboard', async () => {
    signIn('organization', 'backup:read');
    window.location.hash = '#mssql';
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-access-denied')).toBeInTheDocument();
    expect(screen.queryByText('The SQL servers')).toBeNull();
    expect(screen.queryByRole('tab', { name: /SQL Server/ })).toBeNull();
    expect(screen.getAllByRole('tab').filter((tab) => tab.tabIndex === 0)).toEqual([screen.getByRole('tab', { name: 'Overview' })]);
    // No panel that names a tab which is not there.
    for (const element of document.querySelectorAll('[aria-labelledby], [aria-controls]')) {
      for (const name of ['aria-labelledby', 'aria-controls']) {
        const id = element.getAttribute(name);
        if (id) expect(document.getElementById(id), `${name}=${id}`).not.toBeNull();
      }
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    expect(screen.queryByTestId('backup-access-denied')).toBeNull();
    expect(screen.getByRole('tabpanel', { name: 'Overview' })).toBeInTheDocument();
  });
});

it.each([
  ['backup:read', true],
  ['devices:read', false],
])('with all organizations in view, the health list is there only with backup:read (%s)', (grant, shown) => {
  state.scope = ALL;
  signIn('partner', 'organizations:read', grant);
  render(<BackupDashboard />);
  expect(!!screen.queryByText('The health list')).toBe(shown);
  // Choosing an organization still opens the tab.
  expect(screen.getByTestId('org-required-state')).toBeInTheDocument();
});

describe('the Hyper-V tab, whose two parts ask for different permissions', () => {
  it.each<[string, string[], string[]]>([
    ['both', ['*:*'], ['The machines', 'The restore']],
    ['the backups only', ['backup:read'], ['The restore']],
    ['the organizations only', ['organizations:read'], ['The machines']],
  ])('a person who may read %s gets what they can read and no refusal beside it', async (_name, grants, expected) => {
    signIn('organization', ...grants);
    window.location.hash = '#hyperv';
    render(<BackupDashboard />);
    const panel = within(await screen.findByRole('tabpanel'));
    for (const text of expected) expect(await panel.findByText(text)).toBeInTheDocument();
    for (const text of ['The machines', 'The restore']) expect(!!panel.queryByText(text)).toBe(expected.includes(text));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows neither part while the permissions are not known yet', async () => {
    session.user = {};
    window.location.hash = '#hyperv';
    render(<BackupDashboard />);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(screen.queryByText(/^The (machines|restore)$/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
