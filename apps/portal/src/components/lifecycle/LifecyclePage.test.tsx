// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { HardwareLifecycleDeviceRow, HardwareLifecycleSummary } from '@breeze/shared';
import { buildAtAGlanceFacts, buildReplacementSchedule } from '@breeze/shared';
import { LifecyclePage } from './LifecyclePage';
import { portalApi } from '@/lib/api';

vi.mock('@/lib/api', () => ({
  portalApi: {
    generateReport: vi.fn(),
    getHardwareLifecycleLatest: vi.fn(),
  },
}));

function row(
  partial: Partial<HardwareLifecycleDeviceRow> & { name: string },
): HardwareLifecycleDeviceRow {
  return {
    id: partial.name,
    kind: 'device',
    os: 'Windows 11 Pro',
    osSupport: 'supported',
    purchaseDate: null,
    purchaseDateSource: null,
    warrantyEndDate: null,
    ageYears: null,
    replaceBy: null,
    replacement: 'unknown',
    warrantyExtended: false,
    lifeUsed: null,
    ...partial,
  };
}

const SAM4 = row({
  name: 'SAM4', user: 'CORP\\sam.lee', manufacturer: 'Dell Inc.', model: 'OptiPlex 3050',
  serialNumber: '255P3W2', os: 'Windows 10 Pro', osSupport: 'ended', purchaseDate: '2019-04-01',
  purchaseDateSource: 'manual', warrantyEndDate: '2022-04-01', ageYears: 7.1, replaceBy: '2023-04-01',
  replacement: 'replace', lifeUsed: 1,
});
const LAW_SRV = row({
  name: 'LAW-SRV', deviceKind: 'server', manufacturer: 'Dell Inc.', model: 'PowerEdge T340',
  os: 'Windows Server 2019', osSupport: 'ending', purchaseDate: '2021-10-01', purchaseDateSource: 'vendor',
  warrantyEndDate: '2026-11-30', ageYears: 4.7, replaceBy: '2026-11-30', replacement: 'due_soon',
  warrantyExtended: true, lifeUsed: 0.9,
});
const MACBOOK_AIR = row({ name: 'MacBook-Air.local', manufacturer: 'Apple Inc.', os: 'macOS 26.3.1' });

const RUN = { id: 'run-1', generatedAt: 'Jun 10, 2026, 12:00 PM' };

function summaryWith(rows: HardwareLifecycleDeviceRow[]): HardwareLifecycleSummary {
  return {
    rows,
    other: [],
    recommendations: [],
    replaceAgeYears: 4,
    serverReplaceAgeYears: 5,
  };
}

const FAILED = "We couldn't load your hardware lifecycle plan just now. Your IT team can help.";

