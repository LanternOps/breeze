import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
fetchWithAuth.mockImplementation(async () => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => ({ data: [] }),
}));

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast: vi.fn() }));

import { useAuthStore } from '@/stores/auth';
import { i18n, loadLocale } from '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';

import { showToast } from '../shared/Toast';
import { parsePatchesHash } from '../patches/patchesHash';
import { parseListHash } from '../shared/list/useListHashState';
import { ANTIVIRUS_TILES } from './antivirusDeviceList';
import { ENCRYPTION_TILES } from './EncryptionPage';
import { FIREWALL_TILES } from './FirewallPage';
import { PASSWORD_POLICY_TILES } from './PasswordPolicyPage';
import { RECOMMENDATION_LINKS } from './recommendationLinks';
import RecommendationsPage from './RecommendationsPage';
import { threatsHrefFromOld } from './threats/oldThreatLinks';

const signIn = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);
beforeEach(() => signIn(['*', '*']));

describe('RecommendationsPage per-org actions (#9714)', () => {
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';
  const rec = (orgs: unknown[]) => ({
    id: 'rec-enable-firewall', title: 'Enable firewall', description: 'd', priority: 'high',
    category: 'firewall', status: 'open', impact: 'high', effort: 'low', affectedDevices: 3, steps: [], orgs,
  });
  const mockList = (orgs: unknown[]) => {
    const mock = fetchWithAuth;
    mock.mockReset();
    mock.mockImplementation((async (_url: string, init?: { method?: string }) => ({
      ok: true, status: 200, statusText: 'OK',
      json: async () => (init?.method === 'POST'
        ? { data: { id: 'rec-enable-firewall', status: 'completed' } }
        : { data: [rec(orgs)], summary: { total: 1, open: 1, completed: 0, dismissed: 0, criticalAndHigh: 1 } }),
    })) as never);
    return mock;
  };
  const findPost = (mock: ReturnType<typeof mockList>) =>
    mock.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === 'POST');
  const sent = (call: NonNullable<ReturnType<typeof findPost>>) => String(call[0]) + JSON.stringify(call[1]);

  it('acts per org: a completed org offers Reopen, an open org offers Complete/Dismiss, and each sends its own org + action', async () => {
    const mock = mockList([
      { orgId: ORG_A, status: 'completed', affectedDevices: 2 },
      { orgId: ORG_B, status: 'open', affectedDevices: 1 },
    ]);
    render(<RecommendationsPage />);
    const reopen = await screen.findByRole('button', { name: /reopen/i });
    expect(screen.getAllByRole('button', { name: /mark complete/i })).toHaveLength(1);
    fireEvent.click(reopen);
    await waitFor(() => {
      const post = findPost(mock);
      expect(post).toBeTruthy();
      expect(post![0]).toBe('/security/recommendations/rec-enable-firewall/reopen');
      expect(post![1]).toMatchObject({ method: 'POST', orgIdOverride: ORG_A });
    });
  });

  it("sends the clicked org's id with Mark Complete when a rec spans several orgs", async () => {
    const mock = mockList([
      { orgId: ORG_A, status: 'open', affectedDevices: 2 },
      { orgId: ORG_B, status: 'open', affectedDevices: 1 },
    ]);
    render(<RecommendationsPage />);
    const buttons = await screen.findAllByRole('button', { name: /mark complete/i });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    await waitFor(() => {
      const post = findPost(mock);
      expect(post).toBeTruthy();
      expect(post![1]).toMatchObject({ method: 'POST', orgIdOverride: ORG_B });
      expect(sent(post!)).not.toContain(ORG_A);
    });
  });

  it('sends the sole org id for a single-org recommendation', async () => {
    const mock = mockList([{ orgId: ORG_A, status: 'open', affectedDevices: 3 }]);
    render(<RecommendationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => {
      const post = findPost(mock);
      expect(post).toBeTruthy();
      expect(post![0]).toBe('/security/recommendations/rec-enable-firewall/dismiss');
      expect(post![1]).toMatchObject({ method: 'POST', orgIdOverride: ORG_A });
    });
  });
});

