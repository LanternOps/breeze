import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: unknown }) => unknown) => selector({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } }),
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
/** The remediations stand in the page twice: in the table, and as cards for a phone. */
const IN_TABLE = { selector: 'table *' };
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
/** The baselines of the compliance tab's filter, read in pages of 200. */
const forPicker = (url: unknown) => String(url).startsWith('/cis/baselines?limit=200');
const NO_BASELINES = { data: [], pagination: { total: 0 } };
const listCalls = () => fetchMock.mock.calls.filter(([url]) => !forPicker(url));
const lastUrl = () => new URL(String(listCalls().at(-1)![0]), 'http://x').searchParams;
/** Answers the list itself; the picker of baselines stays empty. */
const listAnswers = (reply: (url: string) => Promise<Response>) =>
  fetchMock.mockImplementation((url) => (forPicker(url) ? Promise.resolve(answer(NO_BASELINES)) : reply(String(url))));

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
    listAnswers(async (url) => {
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
    expect(await screen.findByText(text(540), IN_TABLE)).toBeInTheDocument();
    expect(lastUrl().get('offset')).toBe('500');
    expect(screen.queryByText(text(1))).toBeNull();
    expect(window.location.hash).toBe('#page=11');
  });

  it('searches on the server, from the first page', async () => {
    serve(540);
    window.history.replaceState(null, '', `#${name}&page=3`);
    render(draw());
    await screen.findByText(text(101), IN_TABLE);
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
    listAnswers((url) => new Promise((resolve) => {
      const offset = Number(new URL(String(url), 'http://x').searchParams.get('offset'));
      waiting[offset] = () => resolve(answer({ data: [row(offset + 1)], pagination: { total: 540 } }));
    }));
    render(draw());
    await act(async () => waiting[0]!());
    fireEvent.click(screen.getByTestId(`${testId}-pager-next`));
    expect(screen.getByText(text(1), IN_TABLE)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${testId}-pager-next`));
    await act(async () => waiting[100]!());
    await act(async () => waiting[50]!());
    expect(screen.getByText(text(101), IN_TABLE)).toBeInTheDocument();
    expect(screen.queryByText(text(51))).toBeNull();
  });

  it('goes to the page of a link that is followed inside the open list, and to the last page past the end', async () => {
    const answerFor = (total: (search: string | null) => number) => listAnswers(async (url) => {
      const params = new URL(String(url), 'http://x').searchParams;
      const offset = Number(params.get('offset'));
      const all = total(params.get('search'));
      return answer({ data: offset < all ? [row(offset + 1)] : [], pagination: { total: all } });
    });
    answerFor((search) => (search ? 1 : 540));
    window.history.replaceState(null, '', '#q=x');
    render(draw());
    await screen.findByText(text(1), IN_TABLE);
    window.location.hash = '#page=3';
    expect(await screen.findByText(text(101), IN_TABLE)).toBeInTheDocument();
    expect(window.location.hash).toBe('#page=3');
    window.location.hash = '#page=99';
    expect(await screen.findByText(text(501), IN_TABLE)).toBeInTheDocument();
    expect(window.location.hash).toBe('#page=11');
  });

  it('shows a failed read with Retry in place of the rows', async () => {
    listAnswers(async () => answer({}, 500));
    render(draw());
    expect(await screen.findByTestId(`${testId}-error`)).toHaveTextContent('Failed to load CIS data');
    expect(screen.queryByText(empty)).toBeNull();
    serve(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(text(1), IN_TABLE)).toBeInTheDocument();
  });

  it.each([['an empty object', {}], ['data that is no list', { data: 'x', pagination: { total: 3 } }], ['no total', { data: [] }], ['null', null]])(
    'takes an answer in a wrong shape for a failed read: %s',
    async (_name, body) => {
      listAnswers(async () => answer(body));
      render(draw());
      expect(await screen.findByTestId(`${testId}-error`)).toBeInTheDocument();
      serve(1);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText(text(1), IN_TABLE)).toBeInTheDocument();
    },
  );

  it('shows that it loads, not an empty text, after a search without a match', async () => {
    serve(0);
    window.history.replaceState(null, '', '#q=nothing');
    render(draw());
    const none = await screen.findByTestId(`${testId}-no-match`);
    listAnswers(() => new Promise(() => {}));
    fireEvent.click(within(none).getByRole('button'));
    expect(screen.queryByTestId(`${testId}-empty`)).toBeNull();
    expect(screen.queryByTestId(`${testId}-no-match`)).toBeNull();
    expect(await screen.findByTestId(`${testId}-loading`)).toBeInTheDocument();
  });

  it('reads again when the page is refreshed', async () => {
    serve(1);
    const { rerender } = render(draw());
    await screen.findByText(text(1), IN_TABLE);
    listAnswers(async () => answer({ data: [row(7)], pagination: { total: 1 } }));
    rerender(draw(1));
    expect(await screen.findByText(text(7), IN_TABLE)).toBeInTheDocument();
  });

  it('shows no row of the organization before after a switch', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    serve(1);
    render(draw());
    await screen.findByText(text(1), IN_TABLE);
    listAnswers(() => new Promise(() => {}));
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
    listAnswers(() => new Promise(() => {}));
    render(draw());
    expect(await screen.findByTestId(`${testId}-loading`)).toBeInTheDocument();
  });
});

describe('what the CIS lists ask for', () => {
  beforeEach(() => { listAnswers(async () => answer({ data: [], pagination: { total: 0 } })); });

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
    expect(listCalls()).toHaveLength(1);
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('failed');
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'queued' } });
    await waitFor(() => expect(lastUrl().get('status')).toBe('queued'));
    expect(window.location.hash).toBe('#remediations&status=queued');
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'all' } });
    await waitFor(() => expect(lastUrl().has('status')).toBe(false));
  });

  const L1 = '11111111-1111-4111-8111-111111111111';
  it.each([
    ['low', { minScore: null, maxScore: '59' }],
    ['medium', { minScore: '60', maxScore: '79' }],
    ['high', { minScore: '80', maxScore: null }],
  ])('compliance: the scores of the %s band', async (band, wanted) => {
    render(<CisComplianceTab refreshKey={0} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Score' }), { target: { value: band } });
    await waitFor(() => expect({ minScore: lastUrl().get('minScore'), maxScore: lastUrl().get('maxScore') }).toEqual(wanted));
    expect(lastUrl().has('score')).toBe(false);
    expect(window.location.hash).toBe(`#score=${band}`);
  });

  it('compliance: one baseline, active or not, by its name', async () => {
    useOrgStore.setState({ currentOrgId: 'o' });
    fetchMock.mockImplementation(async (url) => answer(forPicker(url)
      ? { data: [{ ...baseline(1), id: L1, name: 'Servers L2', isActive: false }], pagination: { total: 1 } }
      : NO_BASELINES));
    render(<CisComplianceTab refreshKey={0} />);
    await screen.findByRole('option', { name: 'Servers L2' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Baseline' }), { target: { value: L1 } });
    await waitFor(() => expect(lastUrl().get('baselineId')).toBe(L1));
    expect(window.location.hash).toBe(`#baselineId=${L1}`);
  });

  it('compliance: tells apart baselines of the same name while all organizations are in view', async () => {
    useOrgStore.setState({ allOrgs: true, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] } as never);
    const same = (id: string, orgId: string | null) => ({ ...baseline(1), id, name: 'Servers', orgId });
    fetchMock.mockImplementation(async (url) => answer(forPicker(url)
      ? { data: [same('a', 'org-1'), same('b', 'org-2'), same('c', null)], pagination: { total: 3 } }
      : NO_BASELINES));
    render(<CisComplianceTab refreshKey={0} />);
    for (const name of ['Servers (Acme)', 'Servers (Globex)', 'Servers (All orgs)']) expect(await screen.findByRole('option', { name })).toBeInTheDocument();
  });

  it('compliance: says that the filter is on also when its baseline is not in the list', async () => {
    window.history.replaceState(null, '', `#compliance&baselineId=${L1}`);
    render(<CisComplianceTab refreshKey={0} />);
    await screen.findByRole('option', { name: 'Another baseline' });
    expect(screen.getByRole('combobox', { name: 'Baseline' })).toHaveValue(L1);
    expect(lastUrl().get('baselineId')).toBe(L1);
  });

  it('compliance: says when the baselines of the filter could not be read', async () => {
    useOrgStore.setState({ currentOrgId: 'o' });
    fetchMock.mockImplementation(async (url) => (forPicker(url) ? answer({}, 500) : answer(NO_BASELINES)));
    render(<CisComplianceTab refreshKey={0} />);
    expect(await screen.findByRole('option', { name: 'Baselines could not be loaded' })).toBeDisabled();
  });

  it('compliance: reads the baselines after the first 200 too', async () => {
    useOrgStore.setState({ currentOrgId: 'o' });
    fetchMock.mockImplementation(async (url) => {
      const offset = Number(new URL(String(url), 'http://x').searchParams.get('offset'));
      return answer(forPicker(url)
        ? { data: Array.from({ length: offset ? 1 : 200 }, (_, i) => baseline(offset + i + 1)), pagination: { total: 201 } }
        : NO_BASELINES);
    });
    render(<CisComplianceTab refreshKey={0} />);
    expect(await screen.findByRole('option', { name: 'Baseline 201' })).toBeInTheDocument();
  });
});

