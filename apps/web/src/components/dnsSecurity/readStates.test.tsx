import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore, type User } from '../../stores/auth';
import AddDnsPolicyModal from './AddDnsPolicyModal';
import DnsSecurityEventsTab from './DnsSecurityEventsTab';
import DnsSecurityIntegrationsTab from './DnsSecurityIntegrationsTab';
import DnsSecurityPoliciesTab from './DnsSecurityPoliciesTab';
import { describeFailedReads } from '../security/readStatesSuite';
import { answer, FAULTS, reads, refuse, serve, settle, type Handler } from '../security/readStatesTestKit';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.location.hash = '';
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: '*', action: '*' }] } as unknown as User });
});

const INTEGRATIONS = '/dns-security/integrations';
const EVENTS = '/dns-security/events';
const integrations = (...names: string[]): Handler => () =>
  answer({ data: names.map((name) => ({ id: name, name, provider: 'umbrella', isActive: true, lastSync: null, lastSyncStatus: null })) });
const events = (nextCursor: string | null, ...domains: string[]): Handler => () => answer({
  data: domains.map((domain) => ({ id: domain, timestamp: '2026-06-20T00:00:00Z', domain, action: 'blocked', category: null, threatType: null, deviceId: null, deviceHostname: null, sourceHostname: 'h', sourceIp: null })),
  pagination: { total: domains.length, nextCursor },
  window: { start: '2026-06-01T00:00:00Z' },
});
const policy = () => answer({ data: [{
  id: 'p', orgId: 'o', integrationId: 'i', integrationName: 'Umbrella', provider: 'umbrella', name: 'Block list', description: null,
  type: 'blocklist', domains: [], categories: null, isActive: true, syncStatus: 'synced', lastSynced: null,
}] });

describeFailedReads(fetchWithAuth, [
  { name: 'Events', el: () => <DnsSecurityEventsTab />, url: EVENTS, id: 'dns-events', full: events(null, 'bad.example'), shown: 'bad.example', empty: /No blocked DNS events|No DNS events|0 blocked/ },
  { name: 'Policies', el: () => <DnsSecurityPoliciesTab />, url: '/dns-security/policies', id: 'dns-policies', full: policy, shown: 'Block list', empty: /No DNS policies/ },
  { name: 'Integrations', el: () => <DnsSecurityIntegrationsTab />, url: INTEGRATIONS, id: 'dns-integrations', full: integrations('Main'), shown: 'Main', empty: /No DNS integrations/ },
]);

describe('Integrations', () => {
  it('claims no empty list when the session has ended', async () => {
    serve(fetchWithAuth, { [INTEGRATIONS]: () => answer({}, 401) });
    render(<DnsSecurityIntegrationsTab />);
    await settle();
    expect(reads(fetchWithAuth, INTEGRATIONS)).toBe(1);
    expect(screen.queryByText(/No DNS integrations/)).toBeNull();
  });
});

describe('Events', () => {
  it('offers no Retry for more events that were refused', async () => {
    serve(fetchWithAuth, { [EVENTS]: (url) => (url.includes('cursor=') ? refuse(url) : events('next', 'bad.example')(url)) });
    render(<DnsSecurityEventsTab />);
    fireEvent.click(await screen.findByTestId('dns-events-load-more'));
    expect(await screen.findByTestId('dns-events-more-denied')).toHaveTextContent(/permission/);
    expect(tableScreen.getByText('bad.example')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('the events of another range do not stay under a failure', async () => {
    const routes: Record<string, Handler> = { [EVENTS]: events(null, 'bad.example') };
    serve(fetchWithAuth, routes);
    render(<DnsSecurityEventsTab />);
    await tableScreen.findByText('bad.example');
    routes[EVENTS] = FAULTS[0]![1];
    fireEvent.change(screen.getByTestId('dns-events-window'), { target: { value: 'last24h' } });
    expect(await screen.findByTestId('dns-events-error')).toBeInTheDocument();
    expect(screen.queryByText('bad.example')).toBeNull();
  });
});

describe('Integrations', () => {
  it('keeps its rows under a notice when the read after an action fails; Retry reads again', async () => {
    const routes: Record<string, Handler> = { [`${INTEGRATIONS}/Main/sync`]: () => answer({ success: true }), [INTEGRATIONS]: integrations('Main') };
    serve(fetchWithAuth, routes);
    render(<DnsSecurityIntegrationsTab />);
    await screen.findByText('Main');
    routes[INTEGRATIONS] = FAULTS[1]![1];
    fireEvent.click(screen.getByRole('button', { name: /sync/i }));
    const retry = await screen.findByTestId('dns-integrations-stale-retry');
    expect(screen.getByText('Main')).toBeInTheDocument();
    routes[INTEGRATIONS] = integrations('Main', 'Second');
    fireEvent.click(retry);
    expect(await screen.findByText('Second')).toBeInTheDocument();
    expect(screen.queryByTestId('dns-integrations-stale')).toBeNull();
  });
});

describe('New policy: the integrations it can use', () => {
  const NONE = /No integrations configured/;

  it.each(FAULTS)('says only that they could not be read after %s, and keeps what was typed through a Retry', async (_name, fault) => {
    const routes: Record<string, Handler> = { [INTEGRATIONS]: fault };
    serve(fetchWithAuth, routes);
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    const retry = await screen.findByTestId('dns-policy-integrations-retry');
    expect(screen.queryByText(NONE)).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText(/Policy name/i), { target: { value: 'My list' } });
    expect(screen.getByRole('button', { name: 'Create policy' })).toBeDisabled();
    routes[INTEGRATIONS] = integrations('Main');
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: /Main/ })).toBeInTheDocument();
    expect(screen.getByDisplayValue('My list')).toBeInTheDocument();
    expect(screen.queryByTestId('dns-policy-integrations-failed')).toBeNull();
    expect(reads(fetchWithAuth, INTEGRATIONS)).toBe(2);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create policy' })).toBeEnabled());
  });

  it('a refusal says that access is missing, without a Retry', async () => {
    serve(fetchWithAuth, { [INTEGRATIONS]: refuse });
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByTestId('dns-policy-integrations-denied')).toBeInTheDocument();
    expect(screen.queryByText(NONE)).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('says that there is none only when the answer says so', async () => {
    serve(fetchWithAuth, { [INTEGRATIONS]: integrations() });
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByText(NONE)).toBeInTheDocument();
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
