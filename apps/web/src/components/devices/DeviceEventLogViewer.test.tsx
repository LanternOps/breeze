import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceEventLogViewer from './DeviceEventLogViewer';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const activity = (id: string, overrides: Partial<{ result: string }> = {}) => ({
  id,
  timestamp: new Date().toISOString(),
  action: 'device.update',
  message: `Event ${id}`,
  category: 'device',
  result: 'success',
  actor: { type: 'user', name: 'Ada', email: null },
  resource: { type: 'device', id: 'dev-1', name: 'host-1' },
  initiatedBy: 'manual',
  details: null,
  errorMessage: null,
  ipAddress: null,
  ...overrides,
});

function pageFromUrl(url: string): number {
  return Number(new URL(url, 'http://example.test').searchParams.get('page') ?? '1');
}

// #4834: the API caps the withTotal count at FEED_TOTAL_CAP and reports
// pagination.totalIsLowerBound instead of walking a device's whole audit
// history. This viewer is the only caller that renders a total (it always
// sends withTotal=true; DeviceActivityFeed does not and is untouched by this
// change) and must (a) show "10,000+" instead of an exact-looking number past
// the cap, and (b) let the tech keep paging past the cap when the last page
// came back full — the only signal there might be more.
describe('DeviceEventLogViewer — capped total (#4834)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the exact total when totalIsLowerBound is false', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        data: [activity('e1'), activity('e2'), activity('e3')],
        pagination: { page: 1, limit: 50, total: 3, totalIsLowerBound: false },
      }),
    );
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    const total = await screen.findByTestId('event-log-total');
    expect(total).toHaveTextContent('3');
    expect(total).not.toHaveTextContent('+');
  });

  it('renders "10,000+" instead of an exact number when totalIsLowerBound is true', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        data: Array.from({ length: 50 }, (_, i) => activity(`e${i}`)),
        pagination: { page: 1, limit: 50, total: 10000, totalIsLowerBound: true },
      }),
    );
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    const total = await screen.findByTestId('event-log-total');
    expect(total).toHaveTextContent('10,000+');
  });

  it('keeps Next enabled past the reported total when the last page came back full', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      const page = pageFromUrl(url);
      return Promise.resolve(
        jsonResponse({
          // Both pages come back full — the API can't say whether there is a
          // page 3, only that page 2 wasn't the end.
          data: Array.from({ length: 50 }, (_, i) => activity(`p${page}-${i}`)),
          pagination: { page, limit: 50, total: 100, totalIsLowerBound: true },
        }),
      );
    });
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    await screen.findByTestId('event-log-total');
    const next = screen.getByTestId('event-log-next-page');
    expect(next).not.toHaveAttribute('aria-disabled');

    await userEvent.click(next);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    // page is now 2 === totalPages (ceil(100/50)); a plain page<totalPages
    // check would disable Next here. It must stay enabled because the
    // just-fetched page 2 came back full and totalIsLowerBound is true.
    await waitFor(() => expect(screen.getByTestId('event-log-next-page')).not.toHaveAttribute('aria-disabled'));
  });

  it('disables Next once a page comes back partial, even when totalIsLowerBound is true', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      const page = pageFromUrl(url);
      const rows = page === 1 ? 50 : 20; // page 2 is the true end of the feed
      return Promise.resolve(
        jsonResponse({
          data: Array.from({ length: rows }, (_, i) => activity(`p${page}-${i}`)),
          pagination: { page, limit: 50, total: 100, totalIsLowerBound: true },
        }),
      );
    });
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    await screen.findByTestId('event-log-total');
    await userEvent.click(screen.getByTestId('event-log-next-page'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('event-log-next-page')).toHaveAttribute('aria-disabled', 'true'));
  });

  it('handles an empty page past the cap without an inverted range, and disables Next', async () => {
    // The true total lands exactly on a page-size boundary above the cap
    // (e.g. 10,050 with a 50-row page): the last full page (page 1 here)
    // still reports totalIsLowerBound, so Next stays enabled and the tech
    // pages to page 2, which is genuinely past the end and comes back empty.
    fetchWithAuthMock.mockImplementation((url: string) => {
      const page = pageFromUrl(url);
      const rows = page === 1 ? 50 : 0;
      return Promise.resolve(
        jsonResponse({
          data: Array.from({ length: rows }, (_, i) => activity(`p${page}-${i}`)),
          pagination: { page, limit: 50, total: 10000, totalIsLowerBound: true },
        }),
      );
    });
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    await screen.findByTestId('event-log-total');
    await userEvent.click(screen.getByTestId('event-log-next-page'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));

    const status = await screen.findByTestId('event-log-pagination-status');
    // No inverted "10051–10050 of 10,000+" range on the empty page.
    await waitFor(() => expect(status).toHaveTextContent('No more activity'));
    expect(status).not.toHaveTextContent('–');
    await waitFor(() => expect(screen.getByTestId('event-log-next-page')).toHaveAttribute('aria-disabled', 'true'));
  });
});