describe('RecommendationsPage org scope (#9642)', () => {
  it('refetches when the selected org changes', async () => {
    act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
    render(<RecommendationsPage />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    const before = fetchWithAuth.mock.calls.length;

    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));

    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBeGreaterThan(before));
  });
});

describe('RecommendationsPage card labels (#9643)', () => {
  const rec = (id: string, steps: string[]) => ({
    id,
    title: `Rec ${id}`,
    description: 'desc',
    priority: 'high',
    category: 'encryption',
    status: 'open',
    impact: 'high',
    effort: 'low',
    affectedDevices: 12,
    steps,
  });

  async function renderWithRecs() {
    fetchWithAuth.mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        data: [rec('one', ['a']), rec('many', ['a', 'b', 'c'])],
      }),
    }));
    render(<RecommendationsPage />);
    await screen.findByText('Rec one');
  }

  it('renders spaced "label: value" metadata', async () => {
    await renderWithRecs();
    expect(screen.getAllByText(/Impact: high/i)).toHaveLength(2);
    expect(screen.getAllByText(/Effort: low/i)).toHaveLength(2);
    expect(screen.getAllByText(/Devices: 12/i)).toHaveLength(2);
  });

  it('pluralises the remediation steps toggle through i18n', async () => {
    await renderWithRecs();
    expect(screen.getByRole('button', { name: '1 remediation step' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '3 remediation steps' })).toBeInTheDocument();
  });

  it('exposes stable test ids for E2E', async () => {
    await renderWithRecs();
    expect(screen.getByTestId('recommendations-page')).toBeInTheDocument();
    expect(screen.getByTestId('recommendation-card-one')).toBeInTheDocument();
    expect(screen.getByTestId('recommendation-card-many')).toBeInTheDocument();
  });
});

describe('RecommendationsPage: devices with no data', () => {
  const rec = {
    id: 'rec-enable-firewall', title: 'Enable firewall', description: 'd', priority: 'high', category: 'firewall', status: 'open',
    impact: 'high', effort: 'low', affectedDevices: 3, noDataDevices: 4, steps: [],
  };
  const serve = (body: unknown) => {
    fetchWithAuth.mockReset();
    fetchWithAuth.mockImplementation((async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => body })) as never);
  };

  it('shows the number apart from the affected devices, on the card and in the summary', async () => {
    serve({
      data: [rec],
      summary: {
        total: 1, open: 1, completed: 0, dismissed: 0, criticalAndHigh: 1, noDataDevices: 6,
        noData: [{ category: 'firewall', devices: 4 }, { category: 'patch_compliance', devices: 6 }],
      },
    });
    render(<RecommendationsPage />);
    const card = await screen.findByTestId('recommendation-card-rec-enable-firewall');
    expect(card).toHaveTextContent('Devices: 3');
    expect(screen.getByTestId('recommendation-no-data-rec-enable-firewall')).toHaveTextContent('No data: 4');
    expect(screen.getByTestId('recommendations-stat-no-data')).toHaveTextContent('Devices with no data6');
    // A category with nothing to recommend still says what was not measured.
    const list = screen.getByTestId('recommendations-no-data');
    expect(list).toHaveTextContent('Firewall: 4');
    expect(list).toHaveTextContent('Patch Compliance: 6');
  });

  it('says nothing about missing data when every device was measured', async () => {
    serve({ data: [{ ...rec, noDataDevices: 0 }], summary: { total: 1, open: 1, completed: 0, dismissed: 0, criticalAndHigh: 1, noDataDevices: 0, noData: [] } });
    render(<RecommendationsPage />);
    await screen.findByTestId('recommendation-card-rec-enable-firewall');
    expect(screen.queryByTestId('recommendation-no-data-rec-enable-firewall')).toBeNull();
    expect(screen.queryByTestId('recommendations-no-data')).toBeNull();
    expect(screen.getByTestId('recommendations-stat-no-data')).toHaveTextContent('Devices with no data0');
  });

  it('a failed read shows a dash, never 0 devices with no data', async () => {
    fetchWithAuth.mockReset();
    fetchWithAuth.mockImplementation((async () => ({ ok: false, status: 500, statusText: 'x', json: async () => ({}) })) as never);
    render(<RecommendationsPage />);
    expect(await screen.findByTestId('recommendations-stat-no-data')).toHaveTextContent('Devices with no data—');
  });

  it('a fleet with no posture reading at all shows a dash, never 0 devices with no data', async () => {
    serve({ data: [], summary: { total: 0, open: 0, completed: 0, dismissed: 0, criticalAndHigh: 0, noDataDevices: null, noData: [] } });
    render(<RecommendationsPage />);
    expect(await screen.findByTestId('recommendations-stat-no-data')).toHaveTextContent('Devices with no data—');
  });
});

