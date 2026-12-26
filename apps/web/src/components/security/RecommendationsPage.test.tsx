import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

import { useAuthStore } from '@/stores/auth';
import { i18n, loadLocale } from '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';

import RecommendationsPage from './RecommendationsPage';

const signIn = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);
beforeEach(() => signIn(['*', '*']));

describe('RecommendationsPage filter selects accessible name (#7156)', () => {
  it('gives the priority/category/status filter selects a real accessible name', async () => {
    render(<RecommendationsPage />);
    expect(await screen.findByRole('combobox', { name: 'Priority' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Category' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });
});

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
    fireEvent.click(await screen.findByRole('button', { name: /dismiss/i }));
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
