import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CisHardeningPage from './CisHardeningPage';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn()
}));

const orgStoreState: {
  currentOrgId: string | null;
  organizations: unknown[];
  organizationsLoaded: boolean;
  allOrgs: boolean;
  error: string | null;
} = {
  currentOrgId: 'org-1',
  organizations: [{ id: 'org-1', name: 'Acme' }],
  organizationsLoaded: true,
  allOrgs: false,
  error: null
};

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) =>
    selector ? selector(orgStoreState) : orgStoreState
}));

// The tabs fetch on their own; isolate the page's three summary requests.
vi.mock('./CisComplianceTab', () => ({ default: () => null }));
vi.mock('./CisBaselinesTab', async () => {
  const { useUnsavedForm } = await import('../settings/unsavedForms');
  const Typed = () => {
    useUnsavedForm(window.location.hash.includes('typed'));
    return null;
  };
  return { default: Typed };
});
vi.mock('./CisRemediationsTab', () => ({ default: () => null }));

// jsdom measures every element as 0 px wide, and the tab strip would put its tabs under "More".
beforeEach(() => { vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200); });
afterEach(() => { vi.restoreAllMocks(); });

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function urls(): string[] {
  return fetchWithAuthMock.mock.calls.map((call) => String(call[0]));
}

describe('CisHardeningPage summary org scoping', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ summary: null, pagination: { total: 0 } })
    } as unknown as Response);
  });

  // The summary is the one place building the org query by string concatenation
  // across three URLs. A fourth card added later without the param would show
  // fleet-wide totals above a single-org table — two contradictory numbers on
  // one screen, with no error.
  it('scopes all three summary requests to the selected org', async () => {
    render(<CisHardeningPage />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    for (const url of urls()) {
      expect(new URL(url, 'http://x').searchParams.get('orgId')).toBe('org-1');
    }
  });

  it('keeps the other query params intact alongside orgId', async () => {
    render(<CisHardeningPage />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    const parsed = urls().map((u) => new URL(u, 'http://x').searchParams);
    expect(parsed.map((p) => p.get('limit'))).toEqual(['1', '1', '1']);
    expect(parsed.some((p) => p.get('active') === 'true')).toBe(true);
    expect(parsed.some((p) => p.get('status') === 'pending_approval')).toBe(true);
  });

  it('refetches the summary when the org resolves', async () => {
    orgStoreState.currentOrgId = null;
    const { rerender } = render(<CisHardeningPage />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    expect(new URL(urls()[0], 'http://x').searchParams.has('orgId')).toBe(false);

    orgStoreState.currentOrgId = 'org-1';
    rerender(<CisHardeningPage />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(6));
    for (const url of urls().slice(3)) {
      expect(new URL(url, 'http://x').searchParams.get('orgId')).toBe('org-1');
    }
  });

  // The cold-session refetch above puts two bursts in flight. The unscoped one
  // is slower (it aggregates every accessible org), so without an abort guard
  // it lands last and overwrites the org-scoped totals.
  it('aborts the superseded burst so it cannot overwrite org-scoped totals', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    fetchWithAuthMock.mockImplementation((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ summary: null, pagination: { total: 0 } })
      } as unknown as Response);
    });

    orgStoreState.currentOrgId = null;
    const { rerender } = render(<CisHardeningPage />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));

    orgStoreState.currentOrgId = 'org-1';
    rerender(<CisHardeningPage />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(6));

    // Every request carries a signal, the first burst's is aborted, and the
    // surviving burst's is not.
    expect(signals).toHaveLength(6);
    expect(signals.every((s) => s !== undefined)).toBe(true);
    expect(signals.slice(0, 3).every((s) => s!.aborted)).toBe(true);
    expect(signals.slice(3).some((s) => s!.aborted)).toBe(false);
  });
});

// #9606: nav says "CIS Benchmarks"; the page heading must agree, and the tabs
// and summary cards need stable test ids for the e2e suites.
describe('CisHardeningPage naming and test ids (#9606)', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        summary: { devicesAudited: 3, averageScore: 79, failingDevices: 2, compliantDevices: 1 },
        pagination: { total: 4 }
      })
    } as unknown as Response);
  });

  it('titles the page "CIS Benchmarks" like the sidebar entry', async () => {
    render(<CisHardeningPage />);
    expect(await screen.findByRole('heading', { name: 'CIS Benchmarks' })).toBeInTheDocument();
    expect(screen.queryByText('CIS Hardening')).not.toBeInTheDocument();
  });

  it('exposes data-testids on the tabs and summary cards', async () => {
    render(<CisHardeningPage />);
    expect(await screen.findByTestId('cis-tab-compliance')).toBeInTheDocument();
    expect(screen.getByTestId('cis-tab-baselines')).toBeInTheDocument();
    expect(screen.getByTestId('cis-tab-remediations')).toBeInTheDocument();
    expect(screen.getByTestId('cis-summary-average-score')).toHaveTextContent('79%');
    expect(screen.getByTestId('cis-summary-failing-devices')).toHaveTextContent('2');
    expect(screen.getByTestId('cis-summary-active-baselines')).toHaveTextContent('4');
    expect(screen.getByTestId('cis-summary-pending-remediations')).toHaveTextContent('4');
  });
});

