import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ComplianceStatusTab from './ComplianceStatusTab';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: null }),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('ComplianceStatusTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({ currentOrgId: null, allOrgs: false });
    window.history.replaceState(null, '', '#compliance_status');
  });

  it('fetches policy compliance and renders the summary + per-device rows', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            id: 'c1',
            configItemName: 'Disk Space Minimum',
            deviceId: 'dev-1',
            status: 'non_compliant',
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-1',
          },
          {
            id: 'c2',
            configItemName: 'OS Version',
            deviceId: 'dev-2',
            status: 'compliant',
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-2',
          },
        ],
        totals: { total: 2, compliant: 1, nonCompliant: 1, pending: 0, error: 0 },
        hasRules: true,
        pagination: { page: 1, limit: 50, total: 2 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    await screen.findByText('DESKTOP-1');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/policies/pol-1/compliance?page=1&limit=50', expect.anything());
    expect(screen.getByText('DESKTOP-2')).toBeInTheDocument();
    expect(screen.getByText('Disk Space Minimum')).toBeInTheDocument();
    // "Compliant"/"Non-compliant" appear in both the summary cards and the row
    // status badges, so assert presence via getAllByText.
    expect(screen.getAllByText('Non-compliant').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Compliant').length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('compliance-status-row')).toHaveLength(2);
    // What the numbers cover is said next to them.
    expect(screen.getByTestId('compliance-status-coverage')).toHaveTextContent(
      "last results of the policy's current rules. A device that left the policy keeps its last result here.",
    );
  });

  // Strix (PR #12184): a rule set left uncollected by the per-org probe cap is
  // stored as `pending`, and must not read as "not evaluated yet".
  it('shows "Not collected (probe limit)" instead of Pending for a probe-cap rule set', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            id: 'c1',
            configItemName: 'Firewall on',
            deviceId: 'dev-1',
            status: 'pending',
            details: {
              ruleResults: [
                { ruleType: 'registry_check', passed: null, message: 'Not assessed', data: { outcome: 'not_collected', reason: 'probe_cap' } },
              ],
            },
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-1',
          },
          {
            id: 'c2',
            configItemName: 'Firewall on',
            deviceId: 'dev-2',
            status: 'pending',
            details: {},
            lastCheckedAt: null,
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-2',
          },
        ],
        totals: { total: 2, compliant: 0, nonCompliant: 0, pending: 2, error: 0 },
        hasRules: true,
        pagination: { page: 1, limit: 50, total: 2 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    await screen.findByText('DESKTOP-1');
    const rows = screen.getAllByTestId('compliance-status-row');
    expect(rows[0]).toHaveTextContent('Not collected (probe limit)');
    expect(rows[0]).not.toHaveTextContent('Pending');
    expect(rows[1]).toHaveTextContent('Pending');
    expect(screen.getAllByTestId('compliance-status-probe-limit')).toHaveLength(1);
  });

  it('links each row to its device record, naming it by id when no hostname is present', async () => {
    const base = {
      configItemName: 'OS Version',
      status: 'compliant',
      lastCheckedAt: null,
      updatedAt: '2026-06-24T10:00:00.000Z',
    };
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { ...base, id: 'c1', deviceId: 'dev-1', deviceHostname: 'DESKTOP-1' },
          { ...base, id: 'c2', deviceId: 'dev-2', deviceHostname: null },
        ],
        pagination: { page: 1, limit: 50, total: 2 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    expect(await screen.findByRole('link', { name: 'DESKTOP-1' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'dev-2' })).toHaveAttribute('href', '/devices/dev-2');
  });

  it('names a device by its display name, keeping the hostname fallback and the id for a gone device (#14589)', async () => {
    const base = {
      configItemName: 'OS Version',
      status: 'compliant',
      lastCheckedAt: null,
      updatedAt: '2026-06-24T10:00:00.000Z',
    };
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { ...base, id: 'c1', deviceId: 'dev-1', deviceHostname: 'DESKTOP-1', deviceDisplayName: 'Front desk' },
          { ...base, id: 'c2', deviceId: 'dev-2', deviceHostname: 'DESKTOP-2', deviceDisplayName: null },
          { ...base, id: 'c3', deviceId: 'dev-3', deviceHostname: null, deviceDisplayName: null },
        ],
        pagination: { page: 1, limit: 50, total: 3 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    expect(await screen.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.queryByRole('link', { name: 'DESKTOP-1' })).toBeNull();
    expect(screen.getByText('DESKTOP-1')).toHaveAttribute('title', 'DESKTOP-1');
    expect(screen.getByRole('link', { name: 'DESKTOP-2' })).toHaveAttribute('href', '/devices/dev-2');
    expect(screen.getByRole('link', { name: 'dev-3' })).toHaveAttribute('href', '/devices/dev-3');
  });

  const row = (i: number, status = 'compliant', extra = {}) => ({
    id: `c${i}`, configItemName: 'Disk Space Minimum', deviceId: `dev-${i}`, status,
    lastCheckedAt: '2026-06-24T10:00:00.000Z', updatedAt: '2026-06-24T10:00:00.000Z', deviceHostname: `HOST-${i}`, ...extra,
  });
  const totals = { total: 120, compliant: 50, nonCompliant: 60, pending: 7, error: 3 };
  const OF_STATUS: Record<string, number> = { compliant: 50, non_compliant: 60, pending: 7, error: 3 };
  const query = (call = -1) => new URL(String(fetchWithAuthMock.mock.calls.at(call)![0]), 'http://x').searchParams;
  /** A server that pages and filters. */
  const serve = (extra = {}) =>
    fetchWithAuthMock.mockImplementation(async (url) => {
      const params = new URL(String(url), 'http://x').searchParams;
      const page = Number(params.get('page'));
      const limit = Number(params.get('limit'));
      const status = params.get('status');
      const total = status ? OF_STATUS[status]! : 120;
      const count = Math.max(0, Math.min(limit, total - (page - 1) * limit));
      return makeJsonResponse({
        data: Array.from({ length: count }, (_, i) => row((page - 1) * limit + i + 1, status ?? 'compliant')),
        totals, hasRules: true, pagination: { page, limit, total }, ...extra,
      });
    });

  it('pages through all results, with the total', async () => {
    serve();
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-pager-range')).toHaveTextContent('1–50 of 120');
    fireEvent.click(screen.getByTestId('compliance-status-pager-page-3'));
    expect(await screen.findByText('HOST-120')).toBeInTheDocument();
    expect(screen.getAllByTestId('compliance-status-row')).toHaveLength(20);
    expect(window.location.hash).toBe('#compliance_status&page=3');
  });

  it('shows the numbers of the server, and each leads to its results', async () => {
    serve();
    window.history.replaceState(null, '', '#compliance_status&page=2');
    render(<ComplianceStatusTab policyId="pol-1" />);
    const failing = await screen.findByRole('button', { name: /Non-compliant\s*60/ });
    expect(failing).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(failing);
    // Every failing result, not only those of the page that was on screen.
    await waitFor(() => expect(screen.getByTestId('compliance-status-pager-range')).toHaveTextContent('1–50 of 60'));
    expect(query().get('status')).toBe('non_compliant');
    expect(query().get('page')).toBe('1');
    expect(window.location.hash).toBe('#compliance_status&status=non_compliant');
    expect(screen.getByRole('button', { name: /Non-compliant\s*60/ })).toHaveAttribute('aria-pressed', 'true');
    // The numbers stay those of all results.
    expect(screen.getByRole('button', { name: /^Total\s*120/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Pending\s*7/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Error\s*3/ }));
    await waitFor(() => expect(screen.getAllByTestId('compliance-status-row')).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: /^Total\s*120/ }));
    await waitFor(() => expect(query().has('status')).toBe(false));
  });

  it('says that no result has the status asked for, and clears the filter', async () => {
    window.history.replaceState(null, '', '#compliance_status&status=error');
    fetchWithAuthMock.mockImplementation(async (url) => makeJsonResponse(
      String(url).includes('status=')
        ? { data: [], totals: { ...totals, error: 0 }, hasRules: true, pagination: { page: 1, limit: 50, total: 0 } }
        : { data: [row(1)], totals: { ...totals, error: 0 }, hasRules: true, pagination: { page: 1, limit: 50, total: 120 } },
    ));
    render(<ComplianceStatusTab policyId="pol-1" />);
    const none = await screen.findByTestId('compliance-status-no-match');
    expect(screen.queryByTestId('compliance-status-empty')).toBeNull();
    fireEvent.click(within(none).getByRole('button'));
    expect(await screen.findByText('HOST-1')).toBeInTheDocument();
  });

  it('names and links the organization of each device for a policy managed by the MSP', async () => {
    const answer = (rulesFrom: string) => makeJsonResponse({
      data: [row(1, 'compliant', { deviceOrgId: 'org-9', deviceOrgName: 'Acme' })],
      totals: { ...totals, total: 1 }, hasRules: true, coverage: { organizations: 'partner', rulesFrom },
      pagination: { page: 1, limit: 50, total: 1 },
    });
    fetchWithAuthMock.mockResolvedValue(answer('policy'));
    const { unmount } = render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByRole('link', { name: 'HOST-1' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-9');
    expect(screen.getByTestId('compliance-status-coverage')).toHaveTextContent('Devices of the policies that inherit these rules count too.');
    // Whose devices they are depends on the person, so "all organizations" is not promised.
    expect(screen.getByTestId('compliance-status-coverage')).not.toHaveTextContent(/all organizations/i);
    unmount();
    fetchWithAuthMock.mockResolvedValue(answer('parent'));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-coverage')).toHaveTextContent('devices of the parent policy and of the other policies that inherit them count too');
  });

  it('has a text of its own for no rules, nothing evaluated yet, and a failed read', async () => {
    const nothing = { data: [], totals: { total: 0, compliant: 0, nonCompliant: 0, pending: 0, error: 0 }, pagination: { page: 1, limit: 50, total: 0 } };
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ ...nothing, hasRules: false }));
    const first = render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-no-rules')).toHaveTextContent('This policy has no compliance rules');
    first.unmount();

    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ ...nothing, hasRules: true }));
    const second = render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-empty')).toHaveTextContent(/Nothing evaluated yet.*Assign this policy to devices/);
    expect(screen.queryByTestId('compliance-status-none-here')).toBeNull();
    second.unmount();

    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 500));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-error')).toHaveTextContent('Failed to load compliance status');
    serve();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('HOST-1')).toBeInTheDocument();
  });

  it('shows that it loads', async () => {
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-loading')).toBeInTheDocument();
  });

  const NOTHING = { data: [], totals: { total: 0, compliant: 0, nonCompliant: 0, pending: 0, error: 0 }, hasRules: true, pagination: { page: 1, limit: 50, total: 0 } };

  it('says for a policy managed by the MSP that the devices the person sees have no results', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ ...NOTHING, coverage: { organizations: 'partner', rulesFrom: 'policy' } }));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-none-here')).toHaveTextContent('No results on the devices you can see here');
    expect(screen.queryByText(/Nothing evaluated yet/)).toBeNull();
  });

  it('does not blame the filter when the policy has no result at all', async () => {
    window.history.replaceState(null, '', '#compliance_status&status=error');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(NOTHING));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('compliance-status-no-match')).toBeNull();
  });

  it('shows that it loads, not an empty text, when a filter without results is left', async () => {
    window.history.replaceState(null, '', '#compliance_status&status=error');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ ...NOTHING, totals: { ...totals, error: 0 } }));
    render(<ComplianceStatusTab policyId="pol-1" />);
    await screen.findByTestId('compliance-status-no-match');
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: /^Total\s*120/ }));
    expect(screen.queryByTestId('compliance-status-no-match')).toBeNull();
    expect(screen.queryByTestId('compliance-status-empty')).toBeNull();
    expect(await screen.findByTestId('compliance-status-loading')).toBeInTheDocument();
    // The numbers are of all results and stay.
    expect(screen.getByRole('button', { name: /^Total\s*120/ })).toBeInTheDocument();
  });

  it('can leave the filter after a failed read', async () => {
    window.history.replaceState(null, '', '#compliance_status&status=error');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 500));
    render(<ComplianceStatusTab policyId="pol-1" />);
    await screen.findByTestId('compliance-status-error');
    serve();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('HOST-1')).toBeInTheDocument();
    expect(query().has('status')).toBe(false);
  });

  it.each([
    ['an empty object', {}],
    ['data that is no list', { data: 'x', pagination: { total: 1 } }],
    ['no total', { data: [] }],
    ['totals that are no numbers', { ...NOTHING, totals: { total: '3' } }],
    ['null', null],
  ])('takes an answer in a wrong shape for a failed read: %s', async (_name, body) => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(body));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findByTestId('compliance-status-error')).toBeInTheDocument();
    // No filter is set, so there is none to clear.
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('goes to the last page from a page past the end', async () => {
    serve();
    window.history.replaceState(null, '', '#compliance_status&page=9');
    render(<ComplianceStatusTab policyId="pol-1" />);
    await waitFor(() => expect(query().get('page')).toBe('9'));
    await act(async () => {});
    expect(screen.queryByTestId('compliance-status-empty')).toBeNull();
    expect(await screen.findByText('HOST-120')).toBeInTheDocument();
    expect(window.location.hash).toBe('#compliance_status&page=3');
  });

  it('asks for at most 100 rows, and offers no more', async () => {
    serve();
    window.history.replaceState(null, '', '#compliance_status&size=200');
    render(<ComplianceStatusTab policyId="pol-1" />);
    await screen.findByText('HOST-1');
    expect(query().get('limit')).toBe('100');
    const sizes = within(screen.getByRole('combobox')).getAllByRole('option').map((o) => Number((o as HTMLOptionElement).value));
    expect(sizes).toEqual([10, 25, 50, 100]);
  });

  it('reads again on Refresh', async () => {
    serve();
    render(<ComplianceStatusTab policyId="pol-1" />);
    await screen.findByText('HOST-1');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [row(777)], totals: { ...totals, total: 121 }, hasRules: true, pagination: { page: 1, limit: 50, total: 121 } }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('HOST-777')).toBeInTheDocument();
  });

  it('shows no row and no number of another organization or policy', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    serve();
    const { rerender } = render(<ComplianceStatusTab policyId="pol-1" />);
    await screen.findByText('HOST-1');
    const gone = () => {
      expect(screen.queryByText('HOST-1')).toBeNull();
      expect(screen.queryByTestId('compliance-status-count-total')).toBeNull();
    };
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    gone();
    serve();
    act(() => useOrgStore.setState({ currentOrgId: 'org-1' }));
    await screen.findByText('HOST-1');
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}));
    rerender(<ComplianceStatusTab policyId="pol-2" />);
    gone();
  });

  it('makes no history entry for a filter', async () => {
    serve();
    render(<ComplianceStatusTab policyId="pol-1" />);
    const entries = window.history.length;
    fireEvent.click(await screen.findByRole('button', { name: /^Error/ }));
    await waitFor(() => expect(window.location.hash).toBe('#compliance_status&status=error'));
    expect(window.history.length).toBe(entries);
  });

  it('drops the answer for a filter that was left', async () => {
    const waiting: Record<string, (r: Response) => void> = {};
    serve();
    render(<ComplianceStatusTab policyId="pol-1" />);
    await screen.findByText('HOST-1');
    fetchWithAuthMock.mockImplementation((url) => new Promise((resolve) => {
      waiting[new URL(String(url), 'http://x').searchParams.get('status')!] = resolve;
    }));
    const list = (i: number, status: string) => makeJsonResponse({ data: [row(i, status)], totals, hasRules: true, pagination: { page: 1, limit: 50, total: 1 } });
    fireEvent.click(screen.getByRole('button', { name: /Non-compliant/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Error/ }));
    await act(async () => waiting.error!(list(301, 'error')));
    await act(async () => waiting.non_compliant!(list(302, 'non_compliant')));
    expect(screen.getByText('HOST-301')).toBeInTheDocument();
    expect(screen.queryByText('HOST-302')).toBeNull();
  });

  it('each result has the menu of its device, which another result of the same device has too', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
      data: ['Firewall', 'Disk space'].map((configItemName, i) => ({
        id: `c${i}`, configItemName, deviceId: 'dev-1', status: 'non_compliant', lastCheckedAt: null, updatedAt: null, deviceHostname: 'DESKTOP-1',
      })),
      totals: { total: 2, compliant: 0, nonCompliant: 2, pending: 0, error: 0 },
      hasRules: true,
      pagination: { page: 1, limit: 50, total: 2 },
    }));
    render(<ComplianceStatusTab policyId="pol-1" />);
    expect(await screen.findAllByRole('button', { name: 'Actions for DESKTOP-1' })).toHaveLength(2);
  });

  it('its menu names the organization in a question where several are in view, and a renamed device is read again', async () => {
    let hostname = 'DESKTOP-1';
    fetchWithAuthMock.mockImplementation(async (input) => {
      if (String(input) === '/devices/dev-1') {
        return makeJsonResponse({ id: 'dev-1', hostname, osType: 'windows', status: 'online', orgId: 'org-b', orgName: 'Contoso', siteId: 's1', siteName: 'HQ' });
      }
      return makeJsonResponse({
        data: [{ id: 'c0', configItemName: 'Firewall', deviceId: 'dev-1', status: 'non_compliant', lastCheckedAt: null, updatedAt: null, deviceHostname: hostname, orgId: 'org-b', orgName: 'Contoso' }],
        totals: { total: 1, compliant: 0, nonCompliant: 1, pending: 0, error: 0 },
        hasRules: true,
        coverage: { organizations: 'partner', rulesFrom: 'policy' },
        pagination: { page: 1, limit: 50, total: 1 },
      });
    });
    const listReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes('compliance')).length;
    render(<ComplianceStatusTab policyId="pol-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for DESKTOP-1' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Remove|Decommission/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Contoso');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(listReads()).toBe(1);

    hostname = 'FRONT-DESK';
    fireEvent.click(screen.getByRole('button', { name: 'Actions for DESKTOP-1' }));
    expect(await screen.findByRole('link', { name: 'FRONT-DESK' })).toBeInTheDocument();
    expect(listReads()).toBe(2);
  });
});
