import { i18n, loadLocale } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: session.permissions }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } }),
}));
const orgState = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  allOrgs: true,
  organizations: [{ id: 'org-1', name: 'First Org' }, { id: 'org-2', name: 'Second Org' }],
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select: (s: typeof orgState) => unknown) => select(orgState), { getState: () => orgState }),
}));

import AnalyticsPage from './AnalyticsPage';
import { fetchWithAuth } from '../../stores/auth';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

const respond = (body: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body), json: async () => body }) as unknown as Response;
const routes: Record<string, unknown> = {
  '/analytics/sla': { data: [{ id: 'sla-1', name: 'Gold', orgId: 'org-1', uptimeTarget: 99.9 }], pagination: { total: 1 } },
  '/analytics/sla/sla-1/compliance': { liveUptime: 99.95, uptimeTarget: 99.9 },
  '/analytics/executive-summary': { data: { trendData: [{ timestamp: '2026-12-14 00:00:00', value: 3 }], trendLabel: 'Weekly enrollments' } },
};

beforeEach(() => {
  session.permissions = [{ resource: '*', action: '*' }];
  Object.assign(orgState, { currentOrgId: null, allOrgs: true });
  window.history.replaceState(null, '', '/analytics#sla');
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (input) => respond(routes[String(input).split('?')[0]!] ?? {}));
});

describe('the card of the only agreement', () => {
  const card = async () => within(await screen.findByTestId('analytics-sla-card'));

  it('says whose it is while all organizations are in view', async () => {
    render(<AnalyticsPage />);
    expect((await card()).getByText('Gold')).toBeInTheDocument();
    expect((await card()).getByRole('link', { name: 'First Org' })).toHaveAttribute('href', '/organizations/org-1');
  });

  it('says it as text to a person who may not open the organization', async () => {
    session.permissions = [{ resource: 'analytics', action: 'read' }];
    render(<AnalyticsPage />);
    expect((await card()).getByText('First Org').closest('a')).toBeNull();
  });

  it('names the organization of the figures on screen while those of another agreement are read', async () => {
    let answer!: (response: Response) => void;
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
      const path = String(input).split('?')[0]!;
      if (path === '/analytics/sla') {
        return respond({ data: [{ id: 'sla-1', name: 'Gold', orgId: 'org-1' }, { id: 'sla-2', name: 'Silver', orgId: 'org-2' }], pagination: { total: 2 } });
      }
      if (path === '/analytics/sla/sla-2/compliance') return new Promise<Response>((resolve) => { answer = resolve; });
      return respond(routes[path] ?? {});
    });
    render(<AnalyticsPage />);
    expect((await card()).getByText('First Org')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('analytics-sla-select'), { target: { value: 'sla-2' } });
    await waitFor(() => expect(answer).toBeDefined());
    expect((await card()).getByText('Gold')).toBeInTheDocument();
    expect((await card()).getByText('First Org')).toBeInTheDocument();
    answer(respond({ liveUptime: 97, uptimeTarget: 95 }));
    await waitFor(async () => expect((await card()).getByText('Second Org')).toBeInTheDocument());
    expect((await card()).getByText('Silver')).toBeInTheDocument();
  });

  it('does not repeat the organization that the header names', async () => {
    Object.assign(orgState, { currentOrgId: 'org-1', allOrgs: false });
    render(<AnalyticsPage />);
    expect((await card()).queryByText('First Org')).toBeNull();
  });
});

describe('the weekly trend', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('is named in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    window.history.replaceState(null, '', '/analytics');
    render(<AnalyticsPage />);
    const trend = within(await screen.findByTestId('analytics-trend-card'));
    expect(await trend.findByRole('heading', { name: 'Registrierungen pro Woche' })).toBeInTheDocument();
    expect(trend.queryByText('Weekly enrollments')).toBeNull();
  });
});