describe('CisHardeningPage shows only a score that was measured', () => {
  const answer = (summary: unknown, ok = true, status = 200) =>
    ({
      ok,
      status,
      statusText: ok ? 'OK' : 'ERROR',
      json: async () => ({ summary, pagination: { total: 0 } })
    }) as unknown as Response;
  const scanned = { devicesAudited: 2, averageScore: 0, failingDevices: 2, compliantDevices: 0 };

  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    fetchWithAuthMock.mockReset();
  });

  it('says that nothing was scanned yet when there is no score', async () => {
    fetchWithAuthMock.mockResolvedValue(
      answer({ devicesAudited: 0, averageScore: null, failingDevices: 0, compliantDevices: 0 })
    );
    render(<CisHardeningPage />);

    const score = await screen.findByTestId('cis-summary-average-score');
    expect(score).toHaveTextContent('Nothing scanned yet');
    expect(score).not.toHaveTextContent('%');
    expect(screen.queryByTestId('cis-summary-score-bar')).toBeNull();
  });

  it('still shows a measured score of 0%', async () => {
    fetchWithAuthMock.mockResolvedValue(answer(scanned));
    render(<CisHardeningPage />);

    expect(await screen.findByTestId('cis-summary-average-score')).toHaveTextContent('0%');
    expect(screen.getByTestId('cis-summary-score-bar')).toBeInTheDocument();
  });

  it('shows an error with Retry in place of the cards when the summary cannot be read', async () => {
    fetchWithAuthMock.mockResolvedValue(answer(null, false, 500));
    render(<CisHardeningPage />);

    expect(await screen.findByTestId('cis-summary-error')).toHaveTextContent('Failed to load CIS data');
    expect(screen.queryByTestId('cis-summary-average-score')).toBeNull();
    expect(screen.queryByTestId('cis-summary-failing-devices')).toBeNull();
    // The tabs read their own data and stay reachable.
    expect(screen.getByTestId('cis-tab-baselines')).toBeInTheDocument();

    fetchWithAuthMock.mockResolvedValue(answer(scanned));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('cis-summary-average-score')).toHaveTextContent('0%');
    expect(screen.queryByTestId('cis-summary-error')).toBeNull();
  });

  it('replaces numbers read before with the error when a refresh fails', async () => {
    fetchWithAuthMock.mockResolvedValue(answer(scanned));
    render(<CisHardeningPage />);
    await screen.findByTestId('cis-summary-average-score');

    fetchWithAuthMock.mockResolvedValue(answer(null, false, 500));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByTestId('cis-summary-error')).toBeInTheDocument();
    expect(screen.queryByTestId('cis-summary-average-score')).toBeNull();
  });
});

