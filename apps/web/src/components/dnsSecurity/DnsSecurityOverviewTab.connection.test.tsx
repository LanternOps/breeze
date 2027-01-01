/** An organization without DNS filtering is not one without threats, and no access is not a failure. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, siteLimit } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), siteLimit: { now: 'none' } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
}));
// With a state, as the real one has: React then notices a call that is left out.
vi.mock('@/lib/siteLimit', async () => {
  const { useState } = await import('react');
  return { useSiteLimit: () => useState(siteLimit.now)[0], useCloseWhenSiteLimited: () => {} };
});

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DnsSecurityPage from './DnsSecurityPage';
import { answer, deferred, FAULTS, reads, refuse, serve, settle, type Handler } from '../security/readStatesTestKit';

const STATS = '/dns-security/stats';
const TOP = '/dns-security/top-blocked';
const INTEGRATIONS = '/dns-security/integrations';
const TITLE = 'No DNS filtering is connected for this organization';
const counted = (total: number): Handler => () =>
  answer({ summary: { totalQueries: total, blockedQueries: total, allowedQueries: 0, redirectedQueries: 0 }, allowedTraffic: 'all' });
const integrations = (...rows: object[]): Handler => () =>
  answer({ data: rows.map((row, i) => ({ id: `i${i}`, orgId: 'org-1', name: 'Main', provider: 'umbrella', isActive: true, lastSync: null, lastSyncStatus: null, lastSyncError: null, totalEventsProcessed: 12345, ...row })) });
let routes: Record<string, Handler>;
const mayDo = (...permissions: [string, string][]) =>
  useAuthStore.setState({ user: { id: 'u', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);
const inView = (currentOrgId: string | null) => useOrgStore.setState({ currentOrgId, allOrgs: currentOrgId === null } as never);

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.location.hash = '';
  siteLimit.now = 'none';
  mayDo(['*', '*']);
  useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Globex' }], organizationsLoaded: true } as never);
  inView('org-1');
  routes = { [STATS]: counted(0), [TOP]: () => answer({ data: [] }), [INTEGRATIONS]: integrations() };
  serve(fetchWithAuth, routes);
});
const quiet = () => screen.findByText('No blocked domains in the current window.');

describe('An organization without a DNS integration', () => {
  it('is said to have none, in place of zeros, and the link opens the integrations', async () => {
    window.location.hash = '#overview&range=last30d';
    render(<DnsSecurityPage />);
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.queryByTestId('dns-overview-blocked-value')).toBeNull();
    expect(screen.queryByText('No blocked domains in the current window.')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Open Integrations' }));
    expect(await screen.findByRole('button', { name: 'Add integration' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#integrations&range=last30d');
  });

  it.each([
    ['may not change integrations', () => mayDo(['devices', 'read'])],
    ['is limited to some sites', () => { siteLimit.now = 'limited'; }],
  ])('offers no link to who %s', async (_who, limit) => {
    limit();
    render(<DnsSecurityPage />);
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Integrations' })).toBeNull();
  });

  it('offers the link as soon as the permissions of the person are known', async () => {
    useAuthStore.setState({ user: { id: 'u' } } as never);
    render(<DnsSecurityPage />);
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Integrations' })).toBeNull();
    act(() => mayDo(['organizations', 'write']));
    expect(screen.getByRole('link', { name: 'Open Integrations' })).toBeInTheDocument();
  });

  it('counts an integration that is switched off as none, and keeps what was counted before', async () => {
    routes[INTEGRATIONS] = integrations({ isActive: false });
    routes[STATS] = counted(40);
    render(<DnsSecurityPage />);
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.getByTestId('dns-overview-blocked-value')).toHaveTextContent('40');
  });

  it('is said to have none also when it is the only one of the partner', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
    inView(null);
    render(<DnsSecurityPage />);
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
  });
});

describe('An organization is not said to have none', () => {
  it.each([
    ['with an active integration', integrations({})],
    ['with an integration for all organizations', integrations({ orgId: null })],
  ])('%s', async (_what, handler) => {
    routes[INTEGRATIONS] = handler;
    render(<DnsSecurityPage />);
    expect(await quiet()).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it.each([...FAULTS, ['an answer without a list', () => answer({})] as [string, Handler]])(
    'after %s: the page says what could not be read, and Retry reads it', async (_name, fault) => {
      routes[INTEGRATIONS] = fault;
      render(<DnsSecurityPage />);
      expect(await screen.findByTestId('dns-overview-error')).toHaveTextContent('Could not read whether DNS filtering is connected.');
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(screen.getByTestId('dns-overview-blocked-value')).toHaveTextContent('0');
      routes[INTEGRATIONS] = integrations();
      fireEvent.click(screen.getByTestId('dns-overview-retry'));
      expect(await screen.findByText(TITLE)).toBeInTheDocument();
    });

  it('while it is still read', async () => {
    const late = deferred<Response>();
    routes[INTEGRATIONS] = () => late.promise;
    render(<DnsSecurityPage />);
    await settle();
    expect(screen.queryByText(TITLE)).toBeNull();
    late.resolve(await integrations({})(''));
    expect(await quiet()).toBeInTheDocument();
  });

  it('with all organizations in view', async () => {
    inView(null);
    render(<DnsSecurityPage />);
    expect(await quiet()).toBeInTheDocument();
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(reads(fetchWithAuth, INTEGRATIONS)).toBe(0);
  });
});

it('a switch of the organization takes the numbers of the former one away, also a late answer', async () => {
  routes[INTEGRATIONS] = integrations({});
  routes[STATS] = counted(40);
  render(<DnsSecurityPage />);
  await waitFor(() => expect(screen.getByTestId('dns-overview-blocked-value')).toHaveTextContent('40'));
  const former = deferred<Response>();
  routes[STATS] = () => former.promise;
  fireEvent.change(screen.getByLabelText('Time range'), { target: { value: 'last24h' } });
  const next = deferred<Response>();
  routes[STATS] = () => next.promise;
  routes[INTEGRATIONS] = integrations({ orgId: 'org-2' });
  act(() => inView('org-2'));
  expect(screen.getByTestId('dns-overview-blocked-value')).toHaveTextContent('—');
  former.resolve(await counted(41)(''));
  await settle();
  expect(screen.getByTestId('dns-overview-blocked-value')).toHaveTextContent('—');
  next.resolve(await counted(7)(''));
  await waitFor(() => expect(screen.getByTestId('dns-overview-blocked-value')).toHaveTextContent('7'));
});

it('says that access is missing, without a Retry, a number or "not connected"', async () => {
  for (const url of [STATS, TOP, INTEGRATIONS]) routes[url] = refuse;
  render(<DnsSecurityPage />);
  expect(await screen.findByTestId('dns-overview-denied')).toHaveTextContent(/permission/);
  expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  expect(screen.queryByText(/Failed to load|Could not/)).toBeNull();
  expect(screen.queryByTestId('dns-overview-blocked-value')).toBeNull();
  expect(screen.queryByText(TITLE)).toBeNull();
});

it('the events of an integration are counted in total, not for a period', async () => {
  routes[INTEGRATIONS] = integrations({});
  window.location.hash = '#integrations';
  render(<DnsSecurityPage />);
  expect(await screen.findByRole('cell', { name: '12,345 in total' })).toBeInTheDocument();
});
