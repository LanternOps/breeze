import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { AiAgentImpactDto } from '@breeze/shared';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
// Reads for itself; what it decides is tested in ImpactPage.links.test.tsx.
vi.mock('@/lib/siteLimit', () => ({ useSiteLimit: () => 'unknown' }));

// Pin the org-scope selectors so the page doesn't reach for a real store —
// same pattern as RunsListPage.test.tsx.
let mockCurrentOrgId: string | null = 'org-1';
let mockAllOrgs = false;
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null; allOrgs: boolean; organizations: Array<{ id: string; name: string }> }) => unknown) =>
    selector({ organizations: [{ id: 'org-1', name: 'Acme Corp' }], currentOrgId: mockCurrentOrgId, allOrgs: mockAllOrgs }),
}));

// recharts' ResponsiveContainer measures itself with ResizeObserver and renders
// NOTHING at jsdom's zero width, so the real chart can never carry an
// assertion. Stub it and capture the `data` prop instead: the thing under test
// is the DISJOINT series this page computes, not recharts' SVG.
const chartDataCalls: Array<Array<Record<string, unknown>>> = [];
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children, width }: { children?: ReactNode; width?: number | string }) => <div data-testid="ai-impact-chart-box" data-width={width}>{children}</div>,
  BarChart: ({ data, children }: { data?: Array<Record<string, unknown>>; children?: ReactNode }) => {
    chartDataCalls.push(data ?? []);
    return <div>{children}</div>;
  },
  Bar: ({ dataKey }: { dataKey?: string }) => <div data-testid={`ai-impact-chart-series-${dataKey}`} />,
  XAxis: ({ tickFormatter }: { tickFormatter?: (day: string) => string }) => <span data-testid="ai-impact-chart-day">{tickFormatter?.('2026-08-31')}</span>,
  YAxis: () => null,
  Tooltip: () => null,
  CartesianGrid: () => null,
  Legend: () => null,
}));

// runAction toasts through this module; capturing it here also captures the
// page's own non-ActionError fallback toast.
const toasts: Array<{ message: string; type: string }> = [];
vi.mock('../shared/Toast', () => ({
  showToast: (toast: { message: string; type: string }) => {
    toasts.push(toast);
  },
}));

const exportReportCalls: Array<{ rows: unknown[]; opts: Record<string, unknown> }> = [];
vi.mock('../reports/reportExport', () => ({
  exportReport: (rows: unknown[], opts: Record<string, unknown>) => {
    exportReportCalls.push({ rows, opts });
    return Promise.resolve();
  },
}));

// W04 (#5761): the measured band fetches its OWN data through fetchWithAuth and
// has its own full test suite (ImpactMeasuredBand.test.tsx). Stub it here, or
// its fetch consumes this file's mockResolvedValueOnce sequences.
vi.mock('./ImpactMeasuredBand', () => ({
  default: () => <div data-testid="ai-impact-measured-band-stub" />,
}));
// W01 (#12384): the helpdesk band also fetches its own data and has its own
// suite (ImpactHelpdeskBand.test.tsx).
vi.mock('./ImpactHelpdeskBand', () => ({
  default: ({ window: w }: { window: number }) => <div data-testid="ai-impact-helpdesk-stub" data-window={w} />,
}));
// W02 (#12956): the Wisp trust section also fetches its own data and has its
// own suite (WispTrustSection.test.tsx); here only that it is mounted, with the window.
vi.mock('./WispTrustSection', () => ({
  default: ({ window: w }: { window: number }) => <div data-testid="ai-impact-wisp-trust-stub" data-window={w} />,
}));

// #16113: the spend section reads for itself and has its own suite
// (ImpactSpendSection.test.tsx); here only what the page hands it.
const spendArgs: unknown[][] = [];
let mockSpendRows: Array<{ metric: string; value: string }> = [];
vi.mock('./ImpactSpendSection', () => ({
  default: () => <div data-testid="ai-impact-spend-stub" />,
  useImpactSpend: (...args: unknown[]) => { spendArgs.push(args); return { data: null, error: null, loading: true, loadedAt: null, reload: () => {} }; },
  impactSpendPdfRows: () => mockSpendRows,
}));

