import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useOrgStore } from '@/stores/orgStore';
import ScoreDetailPage from './ScoreDetailPage';

const part = (category: string, score: number, status: string) => ({
  category, label: category, score, weight: 10, status, affectedDevices: 1, totalDevices: 10,
});
const serve = (devicesAudited = 10) => fetchWithAuth.mockResolvedValue({
  ok: true,
  status: 200,
  json: async () => ({
    data: {
      overallScore: 82, grade: 'B', devicesAudited,
      components: [
        part('av_health', 95, 'good'), part('firewall', 82, 'warning'), part('encryption', 65, 'critical'), part('password_policy', 95, 'good'),
        part('admin_exposure', 95, 'good'), part('open_ports', 95, 'good'), part('os_currency', 95, 'good'), part('patch_compliance', 95, 'good'),
      ],
    },
  }),
});
const row = async (name: string) => (await screen.findByText(name)).closest('tr')!;

describe('ScoreDetailPage', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('draws the bar in the colour of the badge beside it', async () => {
    serve();
    render(<ScoreDetailPage />);
    for (const [name, badge, colour] of [['Antivirus', 'Good', 'emerald'], ['Firewall', 'Warning', 'amber'], ['Encryption', 'Critical', 'red']] as const) {
      const cells = await row(name);
      expect(within(cells).getByText(badge)).toBeInTheDocument();
      expect(cells.querySelector('[class*="bg-emerald"],[class*="bg-amber"],[class*="bg-red"]')!.className).toContain(`bg-${colour}-`);
    }
  });

  it('a part leads to its page; one without a page of its own is no link', async () => {
    serve();
    render(<ScoreDetailPage />);
    const table = (await row('Antivirus')).closest('table')!;
    expect(within(table).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/security/antivirus', '/security/firewall', '/security/encryption', '/security/password-policy', '/security/admin-audit', '/patches',
    ]);
  });

  it('says that the score stops at 2,000 devices once that many are audited', async () => {
    serve(2000);
    render(<ScoreDetailPage />);
    expect(await screen.findByTestId('security-score-capped')).toHaveTextContent('The score and the recommendations cover at most 2,000 devices.');
  });

  it('says nothing of the limit below it', async () => {
    serve(1999);
    render(<ScoreDetailPage />);
    await row('Antivirus');
    expect(screen.queryByTestId('security-score-capped')).toBeNull();
  });
});

describe('Whose score it is', () => {
  const scope = (state: object) => act(() => useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Alpha Org' }, { id: 'org-b', name: 'Beta Org' }], ...state } as never));
  afterEach(() => act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] } as never)));
  beforeEach(() => { fetchWithAuth.mockReset(); });

  it('says that it is of all organizations, then of the one chosen, and drops the former score at once', async () => {
    serve();
    scope({ currentOrgId: null, allOrgs: true });
    render(<ScoreDetailPage />);
    expect(await screen.findByText('Score breakdown by category · All organizations together')).toBeInTheDocument();
    expect(await screen.findByText('82/100')).toBeInTheDocument();
    fetchWithAuth.mockReturnValue(new Promise(() => {}));
    scope({ currentOrgId: 'org-a', allOrgs: false });
    expect(screen.getByText('Score breakdown by category · Organization: Alpha Org')).toBeInTheDocument();
    expect(screen.queryByText('82/100')).toBeNull();
    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBeGreaterThan(1));
  });

  it('says nothing of it before the choice is known', async () => {
    serve();
    render(<ScoreDetailPage />);
    expect(await screen.findByText('Score breakdown by category')).toBeInTheDocument();
  });
});
