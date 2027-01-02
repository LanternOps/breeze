import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UsageTab from './UsageTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const org = vi.hoisted(() => ({ currentOrgId: null as string | null, organizations: [] as { id: string; name: string }[] }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof org) => unknown) => selector(org),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_ID = '0c0c0c0c-1111-4222-8333-444455556666';

const USAGE_ROWS = [
  {
    month: '2026-06',
    orgId: ORG_ID,
    orgName: 'Contoso Accounting',
    clientUserId: 'beefbeef-1111-4222-8333-444455556666',
    userEmail: 'finance.user@contoso.com',
    messageCount: 40,
    sessionCount: 4,
    inputTokens: 10000,
    outputTokens: 2000,
    costCents: 150,
  },
  {
    month: '2026-06',
    orgId: ORG_ID,
    orgName: 'Contoso Accounting',
    clientUserId: 'cafecafe-1111-4222-8333-444455556666',
    userEmail: 'ap.clerk@contoso.com',
    messageCount: 18,
    sessionCount: 2,
    inputTokens: 5000,
    outputTokens: 1000,
    costCents: 75,
  },
];

const TOTALS = {
  messageCount: 58,
  sessionCount: 6,
  inputTokens: 15000,
  outputTokens: 3000,
  costCents: 225,
};

/** The phone draws the same report as cards, and jsdom shows both. */
const inTable = () => within(screen.getByTestId('responsive-table-desktop'));
const inCards = () => within(screen.getByTestId('responsive-table-cards'));

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function mockApi() {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/client-ai/admin/orgs' && !init?.method) {
      return makeJsonResponse({ data: [{ orgId: ORG_ID, orgName: 'Contoso Accounting' }] });
    }
    if (url.startsWith('/client-ai/admin/usage.csv?') && !init?.method) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        blob: vi.fn().mockResolvedValue(new Blob(['month,org_name'], { type: 'text/csv' })),
        json: vi.fn(),
      } as unknown as Response;
    }
    if (url.startsWith('/client-ai/admin/usage?') && !init?.method) {
      return makeJsonResponse({ rows: USAGE_ROWS, totals: TOTALS });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 500);
  });
}

