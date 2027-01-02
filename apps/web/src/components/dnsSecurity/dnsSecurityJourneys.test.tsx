/** What a technician does across the tabs of DNS security: from a number to its events, from an event to a policy. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../shared/Toast', () => ({ showToast }));

import { useAuthStore, type User } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import DnsSecurityPage from './DnsSecurityPage';
import AddDnsPolicyModal from './AddDnsPolicyModal';
import { parseDomains } from './dnsView';
import { answer, deferred, refuse, serve, settle, type Handler } from '../security/readStatesTestKit';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

const EVENTS = '/dns-security/events';
const STATS = '/dns-security/stats';
const TOP = '/dns-security/top-blocked';
const POLICIES = '/dns-security/policies';
const INTEGRATIONS = '/dns-security/integrations';
const DAY = 86_400_000;
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const INTEGRATION_ID = '33333333-3333-4333-8333-333333333333';

const integration = (over = {}) => ({ id: 'int-1', orgId: 'org-1', name: 'Main Umbrella', provider: 'umbrella', isActive: true, lastSync: null, lastSyncStatus: null, lastSyncError: null, totalEventsProcessed: 1, ...over });
const policy = (over = {}) => ({
  id: 'pol-1', orgId: 'org-1', integrationId: 'int-1', integrationName: 'Main Umbrella', provider: 'umbrella', name: 'Block list', description: null,
  type: 'blocklist', domains: [{ domain: 'bad.example' }], categories: null, isActive: true, syncStatus: 'synced', lastSynced: null, ...over,
});
const event = (over = {}) => ({
  id: 'evt-1', orgId: 'org-1', timestamp: '2026-06-20T00:00:00Z', domain: 'bad.example', action: 'blocked', category: 'adult_content', threatType: null,
  deviceId: null, deviceHostname: null, sourceHostname: 'desk', sourceIp: null, integrationId: 'int-1', ...over,
});
const json = (body: unknown): Handler => () => answer(body);

let routes: Record<string, Handler>;
const urls = (prefix: string, method = 'GET') => fetchWithAuth.mock.calls
  .filter(([url, init]) => String(url).startsWith(prefix) && ((init as RequestInit | undefined)?.method ?? 'GET') === method)
  .map(([url]) => new URL(String(url), 'http://x').searchParams);
const sent = (method: string) => fetchWithAuth.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === method)
  .map(([url, init]) => [url, (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : undefined]);

function open(hash: string) {
  window.location.hash = hash;
  return render(<DnsSecurityPage />);
}
/** A link of the page, followed as a browser does. */
const follow = (link: HTMLElement) => act(async () => { fireEvent.click(link); window.dispatchEvent(new HashChangeEvent('hashchange')); });

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  showToast.mockReset();
  useAuthStore.setState({ user: { id: 'u', email: '', name: '', permissions: [{ resource: '*', action: '*' }] } as unknown as User });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Contoso' }] as Organization[] });
  routes = {
    [EVENTS]: json({ data: [event()], pagination: { total: 1, nextCursor: null } }),
    [STATS]: json({ summary: { totalQueries: 40, blockedQueries: 30, allowedQueries: null, redirectedQueries: 10 }, allowedTraffic: 'none' }),
    [TOP]: json({ data: [{ domain: 'bad.example', category: 'malware', count: 7 }, { domain: 'bad.example', category: null, count: 2 }] }),
    [POLICIES]: json({ data: [policy()] }),
    [INTEGRATIONS]: json({ data: [integration()] }),
  };
  serve(fetchWithAuth, routes);
});