// The drawer has its own full test suite (ImpactWeightsDrawer.test.tsx) —
// stub it here to a thin marker so this page's tests exercise only the
// gating (canEditWeights) and the open/close wiring, not the drawer's own
// save/reset behavior.
vi.mock('./ImpactWeightsDrawer', () => ({
  default: ({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) =>
    open ? (
      <div data-testid="ai-impact-weights-drawer-stub">
        <button type="button" data-testid="stub-drawer-close" onClick={onClose}>
          close
        </button>
        <button type="button" data-testid="stub-drawer-saved" onClick={onSaved}>
          saved
        </button>
      </div>
    ) : null,
}));

import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import ImpactPage from './ImpactPage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

// NON-UNIFORM by construction: every counter and every day carries a distinct
// value, so a tile or a chart series wired to the wrong field fails instead of
// coincidentally matching its neighbour.
function dto(overrides: Partial<AiAgentImpactDto> = {}): AiAgentImpactDto {
  return {
    schemaVersion: 1,
    window: 30,
    through: '2026-08-31',
    rebuiltAt: '2026-09-01T02:00:00.000Z',
    totals: {
      alertsJudged: 10,
      noiseFlagged: 4,
      suppressionsApplied: 3,
      ticketsTriaged: 7,
      draftsSent: 5,
      fixesProposed: 9,
      fixesExecuted: 2,
      fixWatchesHeld: 6,
      fixWatchesRecurred: 1,
      narrativesDelivered: 8,
      fleetDesignsDelivered: 0,
      estSecondsSaved: 18_000,
      llmCents: 4321,
    },
    series: [
      {
        day: '2026-08-30',
        alertsJudged: 10,
        noiseFlagged: 4,
        suppressionsApplied: 3,
        ticketsTriaged: 7,
        draftsSent: 5,
        fixesProposed: 9,
        fixesExecuted: 2,
        fixWatchesHeld: 6,
        fixWatchesRecurred: 1,
        narrativesDelivered: 8,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 12_000,
        llmCents: 1111,
      },
      {
        day: '2026-08-31',
        alertsJudged: 21,
        noiseFlagged: 30,
        suppressionsApplied: 22,
        ticketsTriaged: 23,
        draftsSent: 24,
        fixesProposed: 25,
        fixesExecuted: 26,
        fixWatchesHeld: 27,
        fixWatchesRecurred: 28,
        narrativesDelivered: 29,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 6_000,
        llmCents: 3210,
      },
    ],
    byOrg: [],
    byOrgTruncated: false,
    positiveFeedback: { up: 12, down: 3, rate: 0.8 },
    promoteEligibleCount: 5,
    weights: {
      effective: {
        alertJudged: 90,
        noiseFlagged: 240,
        ticketTriaged: 360,
        draftSent: 300,
        fixExecuted: 900,
        narrativeDelivered: 1800,
      },
      overrides: null,
    },
    canEditWeights: true,
    ...overrides,
  };
}

function mockImpact(body: AiAgentImpactDto | (() => AiAgentImpactDto)) {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/api/ai/agents/impact/rebuild')) {
      return Promise.resolve(json({ queued: 1, from: '2026-06-03', through: '2026-08-31' }, true, 202));
    }
    if (url.startsWith('/api/ai/agents/impact')) {
      return Promise.resolve(json({ data: typeof body === 'function' ? body() : body }));
    }
    return Promise.resolve(json({ data: null }, false, 404));
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  chartDataCalls.length = 0;
  toasts.length = 0;
  exportReportCalls.length = 0;
  spendArgs.length = 0;
  mockSpendRows = [];
  mockCurrentOrgId = 'org-1';
  mockAllOrgs = false;
  window.location.hash = '';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ImpactPage', () => {
  it('renders each counter tile from the DTO, and the estimate beside actual spend', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
    expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toHaveTextContent('10');
    expect(screen.getByTestId('ai-impact-tile-noise-flagged')).toHaveTextContent('4');
    expect(screen.getByTestId('ai-impact-tile-tickets-triaged')).toHaveTextContent('7');
    expect(screen.getByTestId('ai-impact-tile-drafts-sent')).toHaveTextContent('5');
    expect(screen.getByTestId('ai-impact-tile-fixes-executed')).toHaveTextContent('2');

    // 18000 s = 5 hours, and the label must say it is an ESTIMATE.
    const estimate = screen.getByTestId('ai-impact-tile-est-seconds-saved');
    expect(estimate).toHaveTextContent('Estimated time saved');
    expect(estimate).toHaveTextContent('5');
    // 4321 cents rendered as money, never as a raw cent count.
    expect(screen.getByTestId('ai-impact-tile-llm-cents')).toHaveTextContent('$43.21');
    // The caption names the unit basis and points at the control that changes it.
    expect(estimate).toHaveTextContent('Based on per-outcome allowances');
    expect(estimate).toHaveTextContent('edit weights to adjust');
  });

  it('shows the six effective weights in an accessible, closed-by-default disclosure (not a title= tooltip)', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-est-seconds-saved')).toBeInTheDocument());
    // Never a bare title= tooltip — the methodology must be reachable without hover.
    expect(screen.getByTestId('ai-impact-tile-est-seconds-saved')).not.toHaveAttribute('title');

    const disclosure = screen.getByTestId('ai-impact-est-seconds-saved-disclosure');
    // The figure is a shared stat card: what it counts, and nothing to unfold inside it.
    expect(screen.getByTestId('ai-impact-tile-est-seconds-saved')).not.toContainElement(disclosure);
    expect(screen.getByTestId('ai-impact-tile-est-seconds-saved')).toHaveClass('h-full', 'shadow-xs');
    expect(disclosure).not.toHaveAttribute('open');
    expect(disclosure).toHaveTextContent('How is this estimated?');
    // Six priced outcomes, in minutes: 90s, 240s, 360s, 300s, 900s, 1800s.
    for (const minutes of ['1.5', '4', '6', '5', '15', '30']) {
      expect(disclosure).toHaveTextContent(minutes);
    }
  });

  it('defaults to the 30-day window and refetches + rewrites the hash on change', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/ai/agents/impact?window=30');

    fireEvent.click(screen.getByTestId('ai-impact-window-90'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => url === '/api/ai/agents/impact?window=90')).toBe(true),
    );
    expect(window.location.hash).toBe('#90');
  });

  it('mounts the Wisp trust section with the page window (#12956 W02)', async () => {
    window.location.hash = '#7';
    mockImpact(dto());
    render(<ImpactPage />);

    const section = await screen.findByTestId('ai-impact-wisp-trust-stub');
    expect(section).toHaveAttribute('data-window', '7');
  });

  it('mounts the helpdesk band with the page window, after the measured band and before Wisp (#12384 W01)', async () => {
    window.location.hash = '#7';
    mockImpact(dto());
    render(<ImpactPage />);

    const band = await screen.findByTestId('ai-impact-helpdesk-stub');
    expect(band).toHaveAttribute('data-window', '7');
    const measured = screen.getByTestId('ai-impact-measured-band-stub');
    const wisp = screen.getByTestId('ai-impact-wisp-trust-stub');
    expect(measured.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(band.compareDocumentPosition(wisp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('adopts the window from the hash on mount', async () => {
    window.location.hash = '#7';
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => url === '/api/ai/agents/impact?window=7')).toBe(true),
    );
  });

  it('charts DISJOINT series — the non-noise arm is alertsJudged MINUS noiseFlagged', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(chartDataCalls.length).toBeGreaterThan(0));
    const rows = chartDataCalls[chartDataCalls.length - 1];
    expect(rows).toHaveLength(2);
    // Day 1: alertsJudged 10, noiseFlagged 4 -> 6, never 10.
    expect(rows[0]).toMatchObject({
      day: '2026-08-30',
      noiseFlagged: 4,
      alertsJudgedNet: 6,
      ticketsTriaged: 7,
      fixesExecuted: 2,
    });
    // Day 2: noise (30) exceeds judged (21) -> clamped at 0, never negative.
    expect(rows[1]).toMatchObject({
      day: '2026-08-31',
      noiseFlagged: 30,
      alertsJudgedNet: 0,
      ticketsTriaged: 23,
      fixesExecuted: 26,
    });
  });

  it('collapses the tile grid and chart into one EmptyState when the window has no outcomes at all', async () => {
    // A 30-day window returns 30 zero buckets, not an empty series — the
    // all-zero-buckets case, not the (theoretical) empty-array case.
    const zero = dto({
      totals: {
        alertsJudged: 0,
        noiseFlagged: 0,
        suppressionsApplied: 0,
        ticketsTriaged: 0,
        draftsSent: 0,
        fixesProposed: 0,
        fixesExecuted: 0,
        fixWatchesHeld: 0,
        fixWatchesRecurred: 0,
        narrativesDelivered: 0,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 0,
        llmCents: 0,
      },
      series: [
        {
          day: '2026-08-30',
          alertsJudged: 0,
          noiseFlagged: 0,
          suppressionsApplied: 0,
          ticketsTriaged: 0,
          draftsSent: 0,
          fixesProposed: 0,
          fixesExecuted: 0,
          fixWatchesHeld: 0,
          fixWatchesRecurred: 0,
          narrativesDelivered: 0,
          fleetDesignsDelivered: 0,
          estSecondsSaved: 0,
          llmCents: 0,
        },
      ],
      positiveFeedback: { up: 0, down: 0, rate: null },
    });
    mockImpact(zero);
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-tile-alerts-judged')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-impact-chart')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-impact-chart-empty')).not.toBeInTheDocument();
    // The page EmptyState sits under the page h1, so its own heading must be
    // an h2, not the default h3 (which would skip a level).
    expect(screen.getByTestId('ai-impact-empty').querySelector('h2')).toHaveTextContent(
      'No AI outcomes in this window yet',
    );
    // Header controls (window switcher) stay usable so the user can widen the window.
    expect(screen.getByTestId('ai-impact-window-90')).toBeInTheDocument();

    // Nothing to export on a window with zero outcomes, but Edit weights
    // still makes sense — there's a methodology to configure ahead of the
    // first outcome.
    expect(screen.queryByTestId('ai-impact-export-pdf')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-impact-edit-weights')).toBeInTheDocument();
  });

  // #5885 follow-up (sweep paper cut G2-2): at the widest window there is no
  // wider window to advise into — ImpactMeasuredBand already learned this
  // lesson for its own omission copy in #5885. The main EmptyState must stop
  // saying "Widen the reporting window above" once windowDays is already the
  // widest option in AI_AGENT_IMPACT_WINDOWS.
  it('does not advise widening the window when the widest window still has no outcomes', async () => {
    window.location.hash = '#90';
    const zero = dto({
      window: 90,
      totals: {
        alertsJudged: 0,
        noiseFlagged: 0,
        suppressionsApplied: 0,
        ticketsTriaged: 0,
        draftsSent: 0,
        fixesProposed: 0,
        fixesExecuted: 0,
        fixWatchesHeld: 0,
        fixWatchesRecurred: 0,
        narrativesDelivered: 0,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 0,
        llmCents: 0,
      },
      series: [
        {
          day: '2026-08-30',
          alertsJudged: 0,
          noiseFlagged: 0,
          suppressionsApplied: 0,
          ticketsTriaged: 0,
          draftsSent: 0,
          fixesProposed: 0,
          fixesExecuted: 0,
          fixWatchesHeld: 0,
          fixWatchesRecurred: 0,
          narrativesDelivered: 0,
          fleetDesignsDelivered: 0,
          estSecondsSaved: 0,
          llmCents: 0,
        },
      ],
      positiveFeedback: { up: 0, down: 0, rate: null },
    });
    mockImpact(zero);
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-empty')).toBeInTheDocument());
    const empty = screen.getByTestId('ai-impact-empty');
    expect(empty).not.toHaveTextContent('Widen the reporting window above');
    expect(empty).toHaveTextContent('Not enough data');
  });

  it('still advises widening the window when a narrower window has no outcomes', async () => {
    window.location.hash = '#7';
    const zero = dto({
      window: 7,
      totals: {
        alertsJudged: 0,
        noiseFlagged: 0,
        suppressionsApplied: 0,
        ticketsTriaged: 0,
        draftsSent: 0,
        fixesProposed: 0,
        fixesExecuted: 0,
        fixWatchesHeld: 0,
        fixWatchesRecurred: 0,
        narrativesDelivered: 0,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 0,
        llmCents: 0,
      },
      series: [
        {
          day: '2026-08-30',
          alertsJudged: 0,
          noiseFlagged: 0,
          suppressionsApplied: 0,
          ticketsTriaged: 0,
          draftsSent: 0,
          fixesProposed: 0,
          fixesExecuted: 0,
          fixWatchesHeld: 0,
          fixWatchesRecurred: 0,
          narrativesDelivered: 0,
          fleetDesignsDelivered: 0,
          estSecondsSaved: 0,
          llmCents: 0,
        },
      ],
      positiveFeedback: { up: 0, down: 0, rate: null },
    });
    mockImpact(zero);
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-empty')).toBeInTheDocument());
    expect(screen.getByTestId('ai-impact-empty')).toHaveTextContent('Widen the reporting window above');
  });

  it('hides Export PDF (both the toolbar and overflow-menu copies) when the window has no outcomes', async () => {
    const zero = dto({
      totals: {
        alertsJudged: 0,
        noiseFlagged: 0,
        suppressionsApplied: 0,
        ticketsTriaged: 0,
        draftsSent: 0,
        fixesProposed: 0,
        fixesExecuted: 0,
        fixWatchesHeld: 0,
        fixWatchesRecurred: 0,
        narrativesDelivered: 0,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 0,
        llmCents: 0,
      },
      series: [],
      canEditWeights: true,
    });
    mockImpact(zero);
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-export-pdf')).not.toBeInTheDocument();

    // The overflow menu itself still renders (Edit weights lives there too on
    // mobile), but its Export PDF entry is gone.
    fireEvent.click(screen.getByTestId('ai-impact-overflow-menu'));
    expect(screen.queryByTestId('ai-impact-export-pdf-overflow')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-impact-edit-weights-overflow')).toBeInTheDocument();
  });

  it('hides the mobile overflow menu entirely when there is nothing in it (no outcomes, no edit access)', async () => {
    const zero = dto({
      totals: {
        alertsJudged: 0,
        noiseFlagged: 0,
        suppressionsApplied: 0,
        ticketsTriaged: 0,
        draftsSent: 0,
        fixesProposed: 0,
        fixesExecuted: 0,
        fixWatchesHeld: 0,
        fixWatchesRecurred: 0,
        narrativesDelivered: 0,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 0,
        llmCents: 0,
      },
      series: [],
      canEditWeights: false,
    });
    mockImpact(zero);
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-overflow-menu')).not.toBeInTheDocument();
  });

  it('renders the populated tile groups and chart when the window has outcomes', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-empty')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-impact-chart')).toBeInTheDocument();
  });

  it('shows the tile groups (with real, non-zero numbers) even when nothing feeds the chart — a drafts-only agent', async () => {
    // Only draftsSent (and its priced time) is non-zero. None of the four
    // series the bar chart stacks (noiseFlagged/alertsJudgedNet/
    // ticketsTriaged/fixesExecuted) carry anything — a drafts-only or
    // narrative-only agent must still see its own real numbers on the tiles,
    // not the "no impact yet" EmptyState the OLD chart-only gate produced.
    const draftsOnly = dto({
      totals: {
        alertsJudged: 0,
        noiseFlagged: 0,
        suppressionsApplied: 0,
        ticketsTriaged: 0,
        draftsSent: 9,
        fixesProposed: 0,
        fixesExecuted: 0,
        fixWatchesHeld: 0,
        fixWatchesRecurred: 0,
        narrativesDelivered: 0,
        fleetDesignsDelivered: 0,
        estSecondsSaved: 2_700,
        llmCents: 150,
      },
      series: [
        {
          day: '2026-08-30',
          alertsJudged: 0,
          noiseFlagged: 0,
          suppressionsApplied: 0,
          ticketsTriaged: 0,
          draftsSent: 9,
          fixesProposed: 0,
          fixesExecuted: 0,
          fixWatchesHeld: 0,
          fixWatchesRecurred: 0,
          narrativesDelivered: 0,
          fleetDesignsDelivered: 0,
          estSecondsSaved: 2_700,
          llmCents: 150,
        },
      ],
    });
    mockImpact(draftsOnly);
    render(<ImpactPage />);

    // Tiles render with the REAL numbers — not hidden behind an empty state.
    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-drafts-sent')).toBeInTheDocument());
    expect(screen.getByTestId('ai-impact-tile-drafts-sent')).toHaveTextContent('9');
    expect(screen.getByTestId('ai-impact-tile-est-seconds-saved')).toHaveTextContent('0.8');
    expect(screen.getByTestId('ai-impact-tile-llm-cents')).toHaveTextContent('$1.50');
    expect(screen.queryByTestId('ai-impact-empty')).not.toBeInTheDocument();

    // But the chart itself — which draws none of these fields — shows its
    // OWN, narrower empty message instead of the chart.
    expect(screen.queryByTestId('ai-impact-chart')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-impact-chart-empty')).toHaveTextContent(
      'No outcomes were recorded in this window.',
    );
  });

  it('the promotion-eligible tile is a navigable link (link role), not just a styled div', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    const tile = await screen.findByTestId('ai-impact-tile-promote-eligible');
    expect(screen.getByRole('link', { name: /promotion-eligible/i })).toContainElement(tile);
  });

  it('hides the per-org table when byOrg is empty', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-by-org')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-impact-by-org-truncated')).not.toBeInTheDocument();
  });

  it('shows the per-org table, and the truncation line only when byOrgTruncated', async () => {
    mockImpact(
      dto({
        byOrg: [
          {
            orgId: 'org-1',
            orgName: 'Acme Corp',
            alertsJudged: 11,
            noiseFlagged: 12,
            suppressionsApplied: 13,
            ticketsTriaged: 14,
            draftsSent: 15,
            fixesProposed: 16,
            fixesExecuted: 17,
            fixWatchesHeld: 18,
            fixWatchesRecurred: 19,
            narrativesDelivered: 20,
            fleetDesignsDelivered: 0,
            estSecondsSaved: 7_200,
            llmCents: 500,
          },
        ],
        byOrgTruncated: true,
      }),
    );
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-by-org')).toBeInTheDocument());
    expect(within(screen.getByTestId('ai-impact-by-org-row-org-1')).getByRole('link', { name: 'Acme Corp' }))
      .toHaveAttribute('href', '/organizations/org-1');
    // A long name is cut, not the last columns; the whole of it is the title.
    const nameCell = within(screen.getByTestId('ai-impact-by-org-row-org-1')).getByText('Acme Corp').closest('td');
    expect(nameCell).toHaveClass('max-w-64');
    expect(nameCell).toHaveAttribute('title', 'Acme Corp');
    expect(screen.getByTestId('ai-impact-by-org-truncated')).toBeInTheDocument();
  });

  it('renders the freshness line, and the not-built-yet variant when rebuiltAt is null', async () => {
    mockImpact(dto());
    const view = render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-freshness')).toBeInTheDocument());
    expect(screen.getByTestId('ai-impact-freshness')).toHaveTextContent(formatDate('2026-08-31', { timeZone: 'UTC' }));
    expect(screen.getByTestId('ai-impact-freshness')).not.toHaveTextContent('2026-08-31');
    expect(screen.getByTestId('ai-impact-freshness')).toHaveTextContent('UTC');
    expect(screen.getByTestId('ai-impact-freshness')).not.toHaveTextContent('Not built yet');
    view.unmount();

    // "Never rebuilt" read as broken/stuck on a fresh install; the nightly
    // rollup worker (jobs/aiAgentImpactRollup.ts) makes this an honest,
    // reassuring wait rather than a dead end.
    mockImpact(dto({ rebuiltAt: null }));
    render(<ImpactPage />);
    await waitFor(() =>
      expect(screen.getByTestId('ai-impact-freshness')).toHaveTextContent(
        'Not built yet — first rebuild runs nightly',
      ),
    );
  });

  it('shows the newest day that has figures and when that day was rebuilt (#16113)', async () => {
    mockImpact(dto({ dataThrough: '2026-08-30', dataRebuiltAt: '2026-08-31T18:33:00.000Z', rebuiltAt: '2026-06-08T18:33:00.000Z' }));
    render(<ImpactPage />);
    const line = await screen.findByTestId('ai-impact-freshness');
    expect(line).toHaveTextContent(formatDate('2026-08-30', { timeZone: 'UTC' }));
    expect(line).toHaveTextContent(formatDateTime('2026-08-31T18:33:00.000Z'));
    expect(line).not.toHaveTextContent(formatDate('2026-06-08', { timeZone: 'UTC' }));
  });

  it('puts the spend breakdown between the figures and the chart, and reads it for the figures shown (#16113)', async () => {
    mockImpact(dto({ dataThrough: '2026-08-30', dataRebuiltAt: '2026-08-31T18:33:00.000Z' }));
    render(<ImpactPage />);
    const spend = await screen.findByTestId('ai-impact-spend-stub');
    const follows = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(screen.getByTestId('ai-impact-tile-llm-cents').compareDocumentPosition(spend) & follows).toBeTruthy();
    expect(spend.compareDocumentPosition(screen.getByTestId('ai-impact-chart')) & follows).toBeTruthy();
    expect(spendArgs[0]).toEqual([30, 'org-1', null]);
    expect(spendArgs.at(-1)).toEqual([30, 'org-1', expect.stringContaining('2026-08-31T18:33:00.000Z')]);
  });

  it('keeps the spend breakdown when the main report cannot be read (#16113)', async () => {
    fetchMock.mockResolvedValue(json({}, false, 500));
    render(<ImpactPage />);
    await screen.findByTestId('ai-impact-error');
    expect(screen.getByTestId('ai-impact-spend-stub')).toBeInTheDocument();
    expect(spendArgs.at(-1)![2]).not.toBeNull();
  });

  it('exports the spend breakdown with the report (#16113)', async () => {
    mockSpendRows = [{ metric: 'Wisp assessments', value: '$1.00' }];
    mockImpact(dto());
    render(<ImpactPage />);
    fireEvent.click(await screen.findByTestId('ai-impact-export-pdf'));
    await waitFor(() => expect(exportReportCalls.length).toBe(1));
    expect(exportReportCalls[0]!.rows).toContainEqual(mockSpendRows[0]);
  });

  it('renders the page title as an h1 via PageHeader', async () => {
    mockImpact(dto());
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
    expect(screen.getByRole('heading', { level: 1, name: 'AI impact' })).toBeInTheDocument();
  });

  it('labels the freshness line and places it beside the window switcher, not floating unlabelled', async () => {
    mockImpact(dto());
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-freshness')).toBeInTheDocument());
    expect(screen.getByText('Data freshness')).toBeInTheDocument();

    // The freshness label+text and the window-switcher group share the same
    // "view controls" wrapper (~gh #4187 review: the freshness line used to
    // float, disconnected from anything explaining what it describes).
    const viewControls = screen.getByTestId('ai-impact-view-controls');
    expect(viewControls).toContainElement(screen.getByText('Data freshness'));
    expect(viewControls).toContainElement(screen.getByTestId('ai-impact-freshness'));
    expect(viewControls).toContainElement(screen.getByTestId('ai-impact-window-90'));
  });

  it('hides the positive-feedback readout when the rate is null', async () => {
    mockImpact(dto());
    const view = render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-positive-feedback')).toBeInTheDocument());
    // Never "precision" / "accuracy" — a thumbs-up is a supervision signal.
    expect(screen.getByTestId('ai-impact-positive-feedback')).toHaveTextContent('Positive feedback rate');
    view.unmount();

    mockImpact(dto({ positiveFeedback: { up: 0, down: 0, rate: null } }));
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-positive-feedback')).not.toBeInTheDocument();
  });

  it('POSTs the rebuild, then polls until rebuiltAt advances and stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let rebuiltAt = '2026-09-01T02:00:00.000Z';
    mockImpact(() => dto({ rebuiltAt }));
    render(<ImpactPage />);

    await vi.waitFor(() =>
      expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ai-impact-refresh'));

    // The poll is armed only once the enqueue POST has resolved — a disabled
    // Refresh button is that state made visible.
    await vi.waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeDisabled());
    expect(
      fetchMock.mock.calls.some(([url, init]) =>
        url === '/api/ai/agents/impact/rebuild' && (init as RequestInit | undefined)?.method === 'POST',
      ),
    ).toBe(true);

    // First tick: the rollup has not landed yet, so polling continues.
    const beforeFirstTick = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(beforeFirstTick);
    expect(screen.getByTestId('ai-impact-refresh')).toBeDisabled();

    // Second tick: rebuiltAt advances, so the poll stops.
    rebuiltAt = '2026-09-01T03:00:00.000Z';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTestId('ai-impact-refresh')).not.toBeDisabled();
    expect(toasts.some((toast) => toast.type === 'success')).toBe(true);

    const settled = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchMock.mock.calls.length).toBe(settled);
  });

  it('captures the rebuild baseline AFTER the trigger POST resolves, so a concurrent reload cannot make the first poll tick falsely report success', async () => {
    // Reproduces the race the fix closes: dto's rebuiltAt advances (from
    // something entirely unrelated to this click — e.g. an org-scope switch
    // reloading the page) WHILE our own rebuild POST is still in flight. The
    // baseline must reflect that advance, not a snapshot read before it.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let rebuiltAt = '2026-09-01T02:00:00.000Z';
    let resolveRebuildPost!: () => void;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/ai/agents/impact/rebuild')) {
        return new Promise<Response>((resolve) => {
          resolveRebuildPost = () =>
            resolve(json({ queued: 1, from: '2026-06-03', through: '2026-08-31' }, true, 202));
        });
      }
      if (url.startsWith('/api/ai/agents/impact')) {
        return Promise.resolve(json({ data: dto({ rebuiltAt }) }));
      }
      return Promise.resolve(json({ data: null }, false, 404));
    });
    const view = render(<ImpactPage />);

    await vi.waitFor(() =>
      expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument(),
    );
    const callsBeforeRefresh = fetchMock.mock.calls.length;

    fireEvent.click(screen.getByTestId('ai-impact-refresh'));
    // The rebuild POST is deliberately held open — nothing has resolved it yet,
    // so `handleRefresh` is suspended mid-`await`.

    // WHILE that POST is in flight, rebuiltAt advances and something entirely
    // unrelated (an org-scope switch) forces a fresh reload of `dto`. The
    // rerender + fetch + setDto + ref-sync-effect chain must actually settle
    // (not just the fetch mock's call count) before the POST is allowed to
    // resolve below — advancing fake time by 0 drains the intervening
    // microtasks inside `act` so React commits the update and runs effects.
    rebuiltAt = '2026-09-01T05:00:00.000Z';
    mockCurrentOrgId = 'org-2';
    view.rerender(<ImpactPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeRefresh);

    // NOW let the rebuild POST resolve — the baseline must be captured at
    // THIS point (the already-advanced rebuiltAt), not the stale value that
    // was current when the button was first clicked.
    resolveRebuildPost();
    await vi.waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeDisabled());
    // The enqueue itself already toasted its own "rebuild queued" success —
    // snapshot the count so the assertion below is about the FIRST POLL
    // TICK specifically, not this unrelated toast.
    const toastsAfterEnqueue = toasts.length;

    // First poll tick: the server still reports the SAME rebuiltAt the
    // baseline was captured with — nothing has changed since, so this must
    // NOT read as "our rebuild finished". The old, pre-fix baseline (the
    // stale 02:00 snapshot) would have made this tick see 05:00 > 02:00 and
    // falsely toast success for a rebuild that never actually ran.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTestId('ai-impact-refresh')).toBeDisabled();
    expect(toasts.length).toBe(toastsAfterEnqueue);
    expect(
      toasts.some((toast) => toast.message === 'The impact report has been rebuilt.'),
    ).toBe(false);
  });

  it('gives up polling after two minutes with a toast', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockImpact(dto());
    render(<ImpactPage />);

    await vi.waitFor(() =>
      expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ai-impact-refresh'));
    await vi.waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeDisabled());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(125_000);
    });
    expect(screen.getByTestId('ai-impact-refresh')).not.toBeDisabled();
    expect(toasts.some((toast) => toast.type === 'warning')).toBe(true);

    const settled = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchMock.mock.calls.length).toBe(settled);
  });

  it('surfaces a toast when the rebuild fails, and stays silent on a 401', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/ai/agents/impact/rebuild')) {
        return Promise.resolve(json({ error: 'Rebuild refused' }, false, 500));
      }
      return Promise.resolve(json({ data: dto() }));
    });
    const view = render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ai-impact-refresh'));
    await waitFor(() => expect(toasts.some((toast) => toast.type === 'error')).toBe(true));
    // A failed enqueue must NOT start the poll.
    expect(screen.getByTestId('ai-impact-refresh')).not.toBeDisabled();
    view.unmount();

    toasts.length = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/ai/agents/impact/rebuild')) {
        return Promise.resolve(json({ error: 'Unauthorized' }, false, 401));
      }
      return Promise.resolve(json({ data: dto() }));
    });
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ai-impact-refresh'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => url === '/api/ai/agents/impact/rebuild'),
      ).toBe(true),
    );
    expect(toasts).toEqual([]);
  });

  it('translates the rebuild route\u2019s machine tokens instead of toasting them raw', async () => {
    // The route answers 409 `{ error: 'too_many_orgs', limit, count }` above 200
    // accessible orgs and 400 `{ error: 'org_id_required' }` for a system-scoped
    // caller. Neither carries a `code`, so runAction falls back to `body.error`
    // and would toast the bare token at the partner this page is built for.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/ai/agents/impact/rebuild')) {
        return Promise.resolve(json({ error: 'too_many_orgs', limit: 200, count: 412 }, false, 409));
      }
      return Promise.resolve(json({ data: dto() }));
    });
    const view = render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ai-impact-refresh'));
    await waitFor(() => expect(toasts.some((toast) => toast.type === 'error')).toBe(true));

    expect(toasts.some((toast) => toast.message.includes('too_many_orgs'))).toBe(false);
    expect(
      toasts.some((toast) => toast.message.includes('more than 200 organizations')),
    ).toBe(true);
    // A refused enqueue must not arm the poll either.
    expect(screen.getByTestId('ai-impact-refresh')).not.toBeDisabled();
    view.unmount();

    toasts.length = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/api/ai/agents/impact/rebuild')) {
        return Promise.resolve(
          json(
            { error: 'org_id_required', message: 'A system-scoped impact rebuild must name one organization.' },
            false,
            400,
          ),
        );
      }
      return Promise.resolve(json({ data: dto() }));
    });
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-refresh')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ai-impact-refresh'));
    await waitFor(() => expect(toasts.some((toast) => toast.type === 'error')).toBe(true));

    expect(toasts.some((toast) => toast.message.includes('org_id_required'))).toBe(false);
    expect(
      toasts.some((toast) => toast.message.includes('organization switcher')),
    ).toBe(true);
  });

  it('refetches when the org switcher selects a different organization', async () => {
    // `currentOrgId` is not READ inside requestImpact — fetchWithAuth injects
    // `?orgId=` itself — so the only thing keeping it in the dependency list is
    // this behaviour. Without the control re-render below, an autofix that drops
    // the "unused" dep would leave the suite green and the page showing the
    // previous customer’s totals.
    mockImpact(dto());
    const view = render(<ImpactPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const afterFirstLoad = fetchMock.mock.calls.length;

    // Control: a re-render with the SAME org must not refetch, so the assertion
    // below is about the scope change and not about render churn.
    view.rerender(<ImpactPage />);
    expect(fetchMock.mock.calls.length).toBe(afterFirstLoad);

    mockCurrentOrgId = 'org-2';
    view.rerender(<ImpactPage />);

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(afterFirstLoad));
  });

  it('renders an error state with a working retry when the load fails', async () => {
    fetchMock.mockResolvedValue(json({ error: 'boom' }, false, 500));
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-error')).toBeInTheDocument());

    mockImpact(dto());
    fireEvent.click(screen.getByTestId('ai-impact-retry'));
    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
  });

  it('announces the loading/error region to screen readers via aria-live', async () => {
    fetchMock.mockResolvedValue(json({ error: 'boom' }, false, 500));
    render(<ImpactPage />);

    // The loading text and the error card that replaces it must both sit
    // inside the SAME aria-live="polite" container so a screen reader
    // announces the transition, not just whichever one happened to render at
    // mount.
    const loadingRegion = screen.getByTestId('ai-impact-loading').closest('[aria-live="polite"]');
    expect(loadingRegion).not.toBeNull();

    await waitFor(() => expect(screen.getByTestId('ai-impact-error')).toBeInTheDocument());
    expect(screen.getByTestId('ai-impact-error').closest('[aria-live="polite"]')).not.toBeNull();
  });

  it('shows the edit-weights button only when canEditWeights is true', async () => {
    mockImpact(dto({ canEditWeights: false }));
    const view = render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-tile-alerts-judged')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-impact-edit-weights')).not.toBeInTheDocument();
    view.unmount();

    mockImpact(dto({ canEditWeights: true }));
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-edit-weights')).toBeInTheDocument());
  });

  it('opens the weights drawer, and a save refetches the DTO', async () => {
    mockImpact(dto({ canEditWeights: true }));
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-edit-weights')).toBeInTheDocument());

    expect(screen.queryByTestId('ai-impact-weights-drawer-stub')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ai-impact-edit-weights'));
    expect(screen.getByTestId('ai-impact-weights-drawer-stub')).toBeInTheDocument();

    const afterOpen = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('stub-drawer-saved'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(afterOpen));
    // onSaved also closes the drawer.
    await waitFor(() =>
      expect(screen.queryByTestId('ai-impact-weights-drawer-stub')).not.toBeInTheDocument(),
    );
  });

  it('closes the weights drawer on close without refetching', async () => {
    mockImpact(dto({ canEditWeights: true }));
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-edit-weights')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ai-impact-edit-weights'));
    expect(screen.getByTestId('ai-impact-weights-drawer-stub')).toBeInTheDocument();

    const beforeClose = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('stub-drawer-close'));
    expect(screen.queryByTestId('ai-impact-weights-drawer-stub')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.length).toBe(beforeClose);
  });

  it('its menu is the shared one: arrow keys move, Escape closes, and a choice closes it', async () => {
    mockImpact(dto({ canEditWeights: true }));
    render(<ImpactPage />);
    const trigger = await screen.findByRole('button', { name: 'More actions' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    fireEvent.click(trigger);
    const exportItem = screen.getByRole('menuitem', { name: 'Export PDF' });
    const weightsItem = screen.getByRole('menuitem', { name: 'Edit weights' });
    fireEvent.keyDown(exportItem, { key: 'ArrowDown' });
    expect(weightsItem).toHaveFocus();
    fireEvent.keyDown(weightsItem, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('ai-impact-edit-weights-overflow'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-impact-weights-drawer-stub')).toBeInTheDocument();
  });

  it('exports the PDF from the menu too', async () => {
    mockImpact(dto());
    render(<ImpactPage />);
    fireEvent.click(await screen.findByTestId('ai-impact-overflow-menu'));
    fireEvent.click(screen.getByTestId('ai-impact-export-pdf-overflow'));
    await waitFor(() => expect(exportReportCalls.length).toBe(1));
  });

  it('writes the days of the chart as dates of the person, not as codes', async () => {
    mockImpact(dto());
    render(<ImpactPage />);
    expect(await screen.findByTestId('ai-impact-chart-day'))
      .toHaveTextContent(formatDate('2026-08-31', { timeZone: 'UTC', month: 'short', day: 'numeric' }));
  });

  it('exports the PDF with reportType ai_agent_impact, UTC timezone, and uniform metric/value rows', async () => {
    mockImpact(dto());
    render(<ImpactPage />);
    await waitFor(() => expect(screen.getByTestId('ai-impact-export-pdf')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ai-impact-export-pdf'));

    await waitFor(() => expect(exportReportCalls.length).toBe(1));
    const call = exportReportCalls[0]!;
    expect(call.opts).toMatchObject({ format: 'pdf', reportType: 'ai_agent_impact', timezone: 'UTC', orgName: 'Acme Corp' });
    expect(call.rows.length).toBeGreaterThan(0);
    for (const row of call.rows) {
      expect(Object.keys(row as Record<string, unknown>).sort()).toEqual(['metric', 'value']);
    }
  });
});

describe('buildImpactPdfRows', () => {
  it('returns one row per counter, plus estimate/spend/window/through/rebuiltAt, plus the six weights', async () => {
    const { buildImpactPdfRows } = await import('./ImpactPage');
    const t = (key: string) => key;
    const rows = buildImpactPdfRows(dto(), t);
    // 11 counters + estTimeSaved + llmSpend + window + through + rebuiltAt + 6 weights = 22
    expect(rows).toHaveLength(22);
    // W05 (#5655): the Fleet Design counter has its own label, never the raw key.
    const designRow = rows.find((row) => row.metric === 'aiAgentsPage.impact.pdf.metrics.fleetDesignsDelivered');
    expect(designRow).toBeDefined();
    expect(rows.some((row) => row.metric === 'fleetDesignsDelivered')).toBe(false);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['metric', 'value']);
      expect(typeof row.metric).toBe('string');
      expect(typeof row.value).toBe('string');
    }
  });

  it('renders "never rebuilt" copy when rebuiltAt is null, not a blank/NaN value', async () => {
    const { buildImpactPdfRows } = await import('./ImpactPage');
    const t = (key: string) => key;
    const rows = buildImpactPdfRows(dto({ rebuiltAt: null }), t);
    const rebuiltRow = rows.find((row) => row.metric === 'aiAgentsPage.impact.pdf.metrics.rebuiltAt');
    expect(rebuiltRow?.value).toBe('aiAgentsPage.impact.pdf.neverRebuilt');
  });

  it('renders the six weight rows in MINUTES, matching the editor and the on-page disclosure', async () => {
    const { buildImpactPdfRows } = await import('./ImpactPage');
    const t = (key: string) => key;
    // 90s, 240s, 360s, 300s, 900s, 1800s -> 1.5, 4, 6, 5, 15, 30 minutes.
    const rows = buildImpactPdfRows(dto(), t);
    const weightValues = rows
      .filter((row) => row.metric === 'aiAgentsPage.impact.pdf.weightRowLabel')
      .map((row) => row.value);
    expect(weightValues).toEqual(['1.5', '4', '6', '5', '15', '30']);
  });
});

describe('ImpactPage — promotion-eligible tile', () => {
  it('renders the count and links to the graduation panel', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: dto() }));
    render(<ImpactPage />);

    const tile = await screen.findByTestId('ai-impact-tile-promote-eligible');
    expect(tile).toHaveTextContent('5');
    expect(tile.closest('a')).toHaveAttribute('href', '/settings/ai-agents');
  });

  it('renders 0 as a tile, not as a hidden one', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: dto({ promoteEligibleCount: 0 }) }));
    render(<ImpactPage />);

    expect(await screen.findByTestId('ai-impact-tile-promote-eligible')).toHaveTextContent('0');
  });

  it('hides the tile when the API returns null (an older API behind a newer build)', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: dto({ promoteEligibleCount: null }) }));
    render(<ImpactPage />);

    await screen.findByTestId('ai-impact-tile-llm-cents');
    expect(screen.queryByTestId('ai-impact-tile-promote-eligible')).toBeNull();
  });

  it('keeps the parts with a read of their own when the main report fails', async () => {
    fetchMock.mockResolvedValue(json({ error: 'boom' }, false, 500));
    render(<ImpactPage />);

    await waitFor(() => expect(screen.getByTestId('ai-impact-error')).toBeInTheDocument());
    for (const id of ['ai-impact-measured-band-stub', 'ai-impact-helpdesk-stub', 'ai-impact-wisp-trust-stub']) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
  });
});

it('the chart is as wide as the sheet while the browser prints', async () => {
  fetchMock.mockResolvedValueOnce(json({ data: dto() }));
  render(<ImpactPage />);
  expect((await screen.findByTestId('ai-impact-chart-box')).dataset.width).toBe('100%');
  fireEvent(window, new Event('beforeprint'));
  expect(screen.getByTestId('ai-impact-chart-box').dataset.width).toBe('620');
});
