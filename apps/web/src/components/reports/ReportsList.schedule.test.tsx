import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
// ReportsList reads the focused org and the JWT scope for the all-organizations hint.
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: null }) }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

vi.mock('./reportExport', () => ({
  exportReport: vi.fn(),
  downloadBlob: vi.fn(),
  getBrowserTimezone: () => 'UTC',
}));

import ReportsList from './ReportsList';

const monthlyReport = {
  id: 'rep-1',
  scheduleTimezone: 'America/New_York',
  name: 'Monthly Inventory',
  type: 'device_inventory',
  schedule: 'monthly',
  format: 'csv',
  config: { schedule: { time: '09:00', date: '1' }, emailRecipients: ['a@b.co', 'second@example.com'] },
  lastGeneratedAt: null,
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
};

const oneTimeReport = {
  id: 'rep-2',
  name: 'One-off Alert Summary',
  type: 'alert_summary',
  schedule: 'one_time',
  format: 'pdf',
  config: {},
  lastGeneratedAt: null,
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
};

function mountWith(reports: unknown[]) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/reports') return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: reports }) });
    if (url.startsWith('/reports/runs?')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
  });
}

describe('ReportsList schedule cell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows next-run time and recipient count for a recurring report', async () => {
    mountWith([monthlyReport]);
    render(<ReportsList onEdit={() => {}} onGenerate={() => {}} onDelete={() => {}} />);

    await waitFor(() => expect(screen.getByText('Monthly Inventory')).toBeInTheDocument());
    expect(screen.getByText(/^Next: .+/)).toBeInTheDocument();
    expect(screen.getByText(/^Next: .+/)).toHaveTextContent(/9:00 AM \(America\/New_York\)$/);
    expect(within(screen.getByTitle('Email recipients')).getByText('2')).toBeInTheDocument();
  });

  // The reader's zone here is UTC (getBrowserTimezone above).
  it('works the next run out in the zone the report runs in, not in the reader\'s (F3)', async () => {
    vi.useFakeTimers({ now: new Date('2026-06-10T20:00:00Z'), toFake: ['Date'] });
    try {
      const daily = { ...monthlyReport, schedule: 'daily', config: { schedule: { time: '09:00' } } };
      mountWith([
        // 05:00 on June 11 in Tokyo: today's 09:00 is still to come. In UTC it is June 10, 20:00.
        { ...daily, id: 'rep-tokyo', name: 'Tokyo', scheduleTimezone: 'Asia/Tokyo' },
        // 13:00 on June 10 in Los Angeles: the next one is tomorrow.
        { ...daily, id: 'rep-la', name: 'Los Angeles', scheduleTimezone: 'America/Los_Angeles' },
        // 11:00 on June 10 in Honolulu with a run at 15:00: still today there, over for UTC.
        { ...daily, id: 'rep-hnl', name: 'Honolulu', scheduleTimezone: 'Pacific/Honolulu', config: { schedule: { time: '15:00' } } },
      ]);
      render(<ReportsList />);
      expect(await screen.findByTestId('report-row-rep-tokyo')).toHaveTextContent('Next: Jun 11, 9:00 AM (Asia/Tokyo)');
      expect(screen.getByTestId('report-row-rep-la')).toHaveTextContent('Next: Jun 11, 9:00 AM (America/Los_Angeles)');
      expect(screen.getByTestId('report-row-rep-hnl')).toHaveTextContent('Next: Jun 10, 3:00 PM (Pacific/Honolulu)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives no time when the zone of the report is not known to this user', async () => {
    mountWith([{ ...monthlyReport, scheduleTimezone: null }]);
    render(<ReportsList />);
    const row = await screen.findByTestId('report-row-rep-1');
    expect(row).toHaveTextContent('time zone is not available');
    expect(row).not.toHaveTextContent(/9:00/);
  });

  it('renders no next-run line for a one-time report', async () => {
    mountWith([oneTimeReport]);
    render(<ReportsList onEdit={() => {}} onGenerate={() => {}} onDelete={() => {}} />);

    await waitFor(() => expect(screen.getByText('One-off Alert Summary')).toBeInTheDocument());
    expect(screen.queryByText(/^Next: .+/)).not.toBeInTheDocument();
  });

  it('shows the portal badge, offers open-latest, and hides mutation actions', async () => {
    mountWith([{
      ...monthlyReport,
      portalSelfService: true,
      lastGeneratedAt: '2026-09-01T09:00:00Z',
    }]);

    render(<ReportsList />);

    expect(
      await screen.findByTestId(`report-portal-badge-${monthlyReport.id}`),
    ).toHaveTextContent('Visible in customer portal');
    // Read-only, not invisible: the MSP can still open what the customer sees.
    expect(
      screen.getByTestId(`report-open-latest-${monthlyReport.id}`),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(`report-generate-${monthlyReport.id}`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`report-delete-${monthlyReport.id}`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`report-edit-${monthlyReport.id}`),
    ).not.toBeInTheDocument();
  });

  // Pre-release sweep: "Open latest" on a report that never ran answered
  // "No completed narrative to open yet" (narrative copy on a posture /
  // executive-summary row). A never-generated row says so instead.
  it('says "Not generated yet" instead of offering open-latest on a never-generated read-only row', async () => {
    mountWith([{ ...monthlyReport, portalSelfService: true }]);

    render(<ReportsList />);

    expect(
      await screen.findByTestId(`report-open-latest-empty-${monthlyReport.id}`),
    ).toHaveTextContent('Not generated yet');
    expect(screen.queryByTestId(`report-open-latest-${monthlyReport.id}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`report-generate-${monthlyReport.id}`)).not.toBeInTheDocument();
  });
});