describe('DeviceEventLogViewer: the focus while the pages are turned', () => {
  // The page is kept in the address.
  beforeEach(() => { vi.clearAllMocks(); window.location.hash = '#activities'; });

  it('Next keeps the focus while the page is read and on the last page, where it does nothing', async () => {
    let answer!: () => void;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const page = pageFromUrl(url);
      const response = jsonResponse({
        data: Array.from({ length: page === 1 ? 50 : 20 }, (_, i) => activity(`p${page}-${i}`)),
        pagination: { page, limit: 50, total: 70, totalIsLowerBound: false },
      });
      return page === 1 ? Promise.resolve(response) : new Promise((resolve) => { answer = () => resolve(response); });
    });
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    const next = await screen.findByTestId('event-log-next-page');
    await userEvent.click(next);
    expect(await screen.findByTestId('device-activities-loading')).toBeInTheDocument();
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    // A second press while the page is read asks for no other one.
    await userEvent.click(next);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);

    await act(async () => answer());
    expect(screen.getByTestId('event-log-pagination-status')).toHaveTextContent(/51–70 of 70/);
    expect(next).toHaveFocus();
    expect(next).toBeEnabled();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(next);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });

  it('a page that cannot be read leaves the rows and the pager of the last one, with Retry above them', async () => {
    let status = 503;
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      const page = pageFromUrl(url);
      if (page === 2 && status !== 200) return { ok: false, status, json: async () => ({}) } as unknown as Response;
      return jsonResponse({
        data: Array.from({ length: page === 1 ? 50 : 20 }, (_, i) => activity(`p${page}-${i}`)),
        pagination: { page, limit: 50, total: 70, totalIsLowerBound: false },
      });
    });
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    const next = await screen.findByTestId('event-log-next-page');
    await userEvent.click(next);
    expect(await screen.findByTestId('device-activities-page-error')).toHaveTextContent('Page 2 could not be loaded. Page 1 is still shown.');
    expect(screen.getAllByTestId('event-log-row')).toHaveLength(50);
    expect(screen.getByTestId('event-log-pagination-status')).toHaveTextContent(/1–50 of 70/);
    expect(screen.getByTestId('event-log-next-page')).toBe(next);
    expect(next).toHaveFocus();
    await userEvent.click(next);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(next).not.toHaveAttribute('aria-disabled'));
    expect(next).toHaveFocus();
    status = 200;
    await userEvent.click(screen.getByTestId('device-activities-page-retry'));
    await waitFor(() => expect(screen.getAllByTestId('event-log-row')).toHaveLength(20));
    expect(screen.queryByTestId('device-activities-page-error')).toBeNull();
    expect(document.body).not.toHaveFocus();
  });

  it('a refusal takes the rows away', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => (pageFromUrl(url) === 2
      ? { ok: false, status: 403, json: async () => ({}) } as unknown as Response
      : jsonResponse({
        data: Array.from({ length: 50 }, (_, i) => activity(`e${i}`)),
        pagination: { page: 1, limit: 50, total: 70, totalIsLowerBound: false },
      })));
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    await userEvent.click(await screen.findByTestId('event-log-next-page'));
    await screen.findByTestId('device-activities-error');
    expect(screen.queryByTestId('event-log-row')).toBeNull();
  });

  it('another filter takes the pages of the one before away while it is read', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => (url.includes('category=')
      ? new Promise(() => {})
      : Promise.resolve(jsonResponse({
        data: Array.from({ length: 50 }, (_, i) => activity(`e${i}`)),
        pagination: { page: 1, limit: 50, total: 70, totalIsLowerBound: false },
      }))));
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    await screen.findByTestId('event-log-next-page');
    await act(async () => { window.location.hash = '#activities&actCategory=device'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByTestId('device-activities-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('event-log-next-page')).toBeNull();
  });
});

// #4405 follow-through: the API writes audit_logs.result = 'dispatched' for a
// just-dispatched patch/command. resultConfig had no 'dispatched' entry, so
// the unrecognized-result fallback (`resultConfig[activity.result] ??
// resultConfig.success`) badged a dispatched command "Success" — the exact
// symptom of #4223. Any other unrecognized result hit the same fallback.
describe('DeviceEventLogViewer — result badge (#4405 follow-through)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('labels a dispatched command "Dispatched", not "Success"', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        data: [activity('e1', { result: 'dispatched' })],
        pagination: { page: 1, limit: 50, total: 1, totalIsLowerBound: false },
      }),
    );
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    const badge = await screen.findByTestId('event-log-result-badge-e1');
    expect(badge).toHaveTextContent('Dispatched');
    expect(badge).not.toHaveTextContent('Success');
  });

  it('renders the raw result text for an unrecognized result instead of defaulting to "Success"', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        data: [activity('e1', { result: 'quarantined' })],
        pagination: { page: 1, limit: 50, total: 1, totalIsLowerBound: false },
      }),
    );
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    const badge = await screen.findByTestId('event-log-result-badge-e1');
    expect(badge).toHaveTextContent('quarantined');
    expect(badge).not.toHaveTextContent('Success');
  });
});

// #5022 W02 — ai.command.executed rows (AI-dispatched device commands) must
// render under the existing AI category/initiated-by badges, proven by
// data-testid rather than assumed from "already wired" server-side mapping.
describe('DeviceEventLogViewer — ai.command. rows (#5022 W02)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders an ai.command.executed row under the AI category with the AI initiator badge', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        data: [
          activity('a1', { result: 'dispatched' }),
        ].map((entry) => ({
          ...entry,
          action: 'ai.command.executed',
          category: 'ai',
          initiatedBy: 'ai',
          actor: { type: 'ai_agent', name: 'AI Agent', email: null },
        })),
        pagination: { page: 1, limit: 50, total: 1, totalIsLowerBound: false },
      }),
    );
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    expect(await screen.findByTestId('event-category-ai')).toBeInTheDocument();
    expect(screen.getByTestId('event-initiated-by-ai')).toBeInTheDocument();
  });
});

describe('DeviceEventLogViewer pagination (#14187)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('gives the previous and next page buttons accessible names', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        data: Array.from({ length: 50 }, (_, i) => activity(`e${i}`)),
        pagination: { page: 1, limit: 50, total: 100, totalIsLowerBound: false },
      }),
    );
    render(<DeviceEventLogViewer deviceId="dev-1" />);
    await screen.findByTestId('event-log-total');
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeInTheDocument();
  });
});