describe('RecommendationsPage permission and words', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const serveTwo = () => fetchWithAuth.mockImplementation((async () => ({
    ok: true, status: 200, statusText: 'OK',
    json: async () => ({ data: [
      { id: 'r1', title: 'Enable firewall', description: 'd', priority: 'critical', category: 'firewall', status: 'open',
        impact: 'high', effort: 'low', affectedDevices: 1, steps: [], orgs: [{ orgId: 'org-a', status: 'open', affectedDevices: 1 }] },
      { id: 'r2', title: 'Encrypt disks', description: 'd', priority: 'low', category: 'encryption', status: 'dismissed',
        impact: 'high', effort: 'low', affectedDevices: 1, steps: [], orgs: [{ orgId: 'org-a', status: 'dismissed', affectedDevices: 1 }] },
    ] }),
  })) as never);

  it.each([
    ['offers no action to a viewer', ['devices', 'read'], 0],
    ['offers them with devices:write', ['devices', 'write'], 1],
  ] as Array<[string, [string, string], number]>)('%s', async (_name, permission, count) => {
    signIn(permission);
    serveTwo();
    render(<RecommendationsPage />);
    await screen.findByText('Enable firewall');
    for (const name of ['Mark Complete', 'Dismiss', 'Reopen']) {
      expect(screen.queryAllByRole('button', { name })).toHaveLength(count);
    }
  });

  it('shows priority, status, impact and effort in the language of the console', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    serveTwo();
    render(<RecommendationsPage />);
    const card = await screen.findByTestId('recommendation-card-r2');
    expect(card).toHaveTextContent('Verworfen');
    expect(card).toHaveTextContent('Hoch');
    expect(card).toHaveTextContent('Niedrig');
    expect(card).not.toHaveTextContent(/dismissed|high|low/);
  });
});