describe('UsageTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    org.currentOrgId = null;
    org.organizations = [];
    // jsdom has no createObjectURL — stub the pair the download path uses.
    URL.createObjectURL = vi.fn(() => 'blob:fake');
    URL.revokeObjectURL = vi.fn();
  });

  it('renders org groups with subtotals and the totals footer', async () => {
    mockApi();
    render(<UsageTab />);
    await waitFor(() =>
      expect(screen.getByTestId(`ai-office-usage-org-${ORG_ID}`)).toBeInTheDocument()
    );
    // Org subtotal row: 58 messages, $2.25 total cost (225 cents)
    expect(screen.getByTestId(`ai-office-usage-org-${ORG_ID}`).textContent).toContain('58');
    expect(screen.getByTestId('ai-office-usage-totals').textContent).toContain('$2.25');
  });

  it('expands an org group to per-user rows', async () => {
    mockApi();
    render(<UsageTab />);
    await waitFor(() =>
      expect(screen.getByTestId(`ai-office-usage-org-${ORG_ID}`)).toBeInTheDocument()
    );
    expect(screen.queryAllByTestId('ai-office-usage-user-row')).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`ai-office-usage-org-${ORG_ID}`));
    expect(screen.getAllByTestId('ai-office-usage-user-row')).toHaveLength(2);
    expect(inTable().getByText('finance.user@contoso.com')).toBeInTheDocument();
    expect(inTable().getByText('ap.clerk@contoso.com')).toBeInTheDocument();
  });

  it('draws the report as cards for a phone: the organization with its sums, its people on a press, and the total', async () => {
    mockApi();
    render(<UsageTab />);
    const card = await screen.findByTestId(`ai-office-usage-card-${ORG_ID}`);
    for (const text of ['Contoso Accounting', '2 rows', 'Messages', '58', 'Sessions', '6', 'Tokens (in/out)', '15.0K / 3.0K', 'Cost', '$2.25']) {
      expect(within(card).getByText(text)).toBeInTheDocument();
    }
    const button = within(card).getByRole('button', { name: 'Contoso Accounting' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(within(card).queryByText('finance.user@contoso.com')).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByText('finance.user@contoso.com')).toBeInTheDocument();
    expect(within(card).getAllByText('2026-06')).toHaveLength(2);
    expect(within(card).getByText('$0.75')).toBeInTheDocument();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('ai-office-usage-card-totals')).toHaveTextContent('Total');
    expect(screen.getByTestId('ai-office-usage-card-totals')).toHaveTextContent('$2.25');
  });

  it('says on a phone as well that nothing was used, outside the table that is too wide for it', async () => {
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).startsWith('/client-ai/admin/usage?') ? makeJsonResponse({ rows: [], totals: TOTALS }) : answer(input, init));
    render(<UsageTab />);
    await waitFor(() => expect(inCards().getByText('No usage recorded in this range')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-office-usage-card-totals')).toBeNull();
  });

  it('opens and closes an organization from the keyboard, and says which it is', async () => {
    mockApi();
    render(<UsageTab />);
    await screen.findByTestId(`ai-office-usage-org-${ORG_ID}`);
    const button = inTable().getByRole('button', { name: 'Contoso Accounting' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button); // what Enter and Space do on a button
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByTestId('ai-office-usage-user-row')).toHaveLength(2);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByTestId('ai-office-usage-user-row')).toHaveLength(0);
  });

  it('re-queries when the month range changes (YYYY-MM params)', async () => {
    mockApi();
    render(<UsageTab />);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/client-ai/admin/usage?'))).toBe(true)
    );
    fireEvent.change(screen.getByTestId('ai-office-usage-from'), { target: { value: '2026-01' } });
    await waitFor(() => {
      const usageCalls = fetchMock.mock.calls.filter(([u]) =>
        String(u).startsWith('/client-ai/admin/usage?')
      );
      expect(String(usageCalls[usageCalls.length - 1]![0])).toContain('from=2026-01');
    });
  });

  it('Export CSV hits usage.csv and triggers a blob download', async () => {
    mockApi();
    render(<UsageTab />);
    await waitFor(() =>
      expect(screen.getByTestId('ai-office-usage-export')).toBeInTheDocument()
    );
    fireEvent.click(screen.getByTestId('ai-office-usage-export'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).startsWith('/client-ai/admin/usage.csv?'))
      ).toBe(true)
    );
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });

  it('says that its months are counted in UTC', async () => {
    mockApi();
    render(<UsageTab />);
    expect(await screen.findByText(/Months are counted in UTC/)).toBeInTheDocument();
  });

  it('says that the organizations could not be read, and reads them again', async () => {
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/client-ai/admin/orgs' && broken ? makeJsonResponse({}, false, 500) : answer(input, init));
    render(<UsageTab />);
    expect(await screen.findByTestId('ai-office-usage-orgs-failed')).toHaveTextContent('The organizations could not be loaded');
    broken = false;
    fireEvent.click(screen.getByTestId('ai-office-usage-orgs-retry'));
    await waitFor(() => expect(screen.queryByTestId('ai-office-usage-orgs-failed')).toBeNull());
    expect(screen.getByRole('option', { name: 'Contoso Accounting' })).toBeInTheDocument();
  });

  const reads = (path: string) => fetchMock.mock.calls.filter(([u]) => String(u).startsWith(`/client-ai/admin/${path}?`));

  it('starts from the organization in the header, and "All organizations" reads them all', async () => {
    mockApi();
    org.currentOrgId = ORG_ID;
    org.organizations = [{ id: ORG_ID, name: 'Contoso Accounting' }];
    render(<UsageTab />);
    await waitFor(() => expect(reads('usage')).not.toHaveLength(0));
    expect(screen.getByTestId('ai-office-usage-org')).toHaveValue(ORG_ID);
    expect(String(reads('usage')[0]![0])).toContain(`orgId=${ORG_ID}`);

    fireEvent.change(screen.getByTestId('ai-office-usage-org'), { target: { value: '' } });
    await waitFor(() => expect(String(reads('usage').at(-1)![0])).not.toContain('orgId='));
    expect(reads('usage').at(-1)![1]).toMatchObject({ skipOrgIdInjection: true });

    fireEvent.click(screen.getByTestId('ai-office-usage-export'));
    await waitFor(() => expect(reads('usage.csv')).toHaveLength(1));
    expect(reads('usage.csv')[0]![1]).toMatchObject({ skipOrgIdInjection: true });
  });

  it('follows the header to another organization and ignores the late answer of the one before', async () => {
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    let releaseLate = () => {};
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith('/client-ai/admin/usage?') && String(input).includes(`orgId=${ORG_ID}`)) {
        const held = new Promise<void>((resolve) => { releaseLate = resolve; });
        return { ...makeJsonResponse({}), json: async () => { await held; return { rows: [], data: [] }; } } as Response;
      }
      return answer(input, init);
    });
    org.currentOrgId = ORG_ID;
    const { rerender } = render(<UsageTab />);
    await waitFor(() => expect(reads('usage')).not.toHaveLength(0));
    org.currentOrgId = 'org-b';
    rerender(<UsageTab />);
    await waitFor(() => expect(String(reads('usage').at(-1)![0])).toContain('orgId=org-b'));
    expect(await screen.findByText('Contoso Accounting', { selector: 'td, td *' })).toBeInTheDocument();
    await act(async () => { releaseLate(); });
    expect(screen.getByText('Contoso Accounting', { selector: 'td, td *' })).toBeInTheDocument();
  });
});