describe('Overview', () => {
  it('counts the last seven days, says so, and reads another period when one is chosen', async () => {
    open('');
    expect(await screen.findByLabelText('Time range')).toHaveDisplayValue('Last 7 days');
    for (const read of [STATS, TOP]) expect(Date.now() - Date.parse(urls(read)[0]!.get('start')!)).toBeCloseTo(7 * DAY, -5);
    fireEvent.change(screen.getByLabelText('Time range'), { target: { value: 'last30d' } });
    await waitFor(() => expect(urls(STATS)).toHaveLength(2));
    expect(Date.now() - Date.parse(urls(STATS)[1]!.get('start')!)).toBeCloseTo(30 * DAY, -5);
    expect(window.location.hash).toContain('range=last30d');
  });

  it('a tile opens the events it counts, for the same period', async () => {
    open('#overview&range=last30d');
    await follow(await screen.findByRole('link', { name: /Redirected/ }));
    await waitFor(() => expect(urls(EVENTS)).toHaveLength(1));
    const query = urls(EVENTS)[0]!;
    expect(query.get('action')).toBe('redirected');
    expect(Date.now() - Date.parse(query.get('start')!)).toBeCloseTo(30 * DAY, -5);
  });

  it('the total opens the events of every action, and a count that is not stored opens nothing', async () => {
    open('');
    await follow(await screen.findByRole('link', { name: /Total queries/ }));
    await waitFor(() => expect(urls(EVENTS)).toHaveLength(1));
    expect(urls(EVENTS)[0]!.has('action')).toBe(false);
    expect(screen.queryByRole('link', { name: /Allowed/ })).toBeNull();
  });

  it('a period without events counts 0, and only allowed traffic that nobody keeps is not stored', async () => {
    const quiet = { totalQueries: 0, blockedQueries: null, allowedQueries: null, redirectedQueries: null };
    const shown = () => ['total', 'blocked', 'allowed', 'redirected'].map((name) => screen.getByTestId(`dns-overview-${name}-value`).textContent);
    routes[STATS] = json({ summary: quiet, allowedTraffic: 'all' });
    const page = open('');
    await waitFor(() => expect(shown()).toEqual(['0', '0', '0', '0']));
    page.unmount();
    routes[STATS] = json({ summary: quiet, allowedTraffic: 'none' });
    open('');
    await waitFor(() => expect(shown()).toEqual(['0', '0', 'Not stored', '0']));
  });

  it('a blocked domain opens its blocked events, of the category that was counted', async () => {
    open('');
    await follow((await screen.findAllByRole('link', { name: 'Events whose domain contains bad.example, also longer names' }))[0]!);
    await waitFor(() => expect(urls(EVENTS)).toHaveLength(1));
    expect(Object.fromEntries(urls(EVENTS)[0]!)).toMatchObject({ action: 'blocked', domain: 'bad.example', category: 'malware' });
  });

  it('an older answer does not replace the numbers of the period on screen', async () => {
    const slow = deferred<Response>();
    routes[STATS] = () => slow.promise;
    open('');
    await waitFor(() => expect(urls(STATS)).toHaveLength(1));
    routes[STATS] = json({ summary: { totalQueries: 99, blockedQueries: 99, allowedQueries: 0, redirectedQueries: 0 }, allowedTraffic: 'all' });
    fireEvent.change(screen.getByLabelText('Time range'), { target: { value: 'last24h' } });
    await waitFor(() => expect(screen.getByTestId('dns-overview-total-value')).toHaveTextContent('99'));
    slow.resolve(answer({ summary: { totalQueries: 40 }, allowedTraffic: 'all' }));
    await settle();
    expect(screen.getByTestId('dns-overview-total-value')).toHaveTextContent('99');
  });
});

it('reads a name with its closing dot as the name the server stores', () => {
  expect(parseDomains('Bad.Example., bad.example\n.')).toEqual(['bad.example']);
});

describe('Overview, another period', () => {
  it('does not show the domains of the earlier period under the new one', async () => {
    open('');
    expect(await screen.findAllByRole('link', { name: 'Events whose domain contains bad.example, also longer names' })).toHaveLength(2);
    routes[TOP] = () => deferred<Response>().promise;
    fireEvent.change(screen.getByLabelText('Time range'), { target: { value: 'last24h' } });
    await waitFor(() => expect(screen.queryByRole('link', { name: /bad.example/ })).toBeNull());
  });
});

