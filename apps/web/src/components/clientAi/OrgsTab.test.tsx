import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import OrgsTab from './OrgsTab';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_A = '0c0c0c0c-1111-4222-8333-444455556666'; // not provisioned (with suggestion)
const ORG_B = '1d1d1d1d-1111-4222-8333-444455556666'; // consent pending
const ORG_C = '2e2e2e2e-1111-4222-8333-444455556666'; // active
const TID = '6f4f4f4f-1111-4222-8333-444455556666';

const baseRow = {
  mapped: false,
  entraTenantId: null as string | null,
  suggestedEntraTenantId: null as string | null,
  consentStatus: 'unknown' as 'unknown' | 'pending' | 'granted',
  policyEnabled: false,
  currentMonthCostCents: 0,
  currentMonthMessages: 0,
};

const ROWS = [
  { ...baseRow, orgId: ORG_A, orgName: 'Unprovisioned Org', suggestedEntraTenantId: TID },
  { ...baseRow, orgId: ORG_B, orgName: 'Pending Org', mapped: true, entraTenantId: TID, consentStatus: 'pending' as const },
  {
    ...baseRow,
    orgId: ORG_C,
    orgName: 'Active Org',
    mapped: true,
    entraTenantId: TID,
    consentStatus: 'granted' as const,
    policyEnabled: true,
    currentMonthCostCents: 1234,
    currentMonthMessages: 87,
  },
];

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
      return makeJsonResponse({ data: ROWS });
    }
    if (url === `/client-ai/admin/orgs/${ORG_A}/tenant-mapping` && init?.method === 'PUT') {
      return makeJsonResponse({
        mapping: { id: 'm1', orgId: ORG_A, entraTenantId: TID, createdAt: '', updatedAt: '' },
      });
    }
    if (url === `/client-ai/admin/orgs/${ORG_A}/consent-url` && !init?.method) {
      return makeJsonResponse({
        url: `https://login.microsoftonline.com/${TID}/adminconsent?client_id=x`,
        tenantSegment: TID,
        redirectUri: 'https://breeze.example/api/v1/client-ai/consent/callback',
      });
    }
    if (url === `/client-ai/admin/orgs/${ORG_C}/tenant-mapping` && init?.method === 'DELETE') {
      return makeJsonResponse({ mapping: null });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 500);
  });
}

const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { permissions: grants.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })) } as never,
  tokens: { accessToken: 'token' } as never,
  preferencesUnread: false,
});