describe('RecommendationsPage says more', () => {
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const rec = (over: Record<string, unknown> = {}) => ({
    id: 'rec-1', title: 'Turn on encryption', description: 'd', priority: 'high', category: 'encryption', status: 'open',
    impact: 'high', effort: 'low', affectedDevices: 3, steps: [], orgs: [{ orgId: ORG_A, status: 'open', affectedDevices: 3 }], ...over,
  });
  const all = [
    rec(), rec({ id: 'rec-2', priority: 'critical', status: 'completed', category: 'vulnerability_management' }),
    rec({ id: 'rec-3', priority: 'critical', status: 'dismissed' }), rec({ id: 'rec-4', priority: 'low' }),
  ];
  const serve = () => fetchWithAuth.mockImplementation((async (url: string, init?: { method?: string }) => {
    const status = new URL(url, 'http://x').searchParams.get('status');
    const body = init?.method === 'POST'
      ? { data: { id: 'rec-1', status: 'completed' } }
      : { data: status ? all.filter((r) => r.status === status) : all, summary: { total: 4, open: 2, completed: 1, dismissed: 1, criticalAndHigh: 3, noDataDevices: 0 } };
    return { ok: true, status: 200, statusText: 'OK', json: async () => body };
  }) as never);
  const listReads = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('limit=50'));

  beforeEach(() => {
    fetchWithAuth.mockReset();
    vi.mocked(showToast).mockReset();
    window.history.replaceState(null, '', '/security/recommendations');
    act(() => useOrgStore.setState({ currentOrgId: null, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never));
    serve();
  });

  it('counts only open ones as critical and high', async () => {
    render(<RecommendationsPage />);
    expect(await screen.findByText('Open critical + high')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Open critical + high').parentElement).toHaveTextContent('Open critical + high1'));
  });

  it('says that the open critical and high ones could not be counted', async () => {
    const served = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((async (url: string, init?: never) => (
      String(url).includes('limit=100') ? { ok: false, status: 500, statusText: 'ERROR', json: async () => ({}) } : served(url, init)
    )) as never);
    render(<RecommendationsPage />);
    expect(await screen.findByTestId('recommendations-urgent-error')).toBeInTheDocument();
    expect(screen.getByText('Open critical + high').parentElement).toHaveTextContent('Open critical + high—');
  });

  it('names the one organization of a card while all are in view', async () => {
    render(<RecommendationsPage />);
    expect((await screen.findAllByText('Alpha Org · Open')).length).toBeGreaterThan(0);
  });

  it('says that an action worked, for what and whom, and that a completed one can open again', async () => {
    render(<RecommendationsPage />);
    expect(await screen.findByText(/opens again when a later reading still shows the problem/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /mark complete/i })[0]!);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: expect.stringMatching(/"Turn on encryption" marked complete for Alpha Org\. It opens again/),
    })));
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!);
    await waitFor(() => expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: '"Turn on encryption" dismissed for Alpha Org.' })));
  });

  const chip = (name: string) => within(screen.getByTestId('recommendations-filter')).getByRole('button', { name });

  it('filters with the shared bar, keeps it in the address, and starts at page 1', async () => {
    window.history.replaceState(null, '', '/security/recommendations#page=2');
    render(<RecommendationsPage />);
    await waitFor(() => expect(listReads().at(-1)).toContain('page=2'));
    fireEvent.click(chip('Open'));
    await waitFor(() => expect(listReads().at(-1)).toBe('/security/recommendations?page=1&limit=50&status=open'));
    fireEvent.click(chip('High'));
    await waitFor(() => expect(listReads().at(-1)).toBe('/security/recommendations?page=1&limit=50&priority=high&status=open'));
    expect(parseListHash(window.location.hash).filter?.conditions).toEqual([
      { field: 'status', operator: 'equals', value: 'open' }, { field: 'priority', operator: 'equals', value: 'high' },
    ]);
    expect(window.location.hash).not.toContain('page=');
  });

  it('opens a link from before the shared bar with its filters, and asks for nothing else first', async () => {
    window.history.replaceState(null, '', '/security/recommendations#category=encryption&status=open');
    render(<RecommendationsPage />);
    await screen.findAllByText('Turn on encryption');
    expect(listReads()).toEqual(['/security/recommendations?page=1&limit=50&category=encryption&status=open']);
  });

  it('reads nothing for a filter it does not have, says so, and Clear shows all', async () => {
    window.history.replaceState(null, '', '/security/recommendations#priority=huge');
    render(<RecommendationsPage />);
    fireEvent.click(await screen.findByTestId('recommendations-held-clear'));
    expect((await screen.findAllByText('Turn on encryption')).length).toBeGreaterThan(0);
    expect(listReads()).toEqual(['/security/recommendations?page=1&limit=50']);
  });

  it('a tile opens the list it counts, whatever was filtered before', async () => {
    window.history.replaceState(null, '', '/security/recommendations#category=encryption');
    render(<RecommendationsPage />);
    fireEvent.click(await screen.findByRole('link', { name: /^Completed/ }));
    await waitFor(() => expect(listReads().at(-1)).toBe('/security/recommendations?page=1&limit=50&status=completed'));
    fireEvent.click(screen.getByRole('link', { name: /^Total/ }));
    await waitFor(() => expect(listReads().at(-1)).toBe('/security/recommendations?page=1&limit=50'));
  });

  it('a card leads to the page of its category, unless the category mixes several', async () => {
    render(<RecommendationsPage />);
    const links = await screen.findAllByRole('link', { name: 'Open Encryption' });
    expect(links).toHaveLength(3);
    expect(links[0]).toHaveAttribute('href', '/security/encryption');
  });

  it('a card and its steps lead to the devices that have the problem now, and to where a step is done', async () => {
    fetchWithAuth.mockImplementation((async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ data: [
      rec({ id: 'rec-enable-firewall', category: 'firewall', steps: ['Audit policy exceptions.', 'Enforce firewall state.', 'Validate traffic.'] }),
      rec({ id: 'rec-patch-compliance', category: 'patch_compliance', steps: ['Prioritize devices.', 'Schedule windows.', 'Reassess.'] }),
      rec({ id: 'rec-active-threats', category: 'vulnerability_management', steps: ['Contain devices.'] }),
    ] }) })) as never);
    render(<RecommendationsPage />);
    const firewall = await screen.findByTestId('recommendation-card-rec-enable-firewall');
    const off = within(screen.getByTestId('recommendation-links-rec-enable-firewall')).getByRole('link', { name: 'Devices with the firewall off now' });
    expect(off).toHaveAttribute('href', RECOMMENDATION_LINKS.firewallOff);
    fireEvent.click(within(firewall).getByRole('button', { name: '3 remediation steps' }));
    const steps = within(firewall).getAllByRole('listitem');
    expect(steps.map((step) => within(step).queryByRole('link')?.textContent ?? null)).toEqual([null, 'Devices with the firewall off now', null]);
    const patches = screen.getByTestId('recommendation-card-rec-patch-compliance');
    fireEvent.click(within(patches).getByRole('button', { name: '3 remediation steps' }));
    expect(within(patches).getByRole('link', { name: 'Configuration Policies' })).toHaveAttribute('href', '/configuration-policies');
    expect(screen.getByTestId('recommendations-links-differ')).toHaveTextContent('the lists can hold other devices than the number counts');
    // The mixed category says what its number is made of.
    const mixed = screen.getByTestId('recommendation-card-rec-active-threats');
    expect(mixed).toHaveTextContent('counts together the devices with an active threat, with risky open ports or with an old operating system');
    expect(within(mixed).getByRole('link', { name: 'Active threats now' })).toHaveAttribute('href', RECOMMENDATION_LINKS.activeThreats);
    expect(firewall).not.toHaveTextContent('counts together');
  });
});