describe('Events', () => {
  it('opens with the filters of its address and asks for exactly those', async () => {
    routes[INTEGRATIONS] = json({ data: [integration({ id: INTEGRATION_ID })] });
    open(`#events&range=last24h&action=allowed&domain=shop.example&device=${DEVICE_ID}&integration=${INTEGRATION_ID}&category=malware`);
    await waitFor(() => expect(urls(EVENTS)).toHaveLength(1));
    expect(Object.fromEntries(urls(EVENTS)[0]!)).toMatchObject({ action: 'allowed', domain: 'shop.example', deviceId: DEVICE_ID, integrationId: INTEGRATION_ID, category: 'malware' });
    expect(screen.getByLabelText('Domain contains')).toHaveValue('shop.example');
    expect(await screen.findByLabelText('Integration')).toHaveDisplayValue('Main Umbrella');
  });

  it('drops what the server would refuse: an id that is none, and a name that is too long', async () => {
    open(`#events&device=dev-1&integration=int-1&domain=${'a'.repeat(501)}`);
    expect(await tableScreen.findByText('bad.example')).toBeInTheDocument();
    expect([...urls(EVENTS)[0]!.keys()].sort()).toEqual(['action', 'limit', 'start']);
  });

  it('writes a chosen filter into the address, and the tab stays', async () => {
    open('#events');
    fireEvent.change(await screen.findByLabelText('Domain contains'), { target: { value: 'shop' } });
    fireEvent.blur(screen.getByLabelText('Domain contains'));
    await waitFor(() => expect(urls(EVENTS).at(-1)!.get('domain')).toBe('shop'));
    expect(window.location.hash).toBe('#events&domain=shop');
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'all' } });
    await waitFor(() => expect(urls(EVENTS).at(-1)!.has('action')).toBe(false));
    expect(window.location.hash).toBe('#events&domain=shop&action=all');
  });

  it('no match says so and Clear filters shows all again, not "configure an integration"', async () => {
    routes[EVENTS] = (url) => answer({ data: url.includes('domain=') ? [] : [event()], pagination: { total: 0 } });
    open('#events&domain=nothing&range=last24h');
    fireEvent.click(await screen.findByTestId('dns-events-no-match-clear-filters'));
    expect(await tableScreen.findByText('bad.example')).toBeInTheDocument();
    expect(window.location.hash).toBe('#events&range=last24h');
  });

  it('names the button that clears the device for what it does here', async () => {
    open(`#events&device=${DEVICE_ID}`);
    expect(await screen.findByTestId('scan-filter-device-clear')).toHaveAccessibleName('All devices');
  });

  it('names a category in words', async () => {
    open('#events');
    expect(await screen.findByRole('cell', { name: 'Adult content' })).toBeInTheDocument();
  });

  it('says whose event it is while all organizations are in view, and only then', async () => {
    const page = open('#events');
    await tableScreen.findByText('bad.example');
    expect(screen.queryByRole('link', { name: 'Contoso' })).toBeNull();
    page.unmount();
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    open('#events');
    expect(await tableScreen.findByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
  });
});

