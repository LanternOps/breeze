import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock }));

import { ToolDiscoveryPanel } from './ToolDiscoveryPanel';

const res = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

const SINCE = '2026-11-24T00:00:00.000Z';

function report(overrides: Record<string, unknown> = {}) {
  return {
    searchesPerTurn: { p50: 1, p90: 3, max: 6 },
    emptySearchRate: 0.25,
    turns: 12,
    searches: 20,
    topEmptyQueries: [{ query: 'restart the print spooler', count: 2 }],
    neverDiscovered: ['get_sla_breaches'],
    discoveredNotCalled: [{ tool: 'manage_processes', discovered: 4, called: 0 }],
    perTool: [{
      tool: 'manage_services', calls: 5, byStatus: { completed: 3, refused: 2 },
      byDiscovery: { always_loaded: 0, searched_this_turn: 4, loaded_earlier: 1, unknown: 0 },
      schemaInvalid: 2, schemaInvalidRate: 0.4, byFingerprint: {},
    }],
    searchHintCandidates: [{ word: 'spooler', count: 2 }],
    e1: {}, e2: {},
    ...overrides,
  };
}

describe('ToolDiscoveryPanel', () => {
  beforeEach(() => {
    // mockReset, not clearAllMocks: a failed case must not leave queued Once values for the next one.
    fetchWithAuthMock.mockReset();
  });

  it('fetches the report for the window with a plain GET and renders the summary tiles and per-tool table', async () => {
    fetchWithAuthMock.mockResolvedValue(res(200, report()));
    render(<ToolDiscoveryPanel since={SINCE} />);

    const summary = await screen.findByTestId('ai-risk-discovery-summary');
    expect(within(summary).getByText('12')).toBeInTheDocument();
    expect(within(summary).getByText('20')).toBeInTheDocument();
    expect(within(summary).getByText('25%')).toBeInTheDocument();
    expect(within(summary).getByText(/p50 1/)).toBeInTheDocument();

    const table = screen.getByTestId('ai-risk-discovery-per-tool');
    const row = within(table).getByText('manage_services').closest('tr')!;
    expect(within(row).getByText('5')).toBeInTheDocument();
    expect(within(row).getByText('2 (40%)')).toBeInTheDocument();
    expect(within(row).getByText('4')).toBeInTheDocument();

    expect(screen.getByTestId('ai-risk-discovery-not-called')).toHaveTextContent('manage_processes');
    expect(screen.getByTestId('ai-risk-discovery-hint-candidates')).toHaveTextContent('spooler');
    expect(screen.getByTestId('ai-risk-discovery-never')).toHaveTextContent('get_sla_breaches');

    // Read-only: one GET with no request options (no method, no body).
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(fetchWithAuthMock.mock.calls[0]).toEqual([`/ai/admin/tool-discovery?since=${encodeURIComponent(SINCE)}`]);
  });

  it('lists the top searches with no match when there are any', async () => {
    fetchWithAuthMock.mockResolvedValue(res(200, report()));
    render(<ToolDiscoveryPanel since={SINCE} />);

    const list = await screen.findByTestId('ai-risk-discovery-empty-queries');
    expect(list).toHaveTextContent('restart the print spooler');
  });

  it('omits the top-searches list when there are none (control)', async () => {
    fetchWithAuthMock.mockResolvedValue(res(200, report({ topEmptyQueries: [] })));
    render(<ToolDiscoveryPanel since={SINCE} />);

    await screen.findByTestId('ai-risk-discovery-summary');
    expect(screen.queryByTestId('ai-risk-discovery-empty-queries')).not.toBeInTheDocument();
  });

  it('shows the empty state, not zero tiles, when the window has no telemetry', async () => {
    fetchWithAuthMock.mockResolvedValue(res(200, report({
      turns: 0, searches: 0, perTool: [], topEmptyQueries: [], discoveredNotCalled: [], searchHintCandidates: [],
    })));
    render(<ToolDiscoveryPanel since={SINCE} />);

    expect(await screen.findByTestId('ai-risk-discovery-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-discovery-summary')).not.toBeInTheDocument();
  });

  it.each([
    ['a server error', () => fetchWithAuthMock.mockResolvedValueOnce(res(500, { error: 'boom' }))],
    ['a 404 from an API that predates the endpoint', () => fetchWithAuthMock.mockResolvedValueOnce(res(404, { error: 'Not Found' }))],
    ['a body that is not the report', () => fetchWithAuthMock.mockResolvedValueOnce(res(200, { data: [] }))],
    ['a rejected fetch', () => fetchWithAuthMock.mockRejectedValueOnce(new Error('network down'))],
  ])('shows the error state with a retry on %s, and the retry reloads', async (_label, arrange) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    arrange();
    fetchWithAuthMock.mockResolvedValueOnce(res(200, report()));
    render(<ToolDiscoveryPanel since={SINCE} />);

    expect(await screen.findByTestId('ai-risk-discovery-error')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-discovery-per-tool')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-risk-discovery-retry'));
    expect(await screen.findByTestId('ai-risk-discovery-per-tool')).toBeInTheDocument();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });

  it('shows the access-denied state on a 403, with no retry', async () => {
    fetchWithAuthMock.mockResolvedValue(res(403, { error: 'Forbidden' }));
    render(<ToolDiscoveryPanel since={SINCE} />);

    expect(await screen.findByTestId('ai-risk-discovery-access-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-discovery-retry')).not.toBeInTheDocument();
  });

  it('asks for an organization, not an empty report, when the API has no org to report on', async () => {
    fetchWithAuthMock.mockResolvedValue(res(400, { error: 'Choose an organization', code: 'org_required' }));
    render(<ToolDiscoveryPanel since={SINCE} />);

    expect(await screen.findByTestId('ai-risk-discovery-no-org')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-discovery-empty')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-discovery-error')).not.toBeInTheDocument();
  });

  it('says the report took too long on a 503 report_timeout, in the error state with a retry', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuthMock
      .mockResolvedValueOnce(res(503, { error: 'The tool-discovery report took too long to build', code: 'report_timeout' }))
      .mockResolvedValueOnce(res(200, report()));
    render(<ToolDiscoveryPanel since={SINCE} />);

    const box = await screen.findByTestId('ai-risk-discovery-error');
    expect(box).toHaveTextContent(/took too long/i);
    fireEvent.click(screen.getByTestId('ai-risk-discovery-retry'));
    expect(await screen.findByTestId('ai-risk-discovery-per-tool')).toBeInTheDocument();
    err.mockRestore();
  });

  it('keeps the generic load error for a 503 without that code (control)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuthMock.mockResolvedValue(res(503, { error: 'Service Unavailable' }));
    render(<ToolDiscoveryPanel since={SINCE} />);

    const box = await screen.findByTestId('ai-risk-discovery-error');
    expect(box).not.toHaveTextContent(/took too long/i);
    err.mockRestore();
  });

  it('treats any other 400 as a load error (control)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuthMock.mockResolvedValue(res(400, { error: 'The window may span at most 31 days' }));
    render(<ToolDiscoveryPanel since={SINCE} />);

    expect(await screen.findByTestId('ai-risk-discovery-error')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-risk-discovery-no-org')).not.toBeInTheDocument();
    err.mockRestore();
  });

  it('refetches when the window changes', async () => {
    fetchWithAuthMock.mockResolvedValue(res(200, report()));
    const { rerender } = render(<ToolDiscoveryPanel since={SINCE} />);
    await screen.findByTestId('ai-risk-discovery-summary');

    const later = '2026-11-30T00:00:00.000Z';
    rerender(<ToolDiscoveryPanel since={later} />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    expect(fetchWithAuthMock.mock.calls[1]).toEqual([`/ai/admin/tool-discovery?since=${encodeURIComponent(later)}`]);
  });
});
