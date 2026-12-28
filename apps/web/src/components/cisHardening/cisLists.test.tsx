import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import CisBaselinesTab from './CisBaselinesTab';
import CisComplianceTab from './CisComplianceTab';
import CisRemediationsTab from './CisRemediationsTab';

const baseline = (i: number) => ({
  id: `b${i}`, name: `Baseline ${i}`, orgId: 'o', partnerId: null, osType: 'windows', level: 'l1',
  benchmarkVersion: '1', isActive: true, scanSchedule: null,
});
const remediation = (i: number) => ({
  id: `r${i}`, deviceId: `d${i}`, deviceHostname: `Host ${i}`, checkId: '1.1.1', status: 'completed',
  approvalStatus: 'approved', createdAt: '2026-10-01T00:00:00.000Z', action: 'apply', baselineName: null,
});
const compliance = (i: number) => ({
  result: { id: `c${i}`, score: 50, failedChecks: 1, totalChecks: 2, passedChecks: 1, checkedAt: '2026-10-01T00:00:00.000Z', findings: [] },
  baseline: { id: 'b1', name: 'L1', osType: 'windows', level: 'l1' },
  device: { id: `d${i}`, hostname: `Host ${i}`, displayName: null, osType: 'windows' },
});

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const lastUrl = () => new URL(String(fetchMock.mock.calls.at(-1)![0]), 'http://x').searchParams;

const LISTS = [
  { name: 'baselines', testId: 'cis-baselines', draw: (refresh = 0) => <CisBaselinesTab refreshKey={refresh} onMutate={vi.fn()} />, row: baseline, text: (i: number) => `Baseline ${i}`, empty: 'No baselines configured.' },
  { name: 'compliance', testId: 'cis-compliance', draw: (refresh = 0) => <CisComplianceTab refreshKey={refresh} />, row: compliance, text: (i: number) => `Host ${i}`, empty: 'No compliance results found.' },
  { name: 'remediations', testId: 'cis-remediations', draw: (refresh = 0) => <CisRemediationsTab refreshKey={refresh} />, row: remediation, text: (i: number) => `Host ${i}`, empty: 'No remediations found.' },
];

beforeEach(() => {
  fetchMock.mockReset();
  useOrgStore.setState({ currentOrgId: null, allOrgs: false });
  window.history.replaceState(null, '', '/cis-hardening');
});