describe('Allow or block a domain from its event', () => {
  const allowlist = policy({ id: 'pol-2', name: 'Allow list', type: 'allowlist', domains: [] });

  it('a blocked domain: taken off the block list that names it, or added to an allow list of the same integration', async () => {
    routes[POLICIES] = json({ data: [policy(), allowlist, policy({ id: 'pol-3', name: 'Elsewhere', type: 'allowlist', integrationId: 'int-2', domains: [] })] });
    open('#events');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Allow bad.example' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByLabelText('Remove it from the blocklist “Block list”')).toBeChecked();
    expect(within(dialog).queryByText(/Elsewhere/)).toBeNull();
    fireEvent.click(within(dialog).getByLabelText('Add it to the allowlist “Allow list”'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Allow domain' }));
    await waitFor(() => expect(sent('PATCH')).toEqual([[`${POLICIES}/pol-2/domains`, { add: [{ domain: 'bad.example' }] }]]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('an allowed domain can be blocked', async () => {
    routes[EVENTS] = json({ data: [event({ action: 'allowed', domain: 'seen.example' })], pagination: { total: 1 } });
    open('#events&action=all');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Block seen.example' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Block domain' }));
    await waitFor(() => expect(sent('PATCH')).toEqual([[`${POLICIES}/pol-1/domains`, { add: [{ domain: 'seen.example' }] }]]));
  });

  it('says that a list names the domain already, not that there is no list', async () => {
    routes[EVENTS] = json({ data: [event({ action: 'allowed' })], pagination: { total: 1 } });
    open('#events&action=all');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Block bad.example' }));
    expect(await screen.findByText(/already in “Block list”/)).toBeInTheDocument();
    expect(screen.queryByText(/no active blocklist/)).toBeNull();
  });

  it('names the list that holds the domain already beside another one that could', async () => {
    routes[POLICIES] = json({ data: [policy(), policy({ id: 'pol-2', name: 'Second', domains: [] })] });
    routes[EVENTS] = json({ data: [event({ action: 'allowed' })], pagination: { total: 1, nextCursor: null } });
    open('#events&action=allowed');
    fireEvent.click(await tableScreen.findByTestId('dns-event-rule-evt-1'));
    expect(await screen.findByRole('radio', { name: /Second/ })).toBeChecked();
    expect(screen.getByText(/already in “Block list”/)).toBeInTheDocument();
  });

  it('names the older events as the reason only while no other list says the opposite', async () => {
    const holds = { domains: [{ domain: 'bad.example' }] };
    routes[POLICIES] = json({ data: [policy(), { ...allowlist, ...holds }] });
    const page = open('#events');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Allow bad.example' }));
    expect(await screen.findByLabelText('Remove it from the blocklist “Block list”')).toBeChecked();
    expect(screen.getByText(/already in “Allow list”/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Events from before');
    page.unmount();
    routes[POLICIES] = json({ data: [{ ...allowlist, ...holds }, { ...allowlist, id: 'pol-3', name: 'Second' }] });
    open('#events');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Allow bad.example' }));
    expect(await screen.findByText(/already in “Allow list”.*Events from before/)).toBeInTheDocument();
  });

  it('blocks first by adding to a blocklist, and names the allowlist that still lets the domain through', async () => {
    routes[EVENTS] = json({ data: [event({ action: 'allowed', domain: 'seen.example' })], pagination: { total: 1 } });
    routes[POLICIES] = json({ data: [{ ...allowlist, domains: [{ domain: 'seen.example' }] }, policy()] });
    open('#events&action=all');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Block seen.example' }));
    expect(await screen.findByLabelText('Add it to the blocklist “Block list”')).toBeChecked();
    expect(screen.getByRole('dialog')).toHaveTextContent('Another list still names the domain and may decide instead: Allow list');
  });

  it('says why it cannot be done when the integration has no such policy, and leads to the policies', async () => {
    routes[POLICIES] = json({ data: [policy({ domains: [] })] });
    open('#events');
    fireEvent.click(await tableScreen.findByRole('button', { name: 'Allow bad.example' }));
    expect(await screen.findByText(/no active allowlist/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow domain' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open policies' })).toHaveAttribute('href', '#policies');
  });

  it('is not offered without the right to change policies', async () => {
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'devices', action: 'read' }] } as unknown as User });
    open('#events');
    await tableScreen.findByText('bad.example');
    expect(screen.queryByRole('button', { name: 'Allow bad.example' })).toBeNull();
  });
});