describe('OrgsTab', () => {
  const onOpenPolicy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/ai-for-office#orgs');
    signIn('*:*');
  });

  it('renders the three onboarding status chips', async () => {
    mockApi();
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    expect(within(await tableRow('Unprovisioned Org')).getByTestId('ai-office-status-unprovisioned')).toBeInTheDocument();
    expect(within(await tableRow('Pending Org')).getByTestId('ai-office-status-pending')).toBeInTheDocument();
    const active = within(await tableRow('Active Org'));
    expect(active.getByTestId('ai-office-status-active')).toBeInTheDocument();
    expect(active.getByText('$12.34')).toBeInTheDocument(); // 1234 cents MTD
  });

  it('does not call an organization active where consent was given but AI is off', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [{ ...ROWS[2], policyEnabled: false }] }));
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    expect(within(await tableRow('Active Org')).getByTestId('ai-office-status-consented')).toHaveTextContent('Consent granted, AI off');
    expect(screen.queryByText('Active')).toBeNull();
  });

  it('wizard step 1 pre-fills the suggested tenant and PUTs the exact mapping payload', async () => {
    mockApi();
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);

    fireEvent.click(rowAction(await tableRow('Unprovisioned Org'), 'Set up'));
    const input = (await screen.findByTestId('ai-office-wizard-tenant-input')) as HTMLInputElement;
    expect(input.value).toBe(TID); // pre-filled from suggestedEntraTenantId (M365 reuse audit)

    fireEvent.click(screen.getByTestId('ai-office-wizard-save-mapping'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true)
    );
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(String(putCall![0])).toBe(`/client-ai/admin/orgs/${ORG_A}/tenant-mapping`);
    expect(JSON.parse(String(putCall![1]!.body))).toEqual({ entraTenantId: TID });

    // Advances to step 2 and loads the consent URL
    await waitFor(() => expect(screen.getByTestId('ai-office-wizard-step-2')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('ai-office-consent-url')).toBeInTheDocument());
  });

  it('the last step shows the files of the four programs, also to who may only read', async () => {
    mockApi();
    const other = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === '/client-ai/admin/addin-manifests'
      ? makeJsonResponse({ data: ['excel', 'word', 'powerpoint', 'outlook'].map((app) => ({ app, url: `https://${app}.example.com/manifest.xml` })) })
      : other(input, init)));
    signIn('organizations:read');
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    fireEvent.click(rowAction(await tableRow('Active Org'), 'Manage'));
    const step = within(await screen.findByTestId('ai-office-wizard-step-4'));
    expect(await step.findAllByRole('button', { name: /^Copy / })).toHaveLength(4);
    expect(step.getByText('https://outlook.example.com/manifest.xml')).toBeInTheDocument();
    expect(step.getByText(/Provide link to manifest file/)).toBeInTheDocument();
    // Longer than a small screen: the window itself scrolls, so that its buttons can be reached.
    expect(screen.getByRole('dialog')).toHaveClass('overflow-y-auto');
  });

  it('unmap requires confirmation and DELETEs the mapping', async () => {
    mockApi();
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);

    fireEvent.click(rowAction(await tableRow('Active Org'), 'Unmap'));
    fireEvent.click(await screen.findByTestId('ai-office-unmap-confirm'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true)
    );
    const delCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(String(delCall![0])).toBe(`/client-ai/admin/orgs/${ORG_C}/tenant-mapping`);
  });

  it('shows the not-enabled notice when the admin group is dark-gated (404)', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Breeze AI for Office is not enabled' }, false, 404));
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    await waitFor(() => expect(screen.getByTestId('ai-office-not-enabled')).toBeInTheDocument());
    // An older server sends no code: the page says what it always said.
    expect(screen.getByTestId('ai-office-not-enabled')).toHaveTextContent('CLIENT_AI_ENTRA_CLIENT_ID');
  });

  it.each([
    ['client_ai_partner_not_enabled', 'Breeze AI for Office is turned off for your partner.', false],
    ['client_ai_not_configured', 'Breeze AI for Office is not enabled on this instance.', true],
  ])('says which switch is off (%s)', async (code, title, namesTheSetting) => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Breeze AI for Office is not enabled', code }, false, 404));
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    const notice = await screen.findByTestId('ai-office-not-enabled');
    expect(notice).toHaveTextContent(title);
    expect(notice.textContent!.includes('CLIENT_AI_ENTRA_CLIENT_ID')).toBe(namesTheSetting);
  });

  it('a 404 of another kind is no switch: an older server does not know the address', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Not Found' }, false, 404));
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-office-not-enabled')).toBeNull();
  });

  it('a failure of the server is no switch: it offers another try', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'x' }, false, 500));
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    const retry = await screen.findByRole('button', { name: /try again|retry/i });
    expect(screen.queryByTestId('ai-office-not-enabled')).toBeNull();
    mockApi();
    fireEvent.click(retry);
    expect(await tableRow('Active Org')).toBeInTheDocument();
  });

  it('lets the steps of the set-up wrap on a phone, each in one line', async () => {
    mockApi();
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    fireEvent.click(rowAction(await tableRow('Unprovisioned Org'), 'Set up'));
    const steps = await screen.findByTestId('ai-office-wizard-steps');
    expect(steps).toHaveClass('flex-wrap');
    for (const name of ['Tenant', 'Consent', 'Enable', 'Deploy']) {
      expect(within(steps).getByText(new RegExp(name))).toHaveClass('whitespace-nowrap');
    }
  });

  it('Edit policy hands the orgId to onOpenPolicy', async () => {
    mockApi();
    render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
    fireEvent.click(rowAction(await tableRow('Active Org'), 'Edit policy'));
    await waitFor(() => expect(onOpenPolicy).toHaveBeenCalledWith(ORG_C));
  });

  describe('as a shared list', () => {
    const names = async () => {
      const rows = (await screen.findAllByRole('link', { name: / Org$/ })).map((link) => link.closest('tr')).filter((tr) => tr !== null);
      return rows.map((tr) => within(tr).getByRole('link', { name: / Org$/ }).textContent);
    };

    it('opens the organization by its name', async () => {
      mockApi();
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      expect(within(await tableRow('Active Org')).getByRole('link', { name: 'Active Org' })).toHaveAttribute('href', `/organizations/${ORG_C}`);
    });

    it('to who may only read, it shows the consent link and the deployment, and offers nothing that changes an organization', async () => {
      mockApi();
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (
        String(input) === `/client-ai/admin/orgs/${ORG_B}/consent-url` ? makeJsonResponse({ url: 'https://consent.example/b' }) : answer(input, init)
      ));
      signIn('organizations:read');
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      expect(rowOffers(await tableRow('Unprovisioned Org'))).toEqual(['View policy']);
      expect(rowOffers(await tableRow('Active Org'))).toEqual(['Manage', 'View policy']);
      fireEvent.click(rowAction(await tableRow('Pending Org'), 'Manage'));
      expect(await screen.findByTestId('ai-office-consent-url')).toHaveTextContent('https://consent.example/b');
      fireEvent.click(screen.getByTestId('ai-office-wizard-consent-done'));
      expect(await screen.findByTestId('ai-office-wizard-step-4')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('ai-office-wizard-done'));
      fireEvent.click(rowAction(await tableRow('Active Org'), 'Manage'));
      expect(await screen.findByTestId('ai-office-wizard-step-4')).toBeInTheDocument();
    });

    it('says that the result of Unmap is not known when no answer came, and reads the list again', async () => {
      mockApi();
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (init?.method === 'DELETE') throw new TypeError('connection lost');
        return answer(input, init);
      });
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      fireEvent.click(rowAction(await tableRow('Active Org'), 'Unmap'));
      fireEvent.click(await screen.findByTestId('ai-office-unmap-confirm'));
      await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/client-ai/admin/orgs')).toHaveLength(2));
      expect(showToast.mock.calls.map(([toast]) => toast.type)).toEqual(['warning']);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('sorts the costs as amounts and searches the names, and keeps both beside the tab in the address', async () => {
      mockApi();
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      expect(await names()).toEqual(['Unprovisioned Org', 'Pending Org', 'Active Org']);
      fireEvent.click(screen.getByRole('button', { name: /^Sort by Cost/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Sort by Cost/ }));
      expect((await names())[0]).toBe('Active Org');
      expect(window.location.hash).toBe('#orgs&orgs.sort=cost.desc');
      fireEvent.change(screen.getByTestId('ai-office-orgs-filter-search'), { target: { value: 'pend' } });
      expect(await names()).toEqual(['Pending Org']);
      expect(window.location.hash).toContain('orgs.q=pend');
    });

    it('keeps the open set-up and its typed tenant while the list is read again', async () => {
      let finish: () => void = () => {};
      mockApi();
      const answer = fetchMock.getMockImplementation()!;
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      fireEvent.click(rowAction(await tableRow('Unprovisioned Org'), 'Set up'));
      await screen.findByTestId('ai-office-wizard-tenant-input');
      let reads = 0;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/client-ai/admin/orgs') { reads += 1; await new Promise<void>((r) => { finish = r; }); }
        return answer(input, init);
      });
      fireEvent.click(screen.getByTestId('ai-office-wizard-save-mapping'));
      await waitFor(() => expect(reads).toBe(1));
      expect(await screen.findByTestId('ai-office-wizard-step-2')).toBeInTheDocument();
      await act(async () => finish());
      expect(screen.getByTestId('ai-office-wizard-step-2')).toBeInTheDocument();
    });

    it('asks before Escape drops a typed tenant', async () => {
      mockApi();
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      fireEvent.click(rowAction(await tableRow('Unprovisioned Org'), 'Set up'));
      fireEvent.change(await screen.findByTestId('ai-office-wizard-tenant-input'), { target: { value: 'half-typed' } });
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('ai-office-wizard-tenant-input')).toHaveValue('half-typed');
    });

    it('keeps the rows when reading again fails after an action, and says so', async () => {
      mockApi();
      const answer = fetchMock.getMockImplementation()!;
      render(<OrgsTab onOpenPolicy={onOpenPolicy} />);
      fireEvent.click(rowAction(await tableRow('Active Org'), 'Unmap'));
      fetchMock.mockImplementation(async (input, init) => (
        String(input) === '/client-ai/admin/orgs' ? makeJsonResponse({}, false, 500) : answer(input, init)
      ));
      fireEvent.click(await screen.findByTestId('ai-office-unmap-confirm'));
      expect(await screen.findByTestId('ai-office-orgs-stale')).toHaveTextContent('could not be refreshed');
      expect(await names()).toHaveLength(3);
    });
  });
});