describe('whose device a remediation is for', () => {
  const rows = [{ ...remediation(1), orgId: 'org-2', baselineId: 'b9', baselineName: 'Servers L2' }];
  beforeEach(() => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] } as never);
    listAnswers(async () => answer({ data: rows, pagination: { total: 1 } }));
  });

  it('names the organization while all are in view', async () => {
    useOrgStore.setState({ allOrgs: true, organizationsLoaded: true } as never);
    render(<CisRemediationsTab refreshKey={0} />);
    expect(await screen.findByText('Globex', IN_TABLE)).toBeInTheDocument();
  });

  it('does not repeat the one that is selected', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    render(<CisRemediationsTab refreshKey={0} />);
    await screen.findByText('Host 1', IN_TABLE);
    expect(screen.queryByText('Globex')).toBeNull();
  });

  it('opens the baseline from its name', async () => {
    render(<CisRemediationsTab refreshKey={0} />);
    expect(within(await screen.findByRole('table')).getByRole('link', { name: 'Servers L2' })).toHaveAttribute('href', '#baselines&baseline=b9');
  });

  it('shows the reason of the request to the person who decides, in the row and in the question', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    listAnswers(async () => answer({
      data: [{ ...rows[0], status: 'pending_approval', approvalStatus: 'pending', requestedBy: 'u2', details: { reason: 'Agreed for the audit' } }],
      pagination: { total: 1 },
    }));
    render(<CisRemediationsTab refreshKey={0} />);
    fireEvent.click(await screen.findByTestId('cis-remediation-toggle-r1'));
    expect(screen.getByTestId('cis-remediation-detail-r1')).toHaveTextContent('Reason for the requestAgreed for the audit');
    fireEvent.click(screen.getByTestId('cis-remediation-approve-r1'));
    expect(await screen.findByTestId('cis-remediation-decision-reason')).toHaveTextContent('Reason for the request: Agreed for the audit');
  });
});
