import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentImpactDto } from '@breeze/shared';

// A person of an organization: only they can be limited to some sites.
const session = vi.hoisted(() => ({ scope: 'organization' }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { id: 'u1' }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: session.scope, orgId: 'org-1' }))}.x` } }),
}));
let mockCurrentOrgId: string | null = 'org-1';
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector({ currentOrgId: mockCurrentOrgId, allOrgs: mockCurrentOrgId === null, organizations: [] }),
}));
vi.mock('recharts', () => Object.fromEntries(
  ['ResponsiveContainer', 'BarChart', 'Bar', 'XAxis', 'YAxis', 'Tooltip', 'CartesianGrid', 'Legend'].map((name) => [name, () => null])));
vi.mock('./ImpactMeasuredBand', () => ({ default: () => null }));
vi.mock('./ImpactHelpdeskBand', () => ({ default: () => null }));
vi.mock('./WispTrustSection', () => ({ default: () => null }));
vi.mock('./ImpactSpendSection', () => ({ default: () => null, useImpactSpend: () => ({ data: null }), impactSpendPdfRows: () => [] }));

import ImpactPage from './ImpactPage';
import { fetchWithAuth } from '../../stores/auth';
import { runLogoutHooks } from '../../stores/logoutHooks';
import { countedFromHash } from './runFilterQuery';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const counters = {
  alertsJudged: 10, noiseFlagged: 4, suppressionsApplied: 3, ticketsTriaged: 7, draftsSent: 5, fixesProposed: 9, fixesExecuted: 2,
  fixWatchesHeld: 6, fixWatchesRecurred: 1, narrativesDelivered: 8, fleetDesignsDelivered: 1, estSecondsSaved: 18_000, llmCents: 4321,
};
const weights = { alertJudged: 60, noiseFlagged: 60, ticketTriaged: 60, draftSent: 60, fixExecuted: 60, narrativeDelivered: 60 };
let impact: AiAgentImpactDto;
let me: () => Response;

beforeEach(() => {
  runLogoutHooks(); // the limit is kept for the session
  session.scope = 'organization';
  mockCurrentOrgId = 'org-1';
  window.history.pushState({}, '', '/ai-agents/impact');
  // The answer is of days long gone: the link has to take them from here, not from the clock.
  impact = {
    schemaVersion: 1, window: 30, through: '2026-08-31', rebuiltAt: '2026-09-01T02:00:00.000Z', totals: { ...counters },
    series: [{ day: '2026-08-02', ...counters }, { day: '2026-08-31', ...counters }],
    byOrg: [], byOrgTruncated: false, positiveFeedback: { up: 0, down: 0, rate: null }, promoteEligibleCount: null,
    weights: { effective: weights, overrides: null }, canEditWeights: false,
  } as unknown as AiAgentImpactDto;
  me = () => json({ id: 'u1', siteRestricted: false });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => (String(url) === '/users/me' ? me() : json({ data: impact })));
});

const tile = () => screen.findByTestId('ai-impact-tile-tickets-triaged');
const NOTE = 'ai-impact-counted-note';

describe('the figure "Tickets triaged"', () => {
  it('opens the runs it counts, in the organization and on the days of its own answer', async () => {
    render(<ImpactPage />);
    const link = await screen.findByRole('link', { name: /Tickets triaged/ });
    expect(link).toHaveTextContent('7');
    const [path, hash] = link.getAttribute('href')!.split('#');
    expect(path).toBe('/ai-agents/runs');
    expect(countedFromHash(`#${hash}`)).toEqual({ counter: 'ticketsTriaged', from: '2026-08-02', to: '2026-08-31' });
    expect(new URLSearchParams(hash).get('org')).toBe('org-1');
  });

  it('keeps all organizations when it counts several', async () => {
    mockCurrentOrgId = null;
    render(<ImpactPage />);
    const link = await screen.findByRole('link', { name: /Tickets triaged/ });
    expect(new URLSearchParams(link.getAttribute('href')!.split('#')[1]).has('org')).toBe(false);
  });

  it('is no link for a person who is limited to certain sites', async () => {
    me = () => json({ id: 'u1', siteRestricted: true });
    render(<ImpactPage />);
    expect(await tile()).toHaveTextContent('7');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/users/me'));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect((await tile()).closest('a')).toBeNull();
    expect(screen.queryByTestId(NOTE)).toBeNull();
  });

  it.each([
    ['cannot be read', () => json({}, 500)],
    ['is not in the answer', () => json({ id: 'u1' })],
  ])('is no link while the site limit %s', async (_what, answer) => {
    me = answer;
    render(<ImpactPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/users/me'));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect((await tile()).closest('a')).toBeNull();
  });

  it('is a link for a person of the partner, who is asked nothing', async () => {
    session.scope = 'partner';
    render(<ImpactPage />);
    expect(await screen.findByRole('link', { name: /Tickets triaged/ })).toHaveTextContent('7');
    expect(fetchMock).not.toHaveBeenCalledWith('/users/me');
  });

  it('is no link when it is 0', async () => {
    impact.totals.ticketsTriaged = 0;
    render(<ImpactPage />);
    expect((await tile()).closest('a')).toBeNull();
  });

  it.each(['2026-08-10T02:00:00.000Z', '2026-09-01T02:00:00.000Z'])('says beside the link that the list can show runs not counted yet (oldest count %s)', async (rebuiltAt) => {
    impact.rebuiltAt = rebuiltAt;
    render(<ImpactPage />);
    expect(await screen.findByTestId(NOTE)).toHaveTextContent('can show runs that are not counted yet');
    expect((await tile()).closest('a')).not.toBeNull();
  });

  it('leaves the figures that count something else than runs as they are', async () => {
    render(<ImpactPage />);
    await screen.findByRole('link', { name: /Tickets triaged/ });
    for (const id of ['alerts-judged', 'noise-flagged', 'drafts-sent', 'fixes-executed']) {
      expect(screen.getByTestId(`ai-impact-tile-${id}`).closest('a')).toBeNull();
    }
  });
});

