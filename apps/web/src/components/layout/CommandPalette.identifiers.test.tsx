import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft' as const) }));

import CommandPalette from './CommandPalette';
import { navigateTo } from '@/lib/navigation';
import { useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';
import { i18n, loadLocale } from '../../lib/i18n';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ok = (results: unknown[]) => ({ ok: true, status: 200, json: async () => ({ results }) });
const NAMED = { id: 'dev-1', type: 'devices', title: 'host-10.1.2', description: 'online' };
const SCRIPT = { id: 'script-1', type: 'scripts', title: 'Ping 10.1.2' };
const BY_IP = { id: 'dev-2', type: 'devices', title: 'reception', description: 'pc-7 · online', match: { field: 'ipAddress', value: '10.1.2.44' } };

function open() {
  render(<CommandPalette />);
  act(() => { useUiStore.getState().openCommandPalette(); });
}
const search = (q: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value: q } });
const calls = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/search?'));
const titles = () => screen.queryAllByTestId('palette-item-title').map((el) => el.textContent);
const rowOf = (title: string) => screen.getByText(title).closest('button')!;

/** Answers of /search by whether the request asks for identifiers; others get an empty body. */
function answer(byName: () => unknown, byIdentifier: () => unknown) {
  fetchWithAuthMock.mockImplementation(async (url: string) =>
    !String(url).startsWith('/search?') ? ok([]) : String(url).includes('deviceFields=identifiers') ? byIdentifier() : byName());
}

function setUser(...resources: string[]) {
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false, permissions: resources.map((resource) => ({ resource, action: 'read' })) },
  } as never);
}
const setFlows = (flows: boolean | undefined) =>
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows } }) as never);

beforeEach(async () => {
  fetchWithAuthMock.mockReset();
  vi.mocked(navigateTo).mockClear();
  answer(() => ok([]), () => ok([]));
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  useOrgStore.setState({ currentOrgId: null, organizations: [] as Organization[] });
  setUser('devices');
  setFlows(false);
  await i18n.changeLanguage('en');
});

afterEach(() => {
  useAuthStore.setState({ user: null } as never);
  setFlows(false);
});

describe('CommandPalette: devices by serial number and whole address', () => {
  it.each([
    ['serialNumber', 'C02XK1AB', 'Serial number: C02XK1AB · pc-7 · online'],
    ['macAddress', '00:1a:2b:3c:4d:5e', 'MAC address: 00:1a:2b:3c:4d:5e · pc-7 · online'],
    ['ipAddress', '10.1.2.44', 'IP address: 10.1.2.44 · pc-7 · online'],
  ])('says in the second line that the %s matched, in one request', async (field, value, line) => {
    answer(() => ok([]), () => ok([{ ...BY_IP, match: { field, value } }]));
    open();
    search(value);
    await screen.findByText('reception');
    expect(within(rowOf('reception')).getByText(line)).toBeInTheDocument();
    expect(calls()).toEqual([`/search?q=${encodeURIComponent(value)}&deviceFields=identifiers`]);
  });

  it('says it in the language of the user', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    answer(() => ok([]), () => ok([{ ...BY_IP, match: { field: 'serialNumber', value: 'C02XK1AB' } }]));
    open();
    search('C02X');
    expect(await screen.findByText('Seriennummer: C02XK1AB · pc-7 · online')).toBeInTheDocument();
  });

  it('keeps the line as it is for a reason it does not know (newer API)', async () => {
    answer(() => ok([]), () => ok([{ ...BY_IP, match: { field: 'assetTag', value: 'X' } }]));
    open();
    search('C02X');
    await screen.findByText('reception');
    expect(within(rowOf('reception')).getByText('pc-7 · online')).toBeInTheDocument();
  });

  it('asks again without the organization of the header, still with identifiers', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A });
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      String(url).includes('preferOrgId') ? { ok: false, status: 403, json: async () => ({}) } : ok([]));
    open();
    search('C02X');
    await waitFor(() => expect(calls()).toEqual([
      `/search?q=C02X&preferOrgId=${ORG_A}&deviceFields=identifiers`,
      '/search?q=C02X&deviceFields=identifiers',
    ]));
  });

  it.each(['pc', '10.', '10.1'])('does not ask for identifiers for %s', async (text) => {
    open();
    search(text);
    await waitFor(() => expect(calls()).toEqual([`/search?q=${text}`]));
    expect(await screen.findByText(/no results found/i)).toBeInTheDocument();
    expect(calls()).toHaveLength(1);
  });
});