describe('CisHardeningPage after a switch of the organization', () => {
  const summary = (failingDevices: number) => ({
    ok: true, status: 200, json: async () => ({
      summary: { devicesAudited: 9, averageScore: 50, failingDevices, compliantDevices: 1 }, pagination: { total: 1 },
    }),
  }) as unknown as Response;
  const never = () => new Promise<Response>(() => {});
  const failing = () => screen.queryByTestId('cis-summary-failing-devices');

  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    window.location.hash = '';
    fetchWithAuthMock.mockReset();
  });

  it('shows no number of the organization before, and keeps the tabs', async () => {
    fetchWithAuthMock.mockImplementation(async () => summary(7));
    const { rerender } = render(<CisHardeningPage />);
    await waitFor(() => expect(failing()).toHaveTextContent('7'));
    fetchWithAuthMock.mockImplementation(never);
    orgStoreState.currentOrgId = 'org-2';
    rerender(<CisHardeningPage />);
    expect(failing()).toBeNull();
    expect(screen.getByTestId('cis-tab-baselines')).toBeInTheDocument();
  });

  it('keeps the numbers while the same organization is read again', async () => {
    fetchWithAuthMock.mockImplementation(async () => summary(7));
    render(<CisHardeningPage />);
    await waitFor(() => expect(failing()).toHaveTextContent('7'));
    fetchWithAuthMock.mockImplementation(never);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(failing()).toHaveTextContent('7');
  });

  it('drops an answer that comes after the switch', async () => {
    const late: ((response: Response) => void)[] = [];
    fetchWithAuthMock.mockImplementation(() => new Promise((resolve) => { late.push(resolve); }));
    const { rerender } = render(<CisHardeningPage />);
    await waitFor(() => expect(late).toHaveLength(3));
    fetchWithAuthMock.mockImplementation(async () => summary(2));
    orgStoreState.currentOrgId = 'org-2';
    rerender(<CisHardeningPage />);
    await waitFor(() => expect(failing()).toHaveTextContent('2'));
    await act(async () => late.forEach((resolve) => resolve(summary(7))));
    expect(failing()).toHaveTextContent('2');
  });

  it('shows no error of the organization before', async () => {
    fetchWithAuthMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response);
    const { rerender } = render(<CisHardeningPage />);
    await screen.findByTestId('cis-summary-error');
    fetchWithAuthMock.mockImplementation(never);
    orgStoreState.currentOrgId = 'org-2';
    rerender(<CisHardeningPage />);
    expect(screen.queryByTestId('cis-summary-error')).toBeNull();
    expect(screen.getByTestId('cis-tab-baselines')).toBeInTheDocument();
  });
});

describe('CisHardeningPage tabs in the link', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/cis-hardening');
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        summary: { devicesAudited: 3, averageScore: 79, failingDevices: 2, compliantDevices: 1 },
        pagination: { total: 4 }
      })
    } as unknown as Response);
  });

  it('opens the tab that the link names, and starts another tab without its search', async () => {
    window.history.replaceState(null, '', '#baselines&q=l1&page=2');
    render(<CisHardeningPage />);
    const baselines = await screen.findByTestId('cis-tab-baselines');
    expect(baselines).toHaveAttribute('aria-selected', 'true');
    // The open tab keeps its search.
    fireEvent.click(baselines);
    expect(window.location.hash).toBe('#baselines&q=l1&page=2');
    // The header's organization switch keeps the place, but not the page of the list.
    expect(orgSwitchKeptHash()).toBe('baselines&q=l1');
    window.history.replaceState(null, '', '#remediations&status=failed&size=25&page=3&other=1');
    expect(orgSwitchKeptHash()).toBe('remediations&size=25&status=failed');
    window.history.replaceState(null, '', '#baselines&q=l1&page=2');
    fireEvent.click(screen.getByTestId('cis-tab-remediations'));
    expect(screen.getByTestId('cis-tab-remediations')).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#remediations');
  });

  it('keeps the open panel named by its tab', async () => {
    window.history.replaceState(null, '', '#remediations');
    render(<CisHardeningPage />);
    expect(await screen.findByRole('tabpanel', { name: 'Remediations' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Compliance', 'Baselines', 'Remediations']);
  });

  it('opens the baselines and the requests that the cards count', async () => {
    render(<CisHardeningPage />);
    const active = await screen.findByRole('link', { name: 'Active Baselines: 4' });
    expect(active).toHaveAttribute('href', '#baselines&active=true');
    expect(screen.getByRole('link', { name: 'Pending Remediations: 4' })).toHaveAttribute('href', '#remediations&status=pending_approval');
    fireEvent.click(active);
    await waitFor(() => expect(screen.getByTestId('cis-tab-baselines')).toHaveAttribute('aria-selected', 'true'));
    // No list on this page can show only the devices of these two numbers.
    expect(screen.getByTestId('cis-summary-failing-devices').querySelector('a')).toBeNull();
    expect(screen.getByTestId('cis-summary-average-score').querySelector('a')).toBeNull();
  });

  it('leaves the baseline filter behind when the organization changes', async () => {
    window.history.replaceState(null, '', '#compliance&baselineId=11111111-1111-4111-8111-111111111111&osType=linux&score=low');
    render(<CisHardeningPage />);
    await screen.findByTestId('cis-tab-compliance');
    expect(orgSwitchKeptHash()).toBe('compliance&osType=linux&score=low');
  });

  it('asks before another baseline takes the place of typed text', async () => {
    window.history.replaceState(null, '', '#baselines&baseline=b1&q=typed');
    render(<CisHardeningPage />);
    await screen.findByTestId('cis-tab-baselines');
    window.location.hash = '#baselines&baseline=b2&q=typed';
    expect(await screen.findByRole('button', { name: /discard/i })).toBeInTheDocument();
    expect(window.location.hash).toBe('#baselines&baseline=b1&q=typed');
  });
});