describe.each(LISTS)('the CIS $name list', ({ name, testId, draw, row, text, empty }) => {
  const serve = (total: number) =>
    fetchMock.mockImplementation(async (url) => {
      const params = new URL(String(url), 'http://x').searchParams;
      const offset = Number(params.get('offset'));
      const count = Math.max(0, Math.min(Number(params.get('limit')), total - offset));
      return answer({
        data: Array.from({ length: count }, (_, i) => row(offset + i + 1)),
        pagination: { limit: Number(params.get('limit')), offset, total },
      });
    });

  it('shows the total and reads each page from the server', async () => {
    serve(540);
    render(draw());
    expect(await screen.findByTestId(`${testId}-pager-range`)).toHaveTextContent('1–50 of 540');
    expect(lastUrl().get('limit')).toBe('50');
    fireEvent.click(screen.getByTestId(`${testId}-pager-page-11`));
    expect(await screen.findByText(text(540))).toBeInTheDocument();
    expect(lastUrl().get('offset')).toBe('500');
    expect(screen.queryByText(text(1))).toBeNull();
    expect(window.location.hash).toBe('#page=11');
  });

  it('searches on the server, from the first page', async () => {
    serve(540);
    window.history.replaceState(null, '', `#${name}&page=3`);
    render(draw());
    await screen.findByText(text(101));
    const box = screen.getByTestId(`${testId}-search`);
    fireEvent.change(box, { target: { value: 'b_1 ' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(lastUrl().get('search')).toBe('b_1'));
    expect(lastUrl().get('offset')).toBe('0');
    expect(window.location.hash).toBe(`#${name}&q=b_1%20`);
  });

  it('tells a search without a match from an empty list', async () => {
    serve(0);
    window.history.replaceState(null, '', '#q=nothing');
    render(draw());
    const none = await screen.findByTestId(`${testId}-no-match`);
    expect(screen.queryByText(empty)).toBeNull();
    fireEvent.click(within(none).getByRole('button'));
    expect(await screen.findByText(empty)).toBeInTheDocument();
    expect(lastUrl().has('search')).toBe(false);
  });

  it('keeps the rows until the next page is there, and drops an answer that comes too late', async () => {
    const waiting: Record<string, () => void> = {};
    fetchMock.mockImplementation((url) => new Promise((resolve) => {
      const offset = Number(new URL(String(url), 'http://x').searchParams.get('offset'));
      waiting[offset] = () => resolve(answer({ data: [row(offset + 1)], pagination: { total: 540 } }));
    }));
    render(draw());
    await act(async () => waiting[0]!());
    fireEvent.click(screen.getByTestId(`${testId}-pager-next`));
    expect(screen.getByText(text(1))).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${testId}-pager-next`));
    await act(async () => waiting[100]!());
    await act(async () => waiting[50]!());
    expect(screen.getByText(text(101))).toBeInTheDocument();
    expect(screen.queryByText(text(51))).toBeNull();
  });

  it('goes to the page of a link that is followed inside the open list, and to the last page past the end', async () => {
    const answerFor = (total: (search: string | null) => number) => fetchMock.mockImplementation(async (url) => {
      const params = new URL(String(url), 'http://x').searchParams;
      const offset = Number(params.get('offset'));
      const all = total(params.get('search'));
      return answer({ data: offset < all ? [row(offset + 1)] : [], pagination: { total: all } });
    });
    answerFor((search) => (search ? 1 : 540));
    window.history.replaceState(null, '', '#q=x');
    render(draw());
    await screen.findByText(text(1));
    window.location.hash = '#page=3';
    expect(await screen.findByText(text(101))).toBeInTheDocument();
    expect(window.location.hash).toBe('#page=3');
    window.location.hash = '#page=99';
    expect(await screen.findByText(text(501))).toBeInTheDocument();
    expect(window.location.hash).toBe('#page=11');
  });

  it('shows a failed read with Retry in place of the rows', async () => {
    fetchMock.mockResolvedValue(answer({}, 500));
    render(draw());
    expect(await screen.findByTestId(`${testId}-error`)).toHaveTextContent('Failed to load CIS data');
    expect(screen.queryByText(empty)).toBeNull();
    serve(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(text(1))).toBeInTheDocument();
  });

  it.each([['an empty object', {}], ['data that is no list', { data: 'x', pagination: { total: 3 } }], ['no total', { data: [] }], ['null', null]])(
    'takes an answer in a wrong shape for a failed read: %s',
    async (_name, body) => {
      fetchMock.mockResolvedValue(answer(body));
      render(draw());
      expect(await screen.findByTestId(`${testId}-error`)).toBeInTheDocument();
      serve(1);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText(text(1))).toBeInTheDocument();
    },
  );

  it('shows that it loads, not an empty text, after a search without a match', async () => {
    serve(0);
    window.history.replaceState(null, '', '#q=nothing');
    render(draw());
    const none = await screen.findByTestId(`${testId}-no-match`);
    fetchMock.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(within(none).getByRole('button'));
    expect(screen.queryByTestId(`${testId}-empty`)).toBeNull();
    expect(screen.queryByTestId(`${testId}-no-match`)).toBeNull();
    expect(await screen.findByTestId(`${testId}-loading`)).toBeInTheDocument();
  });

  it('reads again when the page is refreshed', async () => {
    serve(1);
    const { rerender } = render(draw());
    await screen.findByText(text(1));
    fetchMock.mockResolvedValue(answer({ data: [row(7)], pagination: { total: 1 } }));
    rerender(draw(1));
    expect(await screen.findByText(text(7))).toBeInTheDocument();
  });

  it('shows no row of the organization before after a switch', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    serve(1);
    render(draw());
    await screen.findByText(text(1));
    fetchMock.mockImplementation(() => new Promise(() => {}));
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    expect(screen.queryByText(text(1))).toBeNull();
    expect(lastUrl().get('orgId')).toBe('org-2');
  });

  it('makes no history entry for a search or a page', async () => {
    serve(540);
    render(draw());
    const next = await screen.findByTestId(`${testId}-pager-next`);
    const entries = window.history.length;
    fireEvent.click(next);
    const box = screen.getByTestId(`${testId}-search`);
    fireEvent.change(box, { target: { value: 'b' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(window.location.hash).toBe('#q=b'));
    expect(window.history.length).toBe(entries);
  });

  it('shows that it loads', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(draw());
    expect(await screen.findByTestId(`${testId}-loading`)).toBeInTheDocument();
  });
});

describe('what the CIS lists ask for', () => {
  beforeEach(() => fetchMock.mockResolvedValue(answer({ data: [], pagination: { total: 0 } })));

  it('compliance: the lowest score first, and the operating system', async () => {
    render(<CisComplianceTab refreshKey={0} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Operating system' }), { target: { value: 'linux' } });
    await waitFor(() => expect(lastUrl().get('osType')).toBe('linux'));
    expect(lastUrl().get('sort')).toBe('score');
    expect(await screen.findByTestId('cis-compliance-no-match')).toBeInTheDocument();
    // Clear takes the filter and the search away, not only one of them.
    const box = screen.getByTestId('cis-compliance-search');
    fireEvent.change(box, { target: { value: 'x' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(lastUrl().get('search')).toBe('x'));
    fireEvent.click(await screen.findByTestId('cis-compliance-no-match-clear-filters'));
    expect(await screen.findByTestId('cis-compliance-empty')).toBeInTheDocument();
    expect([lastUrl().has('search'), lastUrl().has('osType')]).toEqual([false, false]);
    expect(screen.getByRole('combobox', { name: 'Operating system' })).toHaveValue('all');
  });

  it('remediations: the status, kept in the link', async () => {
    window.history.replaceState(null, '', '#remediations&status=failed');
    render(<CisRemediationsTab refreshKey={0} />);
    await waitFor(() => expect(lastUrl().get('status')).toBe('failed'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('failed');
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'queued' } });
    await waitFor(() => expect(lastUrl().get('status')).toBe('queued'));
    expect(window.location.hash).toBe('#remediations&status=queued');
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'all' } });
    await waitFor(() => expect(lastUrl().has('status')).toBe(false));
  });
});