describe('"Tickets triaged" of one organization', () => {
  const row = (orgId: string, ticketsTriaged: number) => ({ orgId, orgName: `Name of ${orgId}`, alertsJudged: 11, ticketsTriaged, fixesExecuted: 12, estSecondsSaved: 60, llmCents: 100 });
  beforeEach(() => {
    mockCurrentOrgId = null;
    session.scope = 'partner';
    impact.byOrg = [row('org-a', 5), row('org-b', 0)] as unknown as AiAgentImpactDto['byOrg'];
  });
  const cellsOf = async (orgId: string) => within(await screen.findByTestId(`ai-impact-by-org-row-${orgId}`));

  it('opens the runs it counts, of that organization and on the days of the answer', async () => {
    render(<ImpactPage />);
    const link = (await cellsOf('org-a')).getByRole('link', { name: '5' });
    const [path, hash] = link.getAttribute('href')!.split('#');
    expect(path).toBe('/ai-agents/runs');
    expect(countedFromHash(`#${hash}`)).toEqual({ counter: 'ticketsTriaged', from: '2026-08-02', to: '2026-08-31' });
    expect(new URLSearchParams(hash).get('org')).toBe('org-a');
  });

  it('is no link when it is 0, and neither are the figures that count something else', async () => {
    render(<ImpactPage />);
    expect((await cellsOf('org-b')).queryByRole('link', { name: '0' })).toBeNull();
    const first = await cellsOf('org-a');
    for (const figure of ['11', '12']) expect(first.queryByRole('link', { name: figure })).toBeNull();
  });

  it('is no link for a person who is limited to certain sites', async () => {
    session.scope = 'organization';
    me = () => json({ id: 'u1', siteRestricted: true });
    render(<ImpactPage />);
    const first = await cellsOf('org-a');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/users/me'));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(first.queryByRole('link', { name: '5' })).toBeNull();
  });
});