describe('CommandPalette: devices by a part of an address', () => {
  it('shows the results by name first, then adds the devices below without moving a row', async () => {
    let release!: (value: unknown) => void;
    answer(() => ok([NAMED, SCRIPT]), () => new Promise((resolve) => { release = resolve; }));
    open();
    search('10.1.2');

    await screen.findByText('host-10.1.2');
    await waitFor(() => expect(calls()).toEqual(['/search?q=10.1.2', '/search?q=10.1.2&deviceFields=identifiers']));
    const before = titles();
    expect(before).toEqual(['host-10.1.2', 'Ping 10.1.2']);
    expect(screen.getByTestId('palette-lookup-pending')).toBeInTheDocument();
    // The person has gone down to the script meanwhile.
    fireEvent.keyDown(window, { key: 'ArrowDown' });

    // The same devices by name come again; they are not shown twice.
    await act(async () => { release(ok([NAMED, BY_IP, SCRIPT])); });

    expect(titles()).toEqual([...before, 'reception']);
    const section = screen.getByTestId('palette-section-devices-by-identifier');
    expect(within(section).getByTestId('palette-section-heading')).toHaveTextContent('Devices by address or serial number');
    expect(section).toHaveTextContent('IP address: 10.1.2.44 · pc-7 · online');
    expect(screen.queryByTestId('palette-lookup-pending')).toBeNull();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigateTo).toHaveBeenCalledWith('/scripts/script-1');
  });

  it('does not say "no results" while the addresses are still searched', async () => {
    let release!: (value: unknown) => void;
    answer(() => ok([]), () => new Promise((resolve) => { release = resolve; }));
    open();
    search('10.1.2');
    await screen.findByTestId('palette-lookup-pending');
    expect(screen.queryByText(/no results found/i)).toBeNull();
    await act(async () => { release(ok([])); });
    expect(screen.getByText(/no results found/i)).toBeInTheDocument();
  });

  it('drops the late answer of a text that was changed', async () => {
    let release!: (value: unknown) => void;
    answer(() => ok([]), () => new Promise((resolve) => { release = resolve; }));
    open();
    search('10.1.2');
    await screen.findByTestId('palette-lookup-pending');
    search('pc');
    await waitFor(() => expect(calls()).toContain('/search?q=pc'));
    await act(async () => { release(ok([BY_IP])); });
    expect(screen.queryByText('reception')).toBeNull();
    expect(screen.queryByTestId('palette-lookup-pending')).toBeNull();
  });

  it('sends the second request with the same reach as the first, without a refused organization', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A });
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      String(url).includes('preferOrgId') ? { ok: false, status: 403, json: async () => ({}) } : ok([]));
    open();
    search('10.1.2');
    await waitFor(() => expect(calls()).toEqual([
      `/search?q=10.1.2&preferOrgId=${ORG_A}`,
      '/search?q=10.1.2',
      '/search?q=10.1.2&deviceFields=identifiers',
    ]));
    for (const [url, options] of fetchWithAuthMock.mock.calls) {
      if (String(url).startsWith('/search?')) expect(options).toEqual({ orgIdOverride: null });
    }
  });

  it.each([
    ['the palette was closed', () => useUiStore.getState().closeCommandPalette()],
    ['the organization was changed', () => useOrgStore.setState({ currentOrgId: ORG_A })],
  ])('drops the late answer when %s', async (_name, leave) => {
    let release: ((value: unknown) => void) | undefined;
    answer(() => ok([]), () => (release ? ok([]) : new Promise((resolve) => { release = resolve; })));
    open();
    search('10.1.2');
    await screen.findByTestId('palette-lookup-pending');
    act(() => { leave(); });
    await act(async () => { release!(ok([BY_IP])); });
    act(() => { useUiStore.getState().openCommandPalette(); });
    await waitFor(() => expect(screen.queryByTestId('palette-lookup-pending')).toBeNull());
    expect(screen.queryByText('reception')).toBeNull();
  });

  it('takes the search row away as soon as the text is cleared', async () => {
    answer(() => ok([]), () => new Promise(() => {}));
    open();
    search('10.1.2');
    await screen.findByTestId('palette-lookup-pending');
    search('');
    expect(screen.queryByTestId('palette-lookup-pending')).toBeNull();
  });

  it('tells a screen reader that addresses are searched and that devices were added', async () => {
    let release!: (value: unknown) => void;
    answer(() => ok([NAMED]), () => new Promise((resolve) => { release = resolve; }));
    open();
    search('10.1.2');
    await screen.findByTestId('palette-lookup-pending');
    expect(screen.getByTestId('palette-lookup-status')).toHaveTextContent('Searching serial numbers and addresses…');
    await act(async () => { release(ok([BY_IP])); });
    expect(screen.getByTestId('palette-lookup-status')).toHaveTextContent('Devices by address or serial number: 1');
  });

  it.each([
    ['an error', () => ({ ok: false, status: 500, json: async () => ({}) })],
    ['no connection', () => { throw new Error('offline'); }],
  ])('keeps the results by name and says so when the addresses could not be searched (%s)', async (_name, fail) => {
    answer(() => ok([NAMED]), fail);
    open();
    search('10.1.2');
    expect(await screen.findByText('Serial numbers and addresses could not be searched.')).toBeInTheDocument();
    expect(titles()).toEqual(['host-10.1.2']);
  });
});

