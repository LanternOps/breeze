import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, flags } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), flags: { edr: true } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/featureFlags')>()),
  get ENABLE_EDR_INTEGRATIONS() { return flags.edr; },
}));

import type { EdrStatusProviderSummary } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import EdrSummaryPanel from './EdrSummaryPanel';
import { answer, reads, serve } from './readStatesTestKit';
import { filterOf } from './threats/findingFilters';
import { findingsHref } from './threats/findingLinks';

const SYNCED = '2026-12-01T10:00:00.000Z';
const NO_S1 = { integration: null, summary: { totalAgents: 0, mappedDevices: 0, infectedAgents: 0, activeThreats: 0, highOrCriticalThreats: 0, pendingActions: 0, reportedThreatCount: 0 } };
const S1 = { integration: { id: 'i1' }, summary: { totalAgents: 10, mappedDevices: 8, infectedAgents: 2, activeThreats: 3, highOrCriticalThreats: 1, pendingActions: 0, reportedThreatCount: 5 } };
const NO_HUNTRESS = { integration: null, coverage: { totalAgents: 0, mappedAgents: 0, unmappedAgents: 0, offlineAgents: 0 }, incidents: { open: 0 } };
const HUNTRESS = { integration: { id: 'h1' }, coverage: { totalAgents: 12, mappedAgents: 9, unmappedAgents: 3, offlineAgents: 1 }, incidents: { open: 4 } };

const provider = (over: Partial<EdrStatusProviderSummary> = {}): EdrStatusProviderSummary => ({
  provider: 'bitdefender', label: 'Bitdefender GravityZone', connectionId: 'c1', connectionStatus: 'connected',
  tenantsMapped: 4, tenantsUnmapped: 0, tenantsStale: 0, tenantsFailed: 0, tenantsPending: 0,
  endpoints: 1250, linkedEndpoints: 1200, unhealthyEndpoints: 0, openDetections: 7, lastDetectionSyncAt: SYNCED, ...over,
});
/** What a person of one organization gets: nothing about the connection. */
const ofOrganization = (): EdrStatusProviderSummary => ({
  provider: 'bitdefender', label: 'Bitdefender GravityZone', endpoints: 12, linkedEndpoints: 12, unhealthyEndpoints: 1, openDetections: 0, lastDetectionSyncAt: null,
});
const status = (providers: EdrStatusProviderSummary[], partial = false) =>
  ({ data: { providers, integrations: [], coverage: { orgsWithEdr: 1, partial, notes: partial ? ['A note of the server.'] : [] } } });

let routes: Record<string, () => Response>;
const card = () => screen.findByTestId('edr-provider-bitdefender-c1');
/** The facts of the card, as a person reads them. */
const facts = (el: HTMLElement) =>
  Object.fromEntries([...el.querySelectorAll('dl > div')].map((row) => [row.querySelector('dt')!.textContent, row.querySelector('dd')!.textContent]));

const threatsLink = () => screen.queryByRole('link', { name: 'Show the open threats of these providers' });

beforeEach(() => {
  flags.edr = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  routes = {
    '/s1/status': () => answer(NO_S1),
    '/huntress/status': () => answer(NO_HUNTRESS),
    '/edr/security-agents/coverage': () => answer({ summary: [], data: [] }),
    '/edr/status': () => answer(status([provider()])),
  };
  serve(fetchWithAuth, routes);
});

describe('a card for every provider', () => {
  it('healthy', async () => {
    render(<EdrSummaryPanel />);
    const el = await card();
    expect(el).toHaveTextContent('Bitdefender GravityZone');
    expect(el).toHaveTextContent('Connected');
    expect(facts(el)).toEqual({ Endpoints: '1,250', Unhealthy: '0', 'Customers without a mapping': '0', 'Last sync': formatDateTime(SYNCED) });
    expect(screen.queryByTestId('edr-providers-partial')).toBeNull();
    expect(threatsLink()).toHaveAttribute('href', findingsHref(filterOf({ source: ['bitdefender'] })));
  });

  it('stale', async () => {
    routes['/edr/status'] = () => answer(status([provider({ tenantsStale: 2, unhealthyEndpoints: 5 })], true));
    render(<EdrSummaryPanel />);
    expect(facts(await card())).toMatchObject({ Unhealthy: '5', 'Customers with an old sync': '2' });
  });

  it('customers whose first sync is still to come', async () => {
    routes['/edr/status'] = () => answer(status([provider({ tenantsPending: 3 })], true));
    render(<EdrSummaryPanel />);
    expect(facts(await card())).toMatchObject({ 'Customers waiting for a first sync': '3' });
  });

  it('failed sync', async () => {
    routes['/edr/status'] = () => answer(status([provider({ connectionStatus: 'error', tenantsFailed: 1 })], true));
    render(<EdrSummaryPanel />);
    const el = await card();
    expect(el).toHaveTextContent('Error');
    expect(facts(el)).toMatchObject({ 'Customers with a failed sync': '1' });
  });

  it('sign-in needed again, and never synchronized', async () => {
    routes['/edr/status'] = () => answer(status([provider({ connectionStatus: 'reauth_required', lastDetectionSyncAt: null })], true));
    render(<EdrSummaryPanel />);
    const el = await card();
    expect(el).toHaveTextContent('Sign in again');
    expect(facts(el)).toMatchObject({ 'Last sync': 'Never' });
  });

  it('customers without a mapping, with the note that something can be missing', async () => {
    routes['/edr/status'] = () => answer(status([provider({ tenantsUnmapped: 3 })], true));
    render(<EdrSummaryPanel />);
    expect(facts(await card())).toMatchObject({ 'Customers without a mapping': '3' });
    expect(screen.getByTestId('edr-providers-partial')).toHaveTextContent('Breeze may not have everything that these providers found.');
    // Its sentences are English whatever the person reads.
    expect(screen.queryByText('A note of the server.')).toBeNull();
  });

  it('two providers have a card each', async () => {
    routes['/edr/status'] = () => answer(status([provider(), provider({ provider: 'emsisoft', label: 'Emsisoft', connectionId: 'c2' })]));
    render(<EdrSummaryPanel />);
    await card();
    expect(screen.getByTestId('edr-provider-emsisoft-c2')).toHaveTextContent('Emsisoft');
    // The link opens the threats of the providers that are shown.
    expect(threatsLink()).toHaveAttribute('href', findingsHref(filterOf({ source: ['bitdefender', 'emsisoft'] })));
  });

  it('two connections of one provider are one source', async () => {
    routes['/edr/status'] = () => answer(status([provider(), provider({ connectionId: 'c2' })]));
    render(<EdrSummaryPanel />);
    await card();
    expect(threatsLink()).toHaveAttribute('href', findingsHref(filterOf({ source: ['bitdefender'] })));
  });

  it('a provider that the threat list cannot be asked for has no link', async () => {
    routes['/edr/status'] = () => answer(status([provider({ provider: 'later' as never, label: 'Later EDR' })]));
    render(<EdrSummaryPanel />);
    expect(await screen.findByTestId('edr-provider-later-c1')).toHaveTextContent('Later EDR');
    expect(threatsLink()).toBeNull();
  });

  it('a person of one organization reads nothing about a connection, and no "Never"', async () => {
    routes['/edr/status'] = () => answer(status([ofOrganization()], true));
    render(<EdrSummaryPanel />);
    const el = await screen.findByTestId('edr-provider-bitdefender-org');
    expect(facts(el)).toEqual({ Endpoints: '12', Unhealthy: '1' });
    expect(el).not.toHaveTextContent('Connected');
  });
});