describe('The links of the recommendations open what their target reads', () => {
  const only = (href: string) => parseListHash(href.slice(href.indexOf('#'))).filter?.conditions;
  it.each([
    ['unprotected', '/security/antivirus', ANTIVIRUS_TILES.unprotected],
    ['firewallOff', '/security/firewall', FIREWALL_TILES.disabled],
    ['unencrypted', '/security/encryption', ENCRYPTION_TILES.unencrypted],
    ['partlyEncrypted', '/security/encryption', ENCRYPTION_TILES.partial],
    ['passwordsNonCompliant', '/security/password-policy', PASSWORD_POLICY_TILES.nonCompliant],
  ] as const)('%s: the page and the condition of its own number', (link, path, condition) => {
    expect(RECOMMENDATION_LINKS[link].split('#')[0]).toBe(path);
    expect(only(RECOMMENDATION_LINKS[link])).toEqual([condition]);
  });

  it('more than 2 administrators, active threats and critical patches', () => {
    expect(only(RECOMMENDATION_LINKS.manyAdmins)).toEqual([{ field: 'securityStatus.adminAccounts', operator: 'greaterThan', value: 2 }]);
    const [threats, hash] = RECOMMENDATION_LINKS.activeThreats.split('#');
    expect(threats).toBe('/security/threats');
    expect(parseListHash(`#${hash}`, { hashPrefix: 'findings' }).filter?.conditions).toEqual([
      { field: 'source', operator: 'equals', value: 'breeze' }, { field: 'state', operator: 'equals', value: 'open' },
    ]);
    // The same list as the address that these links had before.
    expect(RECOMMENDATION_LINKS.activeThreats).toBe(threatsHrefFromOld('/security/vulnerabilities', '#status=active'));
    expect(parsePatchesHash(RECOMMENDATION_LINKS.criticalPatches.split('#')[1]!)).toMatchObject({ tab: 'compliance', status: 'critical' });
  });
});