describe('LifecyclePage', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-06-10T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('renders the partner contact from the initial response', () => {
    render(<LifecyclePage initialRun={RUN} initialSummary={summaryWith([SAM4])}
      initialContact={{ name: 'Sam Lee', email: 'support@example.test' }} />);
    expect(screen.getByTestId('lifecycle-closing')).toHaveTextContent('Sam Lee (support@example.test)');
  });

  it('omits the closing line without a contact', () => {
    render(<LifecyclePage initialRun={RUN} initialSummary={summaryWith([SAM4])} initialContact={null} />);
    expect(screen.queryByTestId('lifecycle-closing')).toBeNull();
  });

  it('updates and clears the contact when refreshing', async () => {
    vi.mocked(portalApi.generateReport).mockResolvedValue({
      data: {
        id: 'run-2', reportId: 'report-1', type: 'hardware_lifecycle',
        name: 'Hardware lifecycle', status: 'completed', startedAt: null,
        completedAt: null, rowCount: 1, csvAvailable: true, createdAt: '2026-06-10T12:00:00.000Z',
      },
      statusCode: 201,
    });
    const payload = { run: RUN, summary: summaryWith([SAM4]), enableSelfService: true };
    vi.mocked(portalApi.getHardwareLifecycleLatest)
      .mockResolvedValueOnce({ data: { ...payload, contact: { name: 'New Contact', email: 'new@example.test' } } })
      .mockResolvedValueOnce({ data: { ...payload, contact: null } });

    render(<LifecyclePage initialRun={RUN} initialSummary={payload.summary} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));
    await waitFor(() => expect(screen.getByTestId('lifecycle-closing')).toHaveTextContent('New Contact (new@example.test)'));
    await waitFor(() => expect(screen.getByTestId('lifecycle-refresh')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));
    await waitFor(() => expect(screen.queryByTestId('lifecycle-closing')).toBeNull());
  });

  it('lays out the sections in PDF order: bar, schedule, workstations, servers, other equipment, recommendations, closing', () => {
    const summary = summaryWith([SAM4, LAW_SRV, MACBOOK_AIR]);
    render(<LifecyclePage initialRun={RUN} initialSummary={summary} />);

    const order = [
      'lifecycle-status-bar',
      'lifecycle-schedule',
      'lifecycle-plan-table-workstations',
      'lifecycle-plan-table-servers',
    ];
    const positions = order.map((id) => {
      const el = screen.getByTestId(id);
      return Array.prototype.indexOf.call(document.querySelectorAll('[data-testid]'), el);
    });
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    // Workstations table gets SAM4 and MacBook-Air, not the server.
    expect(screen.getByTestId('lifecycle-plan-table-workstations')).toHaveTextContent('Sam Lee');
    expect(screen.getByTestId('lifecycle-plan-table-servers')).toHaveTextContent('LAW-SRV');
  });

  it('heads the workstation-only table "Device replacement plan" when there are no servers', () => {
    const summary = summaryWith([SAM4]);
    render(<LifecyclePage initialRun={RUN} initialSummary={summary} />);
    expect(screen.getByTestId('lifecycle-plan-table-workstations')).toHaveTextContent('Device replacement plan');
    expect(screen.queryByTestId('lifecycle-plan-table-servers')).toBeNull();
  });

  it('keeps the Refresh label once a plan exists', () => {
    render(<LifecyclePage initialRun={RUN} initialSummary={summaryWith([SAM4])} />);
    expect(screen.getByTestId('lifecycle-refresh')).toHaveTextContent('Refresh');
  });

  it('renders the empty state with a Generate plan button when no run has ever completed (#9868)', () => {
    render(<LifecyclePage initialRun={null} initialSummary={null} />);
    expect(screen.getByText('We have not generated your hardware lifecycle plan yet.')).toBeInTheDocument();
    // The first click creates the plan, so the empty state must not call it "Refresh".
    expect(screen.getByTestId('lifecycle-refresh')).toHaveTextContent('Generate plan');
    expect(screen.getByTestId('lifecycle-refresh')).not.toHaveTextContent('Refresh');
    expect(screen.queryByTestId('lifecycle-status-bar')).toBeNull();
  });

  it('Refresh generates a new run and re-fetches the latest summary', async () => {
    const newSummary = summaryWith([SAM4]);
    (portalApi.generateReport as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: { id: 'run-2', status: 'completed' },
      statusCode: 200,
    });
    (portalApi.getHardwareLifecycleLatest as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: { run: { id: 'run-2', generatedAt: 'Jun 11, 2026, 9:00 AM' }, summary: newSummary },
      statusCode: 200,
    });

    render(<LifecyclePage initialRun={null} initialSummary={null} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));

    await waitFor(() => {
      expect(screen.getByTestId('lifecycle-status-bar')).toBeInTheDocument();
    });
    expect(portalApi.generateReport).toHaveBeenCalledWith('hardware_lifecycle');
    expect(portalApi.getHardwareLifecycleLatest).toHaveBeenCalled();
  });

  it('shows a retry hint on a 429 from Refresh', async () => {
    (portalApi.generateReport as ReturnType<typeof vi.fn>).mockResolvedValue({
      statusCode: 429,
      error: 'Report generation is temporarily limited',
      headers: new Headers({ 'Retry-After': '120' }),
    });

    render(<LifecyclePage initialRun={null} initialSummary={null} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));

    await waitFor(() => {
      expect(screen.getByText(/Try again in about 2 minutes/)).toBeInTheDocument();
    });
  });

  it('shows a plain error with no retry hint on a non-429 generate failure', async () => {
    (portalApi.generateReport as ReturnType<typeof vi.fn>).mockResolvedValue({
      statusCode: 500,
      error: 'Could not generate the report',
    });

    render(<LifecyclePage initialRun={null} initialSummary={null} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));

    await waitFor(() => {
      expect(screen.getByText(
        "We couldn't update your hardware lifecycle plan just now. Try again in a moment. If it keeps happening, your IT team can help.",
      )).toBeInTheDocument();
    });
    expect(screen.queryByText(/Try again in about/)).toBeNull();
  });

  it('surfaces an error and stops spinning when generate succeeds but the refetch fails', async () => {
    (portalApi.generateReport as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: { id: 'run-2', status: 'completed' },
      statusCode: 200,
    });
    (portalApi.getHardwareLifecycleLatest as ReturnType<typeof vi.fn>).mockResolvedValue({
      statusCode: 500,
      error: 'Could not load your hardware lifecycle plan.',
    });

    render(<LifecyclePage initialRun={null} initialSummary={null} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
    });
    // The plan was just made: "not generated yet" would be untrue, and the
    // reader gets a way on.
    expect(screen.queryByText(/have not generated/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByTestId('lifecycle-status-bar')).toBeNull();
  });

  it('keeps the old plan on screen when the new one cannot be read', async () => {
    vi.mocked(portalApi.generateReport).mockResolvedValue({ data: { id: 'run-2', status: 'completed' } as never });
    vi.mocked(portalApi.getHardwareLifecycleLatest).mockResolvedValue({ statusCode: 500, error: 'Internal Server Error' });
    render(<LifecyclePage initialRun={RUN} initialSummary={summaryWith([SAM4])} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(FAILED));
    expect(screen.getByTestId('lifecycle-status-bar')).toBeInTheDocument();
  });

  // The API answers 201 with status 'failed' when making the report went wrong.
  it.each([
    ['no plan yet', null, null],
    ['an older plan', RUN, summaryWith([SAM4])],
  ])('says so when the plan could not be made (%s)', async (_name, run, summary) => {
    vi.mocked(portalApi.generateReport).mockResolvedValue({ data: { id: 'run-2', status: 'failed' } as never });
    vi.mocked(portalApi.getHardwareLifecycleLatest).mockResolvedValue(
      run && summary
        ? { data: { run, summary, contact: null, enableSelfService: true } }
        : { statusCode: 404, code: 'PORTAL_REPORT_NOT_GENERATED', error: 'x' },
    );
    render(<LifecyclePage initialRun={run} initialSummary={summary} />);
    fireEvent.click(screen.getByTestId('lifecycle-refresh'));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent("We couldn't update your hardware lifecycle plan just now."));
    expect(screen.getByTestId('lifecycle-refresh')).not.toBeDisabled();
  });

  describe('a plan that could not load', () => {
    it('Try again after the session ended shows no failure of its own', async () => {
      vi.mocked(portalApi.getHardwareLifecycleLatest).mockResolvedValue({ statusCode: 401, error: 'Session expired' });
      render(<LifecyclePage initialRun={null} initialSummary={null} initialFailed />);
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByRole('button', { name: 'Trying again…' })).toBeInTheDocument();
    });

    it.each([false, true])('is not shown as never made (embedded: %s)', (embedded) => {
      render(<LifecyclePage initialRun={null} initialSummary={null} initialFailed embedded={embedded} />);
      expect(screen.getByRole('heading', { name: 'Hardware lifecycle' })).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
      expect(screen.queryByText(/have not generated/)).toBeNull();
      expect(screen.queryByTestId('lifecycle-refresh')).toBeNull();
    });

    it('Try again shows the plan, its contact and the links the server allows, asking once', async () => {
      vi.mocked(portalApi.getHardwareLifecycleLatest).mockResolvedValue({
        data: {
          run: RUN, summary: summaryWith([SAM4]), enableSelfService: true,
          contact: { name: null, email: 'support@example.com' },
        },
      });
      render(<LifecyclePage initialRun={null} initialSummary={null} initialFailed enableSelfService={false} />);
      const retry = screen.getByRole('button', { name: 'Try again' });
      fireEvent.click(retry);
      fireEvent.click(retry);
      await screen.findByTestId('lifecycle-status-bar');
      expect(portalApi.getHardwareLifecycleLatest).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('lifecycle-closing')).toHaveTextContent('support@example.com');
      expect(screen.getByTestId('lifecycle-plan-row-link-SAM4')).toBeInTheDocument();
    });

    it('Try again that learns there is no plan offers to make one', async () => {
      vi.mocked(portalApi.getHardwareLifecycleLatest).mockResolvedValue({
        statusCode: 404, code: 'PORTAL_REPORT_NOT_GENERATED', error: 'x',
      });
      render(<LifecyclePage initialRun={null} initialSummary={null} initialFailed />);
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await screen.findByText('We have not generated your hardware lifecycle plan yet.');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('Try again that fails stays a failure', async () => {
      vi.mocked(portalApi.getHardwareLifecycleLatest).mockResolvedValue({ error: 'Network error' });
      render(<LifecyclePage initialRun={null} initialSummary={null} initialFailed />);
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toHaveAttribute('aria-disabled', 'false'));
      expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
      expect(document.body).not.toHaveTextContent('Network error');
    });
  });

  it('renders only the "Purchase date unknown" schedule group and the confirming-dates sentence for an all-undated fleet', () => {
    const undated = [
      row({ name: 'A', replacement: 'unknown', osSupport: 'unclassified' }),
      row({ name: 'B', replacement: 'unknown', osSupport: 'unclassified' }),
    ];
    expect(buildReplacementSchedule(undated).every((g) => g.label === 'Purchase date unknown')).toBe(true);
    expect(buildAtAGlanceFacts(undated)).toContain('confirming purchase dates');

    render(<LifecyclePage initialRun={RUN} initialSummary={summaryWith(undated)} />);

    const schedule = screen.getByTestId('lifecycle-schedule');
    expect(schedule).toHaveTextContent('Purchase date unknown');
    expect(schedule).not.toHaveTextContent('Now');
    expect(screen.getByTestId('lifecycle-status-fact')).toHaveTextContent('confirming purchase dates');
    expect(screen.queryByTestId('lifecycle-timeline-grid')).toBeNull();
  });

  it('renders every row of a large, dated fleet inside a horizontally-scrolling wrapper with no pagination', () => {
    // Dated (not the row() helper's default null/null), so every row's
    // TimelineCell actually draws its 20-cell grid — the DOM-heavy case this
    // test exists to catch, not just an empty timeline column repeated.
    const many = Array.from({ length: 120 }, (_, i) =>
      row({
        name: `WS-${i}`,
        replacement: 'supported',
        osSupport: 'supported',
        purchaseDate: '2024-01-01',
        purchaseDateSource: 'manual',
        replaceBy: '2029-01-01',
      }),
    );
    render(<LifecyclePage initialRun={RUN} initialSummary={summaryWith(many)} />);
    const table = screen.getByTestId('lifecycle-plan-table-workstations');
    expect(table.querySelector('.overflow-x-auto')).not.toBeNull();
    expect(screen.queryByText(/page 1 of/i)).toBeNull();
    expect(screen.queryByRole('navigation', { name: /pagination/i })).toBeNull();

    // All 120 rows present, none silently truncated, and each one's timeline
    // grid actually rendered.
    expect(screen.getAllByTestId('lifecycle-timeline-grid')).toHaveLength(120);
    expect(screen.getByTestId('lifecycle-plan-row-WS-0')).toBeInTheDocument();
    expect(screen.getByTestId('lifecycle-plan-row-WS-119')).toBeInTheDocument();
  });

  // #5880: the enableSelfService flag has to reach both LifecyclePlanTable
  // instantiations (workstations and servers), not just one.
  it('threads enableSelfService=false through to both the workstations and servers tables', () => {
    const summary = summaryWith([SAM4, LAW_SRV]);
    render(
      <LifecyclePage initialRun={RUN} initialSummary={summary} enableSelfService={false} />,
    );
    expect(screen.queryByTestId('lifecycle-plan-row-link-SAM4')).toBeNull();
    expect(screen.queryByTestId('lifecycle-plan-row-link-LAW-SRV')).toBeNull();
    expect(screen.getByTestId('lifecycle-plan-row-SAM4')).toHaveTextContent('Sam Lee');
  });

  it('still links device rows when enableSelfService is true (or omitted)', () => {
    const summary = summaryWith([SAM4]);
    render(<LifecyclePage initialRun={RUN} initialSummary={summary} />);
    expect(screen.getByTestId('lifecycle-plan-row-link-SAM4')).toBeInTheDocument();
  });
});