describe('CommandPalette: rows and requests while the text changes', () => {
  /** Answers by hand: `release(url)` answers the oldest open request for that address. */
  function byHand() {
    const open: Array<{ url: string; resolve: (value: unknown) => void }> = [];
    fetchWithAuthMock.mockImplementation((url: string) => String(url).startsWith('/search?')
      ? new Promise((resolve) => { open.push({ url: String(url), resolve }); })
      : Promise.resolve(ok([])));
    return async (url: string, results: unknown[] = []) => {
      await waitFor(() => expect(open.map((r) => r.url)).toContain(url));
      const [request] = open.splice(open.findIndex((r) => r.url === url), 1);
      await act(async () => { request!.resolve(ok(results)); });
    };
  }
  const identifierCalls = () => calls().filter((url) => url.includes('deviceFields=identifiers'));

  it('asks for one address at a time, and then only for the newest text', async () => {
    const release = byHand();
    open();
    search('10.1.2');
    await release('/search?q=10.1.2');
    for (const text of ['10.1.23', '10.1.234']) {
      search(text);
      await release(`/search?q=${text}`, [NAMED]);
      // The names of the new text are there; its address waits for the running search.
      expect(titles()).toEqual(['host-10.1.2']);
      expect(screen.getByTestId('palette-lookup-pending')).toBeInTheDocument();
    }
    expect(identifierCalls()).toEqual(['/search?q=10.1.2&deviceFields=identifiers']);

    await release('/search?q=10.1.2&deviceFields=identifiers', [{ ...BY_IP, title: 'old' }]);
    expect(identifierCalls()).toEqual(['/search?q=10.1.2&deviceFields=identifiers', '/search?q=10.1.234&deviceFields=identifiers']);
    expect(screen.queryByText('old')).toBeNull();
    await release('/search?q=10.1.234&deviceFields=identifiers', [NAMED, BY_IP]);
    expect(titles()).toEqual(['host-10.1.2', 'reception']);
    expect(screen.queryByTestId('palette-lookup-pending')).toBeNull();
  });

  it('shows the names for a serial number at once while an address is still searched', async () => {
    const release = byHand();
    open();
    search('10.1.2');
    await release('/search?q=10.1.2');
    search('C02X');
    await release('/search?q=C02X', [NAMED]);
    expect(titles()).toEqual(['host-10.1.2']);
    await release('/search?q=10.1.2&deviceFields=identifiers');
    await release('/search?q=C02X&deviceFields=identifiers', [NAMED, BY_IP]);
    expect(titles()).toEqual(['host-10.1.2', 'reception']);
  });

  it('starts no search that waited for a text that is no longer there', async () => {
    const release = byHand();
    open();
    search('10.1.2');
    await release('/search?q=10.1.2');
    search('10.1.23');
    await release('/search?q=10.1.23');
    search('pc');
    await release('/search?q=10.1.2&deviceFields=identifiers');
    await release('/search?q=pc');
    expect(identifierCalls()).toHaveLength(1);
  });

  it('Enter right after a change opens no device of the former text, also when its answer comes then', async () => {
    const release = byHand();
    open();
    search('10.1.2');
    await release('/search?q=10.1.2', [NAMED]);
    expect(titles()).toEqual(['host-10.1.2']);

    search('zzqq');
    // Before the pause in typing is over: nothing was asked for the new text yet.
    expect(calls()).toHaveLength(2);
    expect(titles()).toEqual([]);
    fireEvent.keyDown(window, { key: 'Enter' });
    await release('/search?q=10.1.2&deviceFields=identifiers', [BY_IP]);
    expect(calls()).toHaveLength(2);
    expect(titles()).toEqual([]);
    expect(screen.queryByText(/no results found/i)).toBeNull();
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { code: 'Digit1', key: '1', altKey: true });
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('a change of the organization takes the rows of the former one away at once', async () => {
    const release = byHand();
    open();
    search('zzqq');
    await release('/search?q=zzqq&deviceFields=identifiers', [NAMED]);
    expect(titles()).toEqual(['host-10.1.2']);
    act(() => { useOrgStore.setState({ currentOrgId: ORG_A }); });
    expect(titles()).toEqual([]);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('shows the results again when the text goes back to what it was', async () => {
    const release = byHand();
    open();
    search('10.1');
    await release('/search?q=10.1', [NAMED]);
    search('10.12');
    search('10.1');
    await release('/search?q=10.1', [NAMED]);
    expect(titles()).toEqual(['host-10.1.2']);
  });
});

describe('CommandPalette: an answer without one of its parts', () => {
  const partly = (results: unknown[], incomplete: string[]) => ({ ok: true, status: 200, json: async () => ({ results, incomplete }) });
  const IDENTIFIERS = 'Serial numbers and addresses could not be searched.';
  const FLOWS = 'Flows could not be searched.';

  it.each([
    [['identifiers'], IDENTIFIERS],
    [['flows'], FLOWS],
    [['identifiers', 'flows'], `${IDENTIFIERS} ${FLOWS}`],
  ])('keeps the names and says in one line that %j are missing', async (incomplete, line) => {
    setUser('devices', 'automations');
    setFlows(true);
    answer(() => partly([], []), () => partly([NAMED], incomplete));
    open();
    search('zzqq');
    expect(await screen.findByRole('alert')).toHaveTextContent(new RegExp(`^${line.replaceAll('.', '\\.')}$`));
    expect(titles()).toEqual(['host-10.1.2']);
  });

  it('does not say "no results" when a part is missing', async () => {
    answer(() => partly([], []), () => partly([], ['identifiers']));
    open();
    search('zzqq');
    await screen.findByText(IDENTIFIERS);
    expect(screen.queryByText(/no results found/i)).toBeNull();
  });

  it('says so for a part of an address too', async () => {
    answer(() => ok([NAMED]), () => partly([NAMED], ['identifiers']));
    open();
    search('10.1.2');
    await screen.findByText(IDENTIFIERS);
    expect(titles()).toEqual(['host-10.1.2']);
  });
});

describe('CommandPalette: the marked row stays in view', () => {
  it('scrolls to the row that the arrow keys mark, not to the one under the pointer', async () => {
    const scrolled: Array<string | null | undefined> = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.querySelector('[data-testid="palette-item-title"]')?.textContent);
    };
    try {
      answer(() => ok([]), () => ok([NAMED, SCRIPT]));
      open();
      search('zzqq');
      await screen.findByText('Ping 10.1.2');
      await waitFor(() => expect(rowOf('host-10.1.2')).toHaveClass('bg-primary'));
      expect(scrolled).toEqual([]);
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      expect(scrolled).toEqual(['Ping 10.1.2']);
      fireEvent.mouseMove(rowOf('host-10.1.2'));
      expect(scrolled).toHaveLength(1);
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(navigateTo).toHaveBeenCalledWith('/devices/dev-1');
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });
});

describe('CommandPalette: an older API that does not know the parameters', () => {
  it.each(['srv-02', '10.1.2'])('shows for %s what it shows today', async (text) => {
    setUser('devices', 'automations');
    setFlows(true);
    // It ignores the parameters and answers the same both times.
    answer(() => ok([NAMED, SCRIPT]), () => ok([NAMED, SCRIPT]));
    open();
    search(text);
    await screen.findByText('host-10.1.2');
    await waitFor(() => expect(screen.queryByTestId('palette-lookup-pending')).toBeNull());
    expect(titles()).toEqual(['host-10.1.2', 'Ping 10.1.2']);
    expect(screen.queryByTestId('palette-section-devices-by-identifier')).toBeNull();
    expect(screen.queryByTestId('palette-section-flows')).toBeNull();
    expect(within(rowOf('host-10.1.2')).getByText('online')).toBeInTheDocument();
  });
});

describe('CommandPalette: flows as results', () => {
  const FLOW = { id: 'flow-1', type: 'flows', title: 'Nightly cleanup', description: 'paused', orgId: null, orgName: null, href: '/flows/flow-1' };

  it('finds a flow by name, says its status and opens it', async () => {
    setUser('devices', 'automations');
    setFlows(true);
    answer(() => ok([FLOW]), () => ok([FLOW]));
    open();
    search('nightly');
    const section = await screen.findByTestId('palette-section-flows');
    expect(calls()).toEqual(['/search?q=nightly&deviceFields=identifiers&include=flows']);
    expect(within(section).getByTestId('palette-section-heading')).toHaveTextContent('Flows');
    expect(section).toHaveTextContent('Paused');
    fireEvent.click(within(section).getByText('Nightly cleanup'));
    expect(navigateTo).toHaveBeenCalledWith('/flows/flow-1');
  });

  it('marks a flow for all organizations also when the search is narrowed to one', async () => {
    setUser('devices', 'automations');
    setFlows(true);
    useOrgStore.setState({
      currentOrgId: ORG_A,
      organizations: [{ id: ORG_A, name: 'Acme' }, { id: 'org-b', name: 'Vega' }] as Organization[],
    });
    const own = { ...FLOW, id: 'flow-2', title: 'Nightly own', orgId: ORG_A, orgName: 'Acme' };
    answer(() => ok([FLOW, own]), () => ok([FLOW, own]));
    open();
    fireEvent.click(screen.getByTestId('palette-this-customer-only'));
    search('nightly');
    await screen.findByText('Nightly cleanup');
    expect(within(rowOf('Nightly cleanup')).getByTestId('palette-item-org')).toHaveTextContent('Partner-wide');
    expect(within(rowOf('Nightly own')).queryByTestId('palette-item-org')).toBeNull();
  });

  it('does not ask for flows again with the second request for a part of an address', async () => {
    setUser('devices', 'automations');
    setFlows(true);
    open();
    search('10.1.2');
    await waitFor(() => expect(calls()).toEqual(['/search?q=10.1.2&include=flows', '/search?q=10.1.2&deviceFields=identifiers']));
  });

  it.each([
    ['the server has flows switched off', () => { setUser('devices', 'automations'); setFlows(false); }],
    ['it is not known whether the server has flows', () => { setUser('devices', 'automations'); setFlows(undefined); }],
    ['the person may not read automations', () => { setUser('devices'); setFlows(true); }],
  ])('neither asks for nor shows flows when %s', async (_name, arrange) => {
    arrange();
    answer(() => ok([FLOW, NAMED]), () => ok([FLOW, NAMED]));
    open();
    search('nightly');
    await screen.findByText('host-10.1.2');
    expect(calls()).toEqual(['/search?q=nightly&deviceFields=identifiers']);
    expect(screen.queryByText('Nightly cleanup')).toBeNull();
  });
});