describe('no provider', () => {
  it('no card and no gap', async () => {
    routes['/edr/status'] = () => answer(status([], true));
    const { container } = render(<EdrSummaryPanel />);
    await waitFor(() => expect(screen.queryByText(/loading/i)).toBeNull());
    expect(container).toBeEmptyDOMElement();
  });

  it('leaves the other cards as they are', async () => {
    routes['/s1/status'] = () => answer(S1);
    routes['/edr/status'] = () => answer(status([], true));
    render(<EdrSummaryPanel />);
    await screen.findByTestId('edr-card-s1-active-threats');
    expect(screen.queryByTestId('edr-providers')).toBeNull();
    expect(screen.queryByTestId('edr-providers-partial')).toBeNull();
  });
});

describe('a read that failed', () => {
  beforeEach(() => {
    routes['/s1/status'] = () => answer(S1);
    routes['/huntress/status'] = () => answer(HUNTRESS);
  });

  it('403 shows "no access", without Retry, and the other cards still show', async () => {
    routes['/edr/status'] = () => answer({ error: 'Forbidden' }, 403);
    render(<EdrSummaryPanel />);
    expect(await screen.findByTestId('edr-framework-denied')).toHaveTextContent('You do not have access to the status of the other EDR providers.');
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.getByTestId('edr-card-s1-active-threats')).toBeInTheDocument();
    expect(screen.getByTestId('edr-card-huntress-open-incidents')).toBeInTheDocument();
  });

  it('an error shows Retry, which reads only that again, and the other cards still show', async () => {
    routes['/edr/status'] = () => answer(null, 500);
    render(<EdrSummaryPanel />);
    expect(await screen.findByTestId('edr-framework-failed')).toHaveTextContent('The status of the other EDR providers could not be loaded.');
    expect(screen.getByTestId('edr-card-s1-active-threats')).toBeInTheDocument();
    expect(screen.getByTestId('edr-card-huntress-open-incidents')).toBeInTheDocument();
    routes['/edr/status'] = () => answer(status([provider()]));
    fireEvent.click(screen.getByTestId('edr-framework-retry'));
    await card();
    expect(screen.queryByTestId('edr-framework-failed')).toBeNull();
    expect([reads(fetchWithAuth, '/s1/status'), reads(fetchWithAuth, '/edr/status')]).toEqual([1, 2]);
  });

  it('everything failed: one error, whose Retry reads everything', async () => {
    for (const path of ['/s1/status', '/huntress/status', '/edr/status']) routes[path] = () => answer(null, 500);
    render(<EdrSummaryPanel />);
    const error = await screen.findByTestId('edr-summary-error');
    expect(screen.queryByTestId('edr-framework-failed')).toBeNull();
    routes['/s1/status'] = () => answer(S1);
    routes['/huntress/status'] = () => answer(NO_HUNTRESS);
    routes['/edr/status'] = () => answer(status([provider()]));
    fireEvent.click(error.querySelector('button')!);
    await card();
    expect(await screen.findByTestId('edr-card-s1-active-threats')).toBeInTheDocument();
  });

  it('only the other providers answered: they show, and each that failed says so', async () => {
    routes['/s1/status'] = () => answer(null, 500);
    routes['/huntress/status'] = () => answer(null, 500);
    render(<EdrSummaryPanel />);
    await card();
    expect(screen.getByTestId('edr-s1-failed')).toBeInTheDocument();
    expect(screen.getByTestId('edr-huntress-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('edr-summary-error')).toBeNull();
  });
});

it('with the EDR switch off nothing is asked', async () => {
  flags.edr = false;
  routes['/s1/status'] = () => answer(S1);
  render(<EdrSummaryPanel />);
  await screen.findByTestId('edr-card-s1-active-threats');
  expect(reads(fetchWithAuth, '/edr/status')).toBe(0);
  expect(screen.queryByTestId('edr-providers')).toBeNull();
});