describe('Policies', () => {
  const add = async (text: string) => {
    fireEvent.change(await screen.findByLabelText(/Add domains/), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  };

  it('keeps the typed domains when adding them fails', async () => {
    serve(fetchWithAuth, { [`${POLICIES}/pol-1/domains`]: () => answer({ error: 'No' }, 500), ...routes });
    open('#policies&policy=pol-1');
    await add('one.example');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByLabelText(/Add domains/)).toHaveValue('one.example');
  });

  it('keeps the text of one policy while another is open', async () => {
    routes[POLICIES] = json({ data: [policy(), policy({ id: 'pol-2', name: 'Second' })] });
    open('#policies&policy=pol-1');
    fireEvent.change(await screen.findByLabelText(/Add domains/), { target: { value: 'one.example' } });
    fireEvent.click(screen.getByRole('button', { name: /Second/ }));
    expect(screen.getByLabelText(/Add domains/)).toHaveValue('');
    expect(window.location.hash).toBe('#policies&policy=pol-2');
    fireEvent.click(screen.getByRole('button', { name: /Block list/ }));
    expect(screen.getByLabelText(/Add domains/)).toHaveValue('one.example');
  });

  it('asks before typed domains are lost to another tab, and keeps them on No', async () => {
    open('#policies&policy=pol-1');
    fireEvent.change(await screen.findByLabelText(/Add domains/), { target: { value: 'one.example' } });
    // The link leads to another tab. jsdom sends the hashchange of an assigned hash by itself.
    fireEvent.click(screen.getByRole('link', { name: 'Main Umbrella' }));
    await screen.findByTestId('settings-discard-dialog');
    expect(screen.getByLabelText(/Add domains/)).toHaveValue('one.example');
    expect(window.location.hash).toBe('#policies&policy=pol-1');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText(/Add domains/)).toHaveValue('one.example');

    fireEvent.click(screen.getByTestId('dns-security-tab-more'));
    fireEvent.click(await screen.findByTestId('dns-security-tab-events'));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(await screen.findByTestId('dns-events-filters')).toBeInTheDocument();
    expect(window.location.hash).toBe('#events');
  });

  it.each([
    ['policies', 'New policy', 'Policy name'],
    ['integrations', 'Add integration', 'Display name'],
  ])('asks before a new one on the tab %s is lost to another tab', async (tab, button, field) => {
    open(`#${tab}`);
    fireEvent.click(await screen.findByRole('button', { name: button }));
    fireEvent.change(await screen.findByLabelText(field), { target: { value: 'My list' } });
    window.location.hash = '#events';
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(await screen.findByTestId('dns-events-filters')).toBeInTheDocument();
  });

  it('refuses what the server would refuse and names it: a name that is too long, more than 500', async () => {
    open('#policies&policy=pol-1');
    await add(`ok.example ${'a'.repeat(501)}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(/1 name is longer than 500 characters/);
    await add(Array.from({ length: 501 }, (_, i) => `d${i}.example`).join('\n'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/501 domains.*500/);
    expect(sent('PATCH')).toEqual([]);
  });

  it('says when every domain is on the list already', async () => {
    open('#policies&policy=pol-1');
    await add('BAD.example');
    expect(await screen.findByRole('alert')).toHaveTextContent('on the list already');
  });

  it('asks before a domain is removed, and removes the one it asked about', async () => {
    open('#policies&policy=pol-1');
    fireEvent.click(await screen.findByLabelText('Remove bad.example'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('bad.example');
    expect(dialog).toHaveTextContent('Block list');
    expect(sent('PATCH')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove domain' }));
    await waitFor(() => expect(sent('PATCH')).toEqual([[`${POLICIES}/pol-1/domains`, { remove: ['bad.example'] }]]));
  });

  it('its integration is a link that shows it on the Integrations tab', async () => {
    routes[INTEGRATIONS] = json({ data: [integration({ id: 'int-0', name: 'Other' }), integration()] });
    open('#policies');
    await follow(await screen.findByRole('link', { name: 'Main Umbrella' }));
    const row = (await screen.findByText('Other')).closest('tr')!.nextElementSibling!;
    expect(row).toHaveAttribute('aria-current', 'true');
  });

  it('without the right to change them, the domains can be read and nothing else is offered', async () => {
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'devices', action: 'read' }] } as unknown as User });
    open('#policies&policy=pol-1');
    expect(await screen.findByText('bad.example')).toBeInTheDocument();
    expect(screen.queryByLabelText('Remove bad.example')).toBeNull();
    expect(screen.queryByLabelText(/Add domains/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'New policy' })).toBeNull();
  });
});

describe('New policy', () => {
  const fill = async (domains: string) => {
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    fireEvent.change(await screen.findByLabelText('Policy name'), { target: { value: 'My list' } });
    fireEvent.change(screen.getByLabelText(/Initial domains/), { target: { value: domains } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create policy' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Create policy' }));
  };

  it('says how many domains are too many, sends nothing and keeps the text', async () => {
    await fill(Array.from({ length: 501 }, (_, i) => `d${i}.example`).join('\n'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/501 domains.*500/);
    expect(sent('POST')).toEqual([]);
    expect((screen.getByLabelText(/Initial domains/) as HTMLTextAreaElement).value).toContain('d500.example');
  });

  it('names a domain that is too long', async () => {
    await fill(`ok.example ${'a'.repeat(501)}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(/1 name is longer than 500 characters/);
    expect(sent('POST')).toEqual([]);
  });

  it('names the provider in words and asks before it drops what was typed', async () => {
    const onClose = vi.fn();
    render(<AddDnsPolicyModal onClose={onClose} onCreated={() => {}} />);
    expect(await screen.findByRole('option', { name: 'Main Umbrella (Cisco Umbrella)' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Policy name'), { target: { value: 'My list' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('New policy, with all organizations in view', () => {
  const all = (organizations = [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }]) =>
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: organizations as Organization[] });
  const two = () => { routes[INTEGRATIONS] = json({ data: [integration(), integration({ id: 'int-2', orgId: 'org-2', name: 'Alpha' })] }); };
  const show = async () => {
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    return await screen.findByLabelText('Integration') as HTMLSelectElement;
  };
  const create = () => screen.getByRole('button', { name: 'Create policy' });

  it('of several integrations none is chosen, and each says whose it is', async () => {
    all();
    two();
    const field = await show();
    expect(field).toHaveDisplayValue('Pick an integration first');
    expect(within(field).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Pick an integration first', 'Contoso · Main Umbrella (Cisco Umbrella)', 'Fabrikam · Alpha (Cisco Umbrella)',
    ]);
    fireEvent.change(screen.getByLabelText('Policy name'), { target: { value: 'My list' } });
    expect(create()).toBeDisabled();
    fireEvent.change(field, { target: { value: 'int-2' } });
    fireEvent.click(create());
    await waitFor(() => expect(sent('POST')).toEqual([[POLICIES, expect.objectContaining({ integrationId: 'int-2' })]]));
  });

  it('the only integration is chosen and says whose it is', async () => {
    all();
    expect(await show()).toHaveDisplayValue('Contoso · Main Umbrella (Cisco Umbrella)');
  });

  it('offers nothing before the names of the organizations are there', async () => {
    all([]);
    useOrgStore.setState({ organizationsLoaded: false, organizationsFailure: null });
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    await settle();
    expect(screen.queryByLabelText('Integration')).toBeNull();
    fireEvent.change(screen.getByLabelText('Policy name'), { target: { value: 'My list' } });
    expect(create()).toBeDisabled();
    act(() => all());
    expect(await screen.findByLabelText('Integration')).toHaveDisplayValue('Contoso · Main Umbrella (Cisco Umbrella)');
  });

  it('says when the organization is not known', async () => {
    all([]);
    expect(await show()).toHaveDisplayValue('Unknown · Main Umbrella (Cisco Umbrella)');
  });

  it('with one organization in view the first one is chosen, without the organization', async () => {
    two();
    expect(await show()).toHaveDisplayValue('Main Umbrella (Cisco Umbrella)');
  });
});

describe('Integrations', () => {
  it.each(['partial', 'truncated'])('shows why a sync is %s without hovering', async (lastSyncStatus) => {
    routes[INTEGRATIONS] = json({ data: [integration({ lastSync: '2026-06-01T00:00:00Z', lastSyncStatus, lastSyncError: 'Request budget reached' })] });
    open('#integrations');
    expect(await screen.findByText('Request budget reached')).toBeVisible();
  });

  it('asks before a delete, names the integration, and only then deletes it', async () => {
    open('#integrations');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete integration: Main Umbrella' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Main Umbrella');
    expect(sent('DELETE')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete integration' }));
    await waitFor(() => expect(sent('DELETE')).toEqual([[`${INTEGRATIONS}/int-1`, undefined]]));
  });

  it('offers no change to somebody who may only read', async () => {
    useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'devices', action: 'read' }] } as unknown as User });
    open('#integrations');
    await screen.findByText('Main Umbrella');
    for (const name of ['Add integration', 'Sync now', 'Delete integration', 'Stored data']) expect(screen.queryByRole('button', { name: new RegExp(`^${name}`) })).toBeNull();
  });
});

it('a refused list of integrations leaves the events readable', async () => {
  routes[INTEGRATIONS] = refuse;
  open('#events');
  expect(await tableScreen.findByText('bad.example')).toBeInTheDocument();
});

describe('Which organizations DNS security covers', () => {
  const all = (over: object = {}) => useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizationsFailure: null,
    organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }, { id: 'org-3', name: 'Adventure' }] as Organization[], ...over,
  });
  const coverage = () => screen.queryByTestId('dns-coverage');

  it('names the organization of each integration and each policy', async () => {
    all();
    const page = open('#integrations');
    expect(within(await screen.findByRole('table')).getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
    page.unmount();
    open('#policies');
    await screen.findByText('Block list');
    expect(screen.getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
  });

  it('counts the organizations with an integration once each, and lists the ones without, by name', async () => {
    all();
    routes[INTEGRATIONS] = json({ data: [integration(), integration({ id: 'int-2', name: 'Second' })] });
    open('#integrations');
    await screen.findByText('Second');
    expect(coverage()).toHaveTextContent('Organizations with an active DNS integration: 1 of 3');
    expect(coverage()).toHaveTextContent('Organizations without an active DNS integration: 2');
    expect(within(coverage()!).getAllByRole('link', { hidden: true }).map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Adventure', '/organizations/org-3'], ['Fabrikam', '/organizations/org-2'],
    ]);
  });

  it('does not count an integration that is being deleted', async () => {
    all();
    routes[INTEGRATIONS] = json({ data: [integration({ isActive: false, lastSyncStatus: 'deleting' })] });
    open('#integrations');
    await screen.findByText('Main Umbrella');
    expect(coverage()).toHaveTextContent('Organizations with an active DNS integration: 0 of 3');
  });

  it('says of how many of them the last sync failed, each organization once', async () => {
    all();
    routes[INTEGRATIONS] = json({ data: [
      integration({ lastSyncStatus: 'error' }), integration({ id: 'int-2', name: 'Second', lastSyncStatus: 'error' }),
      integration({ id: 'int-3', orgId: 'org-2', name: 'Third', lastSyncStatus: 'partial' }),
      // Switched off: it covers nobody, so its failure is not counted either.
      integration({ id: 'int-4', orgId: 'org-3', name: 'Fourth', isActive: false, lastSyncStatus: 'error' }),
    ] });
    open('#integrations');
    await screen.findByText('Second');
    expect(coverage()).toHaveTextContent('Organizations with an active DNS integration: 2 of 3, 1 with a failed sync');
  });

  it('says nothing of a failed sync where none failed', async () => {
    all();
    open('#integrations');
    await screen.findByText('Main Umbrella');
    expect(coverage()).not.toHaveTextContent('failed');
  });

  it('says so as well when no organization has an integration', async () => {
    all();
    routes[INTEGRATIONS] = json({ data: [] });
    open('#integrations');
    await waitFor(() => expect(coverage()).toHaveTextContent('Organizations with an active DNS integration: 0 of 3'));
    expect(within(coverage()!).getAllByRole('link', { hidden: true })).toHaveLength(3);
  });

  it('says nothing of the integrations when they could not be read', async () => {
    all();
    routes[INTEGRATIONS] = refuse;
    open('#integrations');
    await screen.findByTestId('dns-integrations-denied');
    expect(coverage()).toBeNull();
  });

  it('after a change of organization, waits for the rows of the new selection', async () => {
    all({ currentOrgId: 'org-1', allOrgs: false });
    open('#integrations');
    await screen.findByText('Main Umbrella');
    const next = deferred<Response>();
    routes[INTEGRATIONS] = () => next.promise;
    // Seen in every render, not only in the last one.
    const drawn: string[] = [];
    const watch = new MutationObserver(() => { const text = coverage()?.textContent; if (text) drawn.push(text); });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    act(() => { all(); });
    expect(coverage()).toBeNull();
    expect(screen.queryByText('Main Umbrella')).toBeNull();
    await settle();
    expect(coverage()).toBeNull();
    next.resolve(answer({ data: [integration(), integration({ id: 'int-2', orgId: 'org-2', name: 'Second' })] }));
    await screen.findByText('Second');
    watch.disconnect();
    expect(coverage()).toHaveTextContent('Organizations with an active DNS integration: 2 of 3');
    expect(drawn.every((text) => text.includes('2 of 3'))).toBe(true);
  });

  it('a late answer of the selection before is not taken for the new one', async () => {
    all({ currentOrgId: 'org-1', allOrgs: false });
    const [first, second] = [deferred<Response>(), deferred<Response>()];
    routes[INTEGRATIONS] = () => first.promise;
    open('#integrations');
    await settle();
    routes[INTEGRATIONS] = () => second.promise;
    act(() => { all(); });
    await settle();
    first.resolve(answer({ data: [integration()] }));
    await settle();
    expect(coverage()).toBeNull();
    second.resolve(answer({ data: [integration({ id: 'int-2', orgId: 'org-2', name: 'Second' })] }));
    await screen.findByText('Second');
    expect(coverage()).toHaveTextContent('1 of 3');
  });

  it('a change of organization does not announce an integration as deleted', async () => {
    all();
    routes[INTEGRATIONS] = json({ data: [integration()] });
    open('#integrations');
    fireEvent.click(await screen.findByRole('button', { name: /delete/i }));
    routes[INTEGRATIONS] = json({ data: [integration({ isActive: false, lastSyncStatus: 'deleting' })] });
    fireEvent.click(await screen.findByTestId('dns-integration-delete-confirm'));
    await settle();
    showToast.mockClear();
    routes[INTEGRATIONS] = json({ data: [] });
    act(() => { all({ currentOrgId: 'org-2', allOrgs: false }); });
    await settle();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a change of organization while a deletion is sent does not announce it as finished either', async () => {
    all();
    open('#integrations');
    fireEvent.click(await screen.findByRole('button', { name: /delete/i }));
    const deletion = deferred<Response>();
    routes[INTEGRATIONS] = (_url, init) => (init?.method === 'DELETE' ? deletion.promise : answer({ data: [] }));
    fireEvent.click(await screen.findByTestId('dns-integration-delete-confirm'));
    act(() => { all({ currentOrgId: 'org-2', allOrgs: false }); });
    await settle();
    deletion.resolve(answer({ success: true }, 202));
    await settle();
    // Only that the deletion was accepted.
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['one organization is in view', { currentOrgId: 'org-1', allOrgs: false }],
    ['the organizations are not known', { organizationsLoaded: false }],
    ['the organizations could not be read again', { organizationsFailure: 'failed' }],
  ])('says nothing of the others while %s', async (_when, over) => {
    all(over);
    open('#integrations');
    await screen.findByText('Main Umbrella');
    expect(coverage()).toBeNull();
  });
});
