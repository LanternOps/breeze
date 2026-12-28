import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PsaConnectionsPage from './PsaConnectionsPage';
import { fetchWithAuth } from '../../stores/auth';

// `useAuthStore` is a zustand selector hook; the page reads only
// `user.canManagePartnerWide` from it (epic #2135 ownerScope gate).
const authUser: { canManagePartnerWide?: boolean } = {};
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  resolveApiOrigin: vi.fn(() => 'https://us.2breeze.app'),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: authUser }),
}));

// Default: org scope, so the ownerScope selector stays hidden and every
// pre-existing assertion in this file describes an org-owned connection.
const jwtClaims: { scope?: string; partnerId?: string | null } = { scope: 'organization', partnerId: null };
vi.mock('@/lib/authScope', () => ({
  getJwtClaims: () => jwtClaims,
}));

// The page reads its create-time ownerScope default from the shared hook
// (review finding 4) rather than hard-coding 'partner'.
const ownerScopeState: { isPartnerScope: boolean; defaultOwnerScope: 'organization' | 'partner' } = {
  isPartnerScope: false,
  defaultOwnerScope: 'organization',
};
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ownerScopeState,
}));

// Org picker source for the "This organization only" branch (finding 6).
const orgStoreState: { organizations: Array<{ id: string; name: string }>; currentOrgId: string | null } = {
  organizations: [],
  currentOrgId: null,
};
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector(orgStoreState),
}));

// The card has its own suite; here we only assert when the page mounts it.
vi.mock('./PsaAlertTicketingCard', () => ({
  default: ({ connectionId }: { connectionId: string }) => (
    <div data-testid={`alert-ticketing-card-${connectionId}`} />
  ),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

type RecordedRequest = { url: string; method: string; body: unknown };

/**
 * Routes fetchWithAuth calls by URL+method and records mutation payloads so
 * the tests can assert the exact wire shape (the nested credentials/settings
 * contract with serializeConnection in apps/api/src/routes/psa.ts).
 */
function installFetchRouter(routes: Record<string, unknown>, recorded: RecordedRequest[]) {
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (method !== 'GET') {
      recorded.push({ url, method, body });
    }
    const key = `${method} ${url}`;
    if (key in routes) {
      return makeResponse(routes[key]);
    }
    if (url.startsWith('/psa/tickets')) {
      return makeResponse({ data: [], pagination: { total: 0 } });
    }
    throw new Error(`Unexpected fetchWithAuth call: ${key}`);
  });
}

/**
 * Fill the Jira create form with one synchronous `change` per field instead of
 * ~70 awaited `userEvent.type` keystrokes. Every keystroke yields to the event loop,
 * so on a loaded CI runner the typing alone can exhaust the 5 s test timeout (#11350);
 * the controlled inputs only read the resulting value either way.
 */
function fillJiraForm(name: string) {
  const fill = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
  fill(screen.getByLabelText(/connection name/i), name);
  fill(screen.getByLabelText(/instance url/i), 'https://acme.atlassian.net');
  fill(screen.getByLabelText(/username or email/i), 'admin@acme.com');
  fill(screen.getByLabelText(/api token/i), 'tok-123');
}

describe('PsaConnectionsPage alert tickets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the connection list up with a ledger ticket row and names its provider from the connection', async () => {
    installFetchRouter(
      {
        'GET /psa/connections': {
          data: [{ id: 'c-1', provider: 'connectwise', name: 'CW Prod', status: 'active' }],
        },
        'GET /psa/tickets?page=1&limit=25&includeCounts=true': {
          pagination: { total: 1 },
          data: [{
            id: 'm-1',
            psaId: 'c-1',
            title: 'Ticket 8841',
            status: null,
            syncedAt: '2026-11-02T10:00:00.000Z',
            connectionId: 'c-1',
            alertId: 'alert-1',
            createState: 'created',
            externalTicketNumber: 'CW-8841',
            externalTicketUrl: 'https://psa.example/tickets/8841',
            raw: { externalTicketId: '8841' },
          }],
        },
      },
      []
    );

    render(<PsaConnectionsPage />);

    const ticketLink = await screen.findByRole('link', { name: 'CW-8841' });
    expect(screen.getByText('CW Prod')).toBeInTheDocument();
    expect(within(ticketLink.closest('tr') as HTMLElement).getByText('ConnectWise')).toBeInTheDocument();
  });

  it('says that the tickets could not be read, not that there are none, and reads them again on Retry', async () => {
    installFetchRouter({ 'GET /psa/connections': { data: [{ id: 'c-1', provider: 'connectwise', name: 'CW Prod', status: 'active' }] } }, []);
    const base = fetchWithAuthMock.getMockImplementation() as typeof fetchWithAuth;
    let fail = true;
    fetchWithAuthMock.mockImplementation(async (url, init) =>
      fail && String(url).startsWith('/psa/tickets') ? makeResponse({ error: 'boom' }, false, 500) : base(url, init));

    render(<PsaConnectionsPage />);

    const retry = await screen.findByTestId('psa-tickets-error-retry');
    expect(screen.getByText('CW Prod')).toBeInTheDocument();
    expect(screen.queryByText('No PSA tickets')).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByText('No PSA tickets')).toBeInTheDocument();
  });

  it.each([
    ['partner', /stops new alert tickets.*after resume/i],
    ['organization', /create no alert tickets, so pause stops nothing/i],
  ])('says what Pause stops for a connection of the %s', async (ownerScope, text) => {
    installFetchRouter({ 'GET /psa/connections': { data: [{ id: 'c-1', provider: 'connectwise', name: 'CW Prod', status: 'active', ownerScope }] } }, []);
    render(<PsaConnectionsPage />);
    expect(await screen.findByTestId('psa-pause-help')).toHaveTextContent(text);
  });

  it('a test that passes but leaves alert tickets paused says so', async () => {
    installFetchRouter({
      'GET /psa/connections': { data: [{ id: 'c1', provider: 'jira', name: 'Primary', status: 'active' }] },
      'GET /psa/connections/c1': { data: { id: 'c1', provider: 'jira', name: 'Primary', status: 'active', settings: {}, credentials: {}, hasCredentials: true, credentialFields: {} } },
      'POST /psa/connections/c1/test': { success: true, message: 'Credentials verified', warning: 'not resumed' },
    }, []);
    render(<PsaConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^edit$/i }));
    fireEvent.click(await screen.findByTestId('psa-test-connection'));
    expect(await screen.findByTestId('psa-test-warning')).toHaveTextContent(/alert tickets are still paused/i);
  });
});

describe('PsaConnectionsPage round-trip contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('create POSTs nested {provider, name, credentials, settings} and omits empty credential fields', async () => {
    const recorded: RecordedRequest[] = [];
    installFetchRouter(
      {
        'GET /psa/connections': { data: [] },
        'POST /psa/connections': { id: 'c-new', provider: 'jira', name: 'Jira Prod', status: 'active' },
      },
      recorded
    );

    const user = userEvent.setup();
    render(<PsaConnectionsPage />);

    await user.click(await screen.findByRole('button', { name: /add connection/i }));

    fillJiraForm('Jira Prod');

    await user.click(screen.getByRole('button', { name: /create connection/i }));

    await waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
    const request = recorded[0]!;
    expect(request.url).toBe('/psa/connections');
    expect(request.method).toBe('POST');
    expect(request.body).toEqual({
      provider: 'jira',
      name: 'Jira Prod',
      credentials: {
        baseUrl: 'https://acme.atlassian.net',
        username: 'admin@acme.com',
        apiToken: 'tok-123',
      },
      // #9947: ticket sync is not implemented, so the form must not post the
      // hidden sync defaults (syncEnabled/interval/direction/onClose/notes).
      settings: {},
    });
    // Flat form fields must NOT leak to the top level, and empty secrets must
    // not appear as empty-string credential keys.
    const body = request.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('baseUrl');
    expect(body).not.toHaveProperty('password');
    expect(body.credentials).not.toHaveProperty('password');
    expect(body.credentials).not.toHaveProperty('clientSecret');
  });

  it('edit prefills from nested settings/credentials and PATCHes without untouched secrets', async () => {
    const recorded: RecordedRequest[] = [];
    installFetchRouter(
      {
        'GET /psa/connections': {
          data: [{ id: 'c1', provider: 'jira', name: 'Primary', status: 'active' }],
        },
        'GET /psa/connections/c1': {
          data: {
            id: 'c1',
            provider: 'jira',
            name: 'Primary',
            status: 'active',
            settings: {
              defaultQueue: 'OPS',
              syncEnabled: false,
              syncInterval: '6h',
              syncDirection: 'outbound',
              syncOnClose: false,
              includeNotes: false,
            },
            credentials: {
              baseUrl: 'https://acme.atlassian.net',
              username: 'admin@acme.com',
            },
            hasCredentials: true,
            credentialFields: { password: false, apiToken: true, clientSecret: false },
          },
        },
        'PATCH /psa/connections/c1': { id: 'c1', provider: 'jira', name: 'Renamed', status: 'active' },
      },
      recorded
    );

    const user = userEvent.setup();
    render(<PsaConnectionsPage />);

    await user.click(await screen.findByRole('button', { name: /^edit$/i }));

    // Prefill comes from the nested server response, not flat fields.
    const nameInput = await screen.findByLabelText(/connection name/i);
    await waitFor(() => expect(nameInput).toHaveValue('Primary'));
    expect(screen.getByLabelText(/instance url/i)).toHaveValue('https://acme.atlassian.net');
    expect(screen.getByLabelText(/username or email/i)).toHaveValue('admin@acme.com');
    expect(screen.getByLabelText(/default project or queue/i)).toHaveValue('OPS');
    // Set-but-hidden secret: empty value, masked placeholder.
    const apiTokenInput = screen.getByLabelText(/api token/i);
    expect(apiTokenInput).toHaveValue('');
    expect(apiTokenInput).toHaveAttribute('placeholder', '********');

    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
    const request = recorded[0]!;
    expect(request.url).toBe('/psa/connections/c1');
    expect(request.method).toBe('PATCH');
    expect(request.body).toEqual({
      name: 'Renamed',
      credentials: {
        baseUrl: 'https://acme.atlassian.net',
        username: 'admin@acme.com',
      },
      // #9947: stored sync keys are neither echoed back nor overwritten — the
      // server-side PATCH merge keeps whatever is already stored.
      settings: {
        defaultQueue: 'OPS',
      },
    });
    // PATCH must not send provider, and untouched secrets must be omitted so
    // the server-side merge keeps the stored values.
    const body = request.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('provider');
    expect(body.credentials).not.toHaveProperty('apiToken');
    expect(body.credentials).not.toHaveProperty('password');
    expect(body.credentials).not.toHaveProperty('clientSecret');
  });

  it('renders the ConnectWise-specific credential fields and nests them in the payload', async () => {
    // The form used to offer one generic credential set for every provider, so
    // a ConnectWise connection could not supply companyId/publicKey/privateKey
    // at all and every Test came back 400.
    const recorded: RecordedRequest[] = [];
    installFetchRouter(
      {
        'GET /psa/connections': { data: [] },
        'POST /psa/connections': { id: 'c-cw', provider: 'connectwise', name: 'CW', status: 'active' },
      },
      recorded
    );

    const user = userEvent.setup();
    render(<PsaConnectionsPage />);

    await user.click(await screen.findByRole('button', { name: /add connection/i }));
    await user.selectOptions(screen.getByLabelText(/provider/i), 'connectwise');

    // Jira-only fields are gone; ConnectWise's real keys are present.
    expect(screen.queryByTestId('psa-credential-personalAccessToken')).toBeNull();
    await user.type(screen.getByLabelText(/connection name/i), 'CW');
    await user.type(screen.getByLabelText(/instance url/i), 'https://api-na.myconnectwise.net');
    await user.type(screen.getByTestId('psa-credential-companyId'), 'acme');
    await user.type(screen.getByTestId('psa-credential-publicKey'), 'pub-1');
    await user.type(screen.getByTestId('psa-credential-privateKey'), 'priv-1');

    await user.click(screen.getByRole('button', { name: /create connection/i }));

    await waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
    const body = recorded[0]!.body as { provider: string; credentials: Record<string, string> };
    expect(body.provider).toBe('connectwise');
    expect(body.credentials).toEqual({
      baseUrl: 'https://api-na.myconnectwise.net',
      companyId: 'acme',
      publicKey: 'pub-1',
      privateKey: 'priv-1',
    });
  });

  it('disables Test while credential edits are unsaved', async () => {
    // Test posts to the server, which tests the STORED credentials — a green
    // result would otherwise vouch for credentials about to be overwritten.
    installFetchRouter(
      {
        'GET /psa/connections': {
          data: [{ id: 'c1', provider: 'jira', name: 'Primary', status: 'active' }],
        },
        'GET /psa/connections/c1': {
          data: {
            id: 'c1',
            provider: 'jira',
            name: 'Primary',
            status: 'active',
            settings: {},
            credentials: { baseUrl: 'https://acme.atlassian.net', username: 'admin@acme.com' },
            hasCredentials: true,
            credentialFields: { apiToken: true },
          },
        },
      },
      []
    );

    const user = userEvent.setup();
    render(<PsaConnectionsPage />);

    await user.click(await screen.findByRole('button', { name: /^edit$/i }));

    const testButton = await screen.findByTestId('psa-test-connection');
    expect(testButton).toBeEnabled();
    expect(screen.queryByTestId('psa-test-dirty-hint')).toBeNull();

    // Dialog autofocus runs on the next animation frame; let it finish before
    // typing so it cannot move focus away from the token mid-keystroke.
    await waitFor(() => expect(screen.getByLabelText(/connection name/i)).toHaveFocus());
    await user.type(screen.getByTestId('psa-credential-apiToken'), 'rotated-token');
    expect(screen.getByTestId('psa-credential-apiToken')).toHaveValue('rotated-token');

    await waitFor(() => expect(testButton).toBeDisabled());
    expect(screen.getByTestId('psa-test-dirty-hint')).toBeInTheDocument();
  });

  // ---- Dual ownership: org XOR partner (epic #2135) ----

  describe('ownerScope selector and All orgs badge', () => {
    afterEach(() => {
      // Restore the org-scope default the rest of the file assumes.
      jwtClaims.scope = 'organization';
      jwtClaims.partnerId = null;
      delete authUser.canManagePartnerWide;
      ownerScopeState.isPartnerScope = false;
      ownerScopeState.defaultOwnerScope = 'organization';
      orgStoreState.organizations = [];
      orgStoreState.currentOrgId = null;
    });

    function asPartnerAdmin() {
      jwtClaims.scope = 'partner';
      jwtClaims.partnerId = 'p-1';
      authUser.canManagePartnerWide = true;
      ownerScopeState.isPartnerScope = true;
      ownerScopeState.defaultOwnerScope = 'partner';
    }

    it('renders the "All orgs" badge only for a partner-owned connection', async () => {
      installFetchRouter(
        {
          'GET /psa/connections': {
            data: [
              { id: 'c1', provider: 'jira', name: 'MSP Jira', status: 'active', ownerScope: 'partner' },
              { id: 'c2', provider: 'zendesk', name: 'Customer Zendesk', status: 'active', ownerScope: 'organization' },
            ],
          },
        },
        []
      );

      render(<PsaConnectionsPage />);

      await screen.findByText('MSP Jira');
      expect(screen.getAllByTestId('partner-wide-badge')).toHaveLength(1);
    });

    it('hides the ownerScope selector for an org-scope user', async () => {
      installFetchRouter({ 'GET /psa/connections': { data: [] } }, []);

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      expect(screen.queryByTestId('psa-connection-owner')).toBeNull();
    });

    it('shows the selector defaulted to partner-wide and POSTs ownerScope:partner', async () => {
      asPartnerAdmin();
      const recorded: RecordedRequest[] = [];
      installFetchRouter(
        {
          'GET /psa/connections': { data: [] },
          'POST /psa/connections': { id: 'c-new', provider: 'jira', name: 'MSP Jira', status: 'active', ownerScope: 'partner' },
        },
        recorded
      );

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      expect(screen.getByTestId('psa-connection-owner')).toBeInTheDocument();
      // Partner-wide is the default for a new connection.
      expect(screen.getByTestId('psa-connection-owner-partner')).toBeChecked();
      expect(screen.getByTestId('psa-connection-owner-org')).not.toBeChecked();

      fillJiraForm('MSP Jira');
      await user.click(screen.getByRole('button', { name: /create connection/i }));

      await waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
      expect((recorded[0]!.body as Record<string, unknown>).ownerScope).toBe('partner');
    });

    it('POSTs ownerScope:organization when the org radio is chosen', async () => {
      asPartnerAdmin();
      const recorded: RecordedRequest[] = [];
      installFetchRouter(
        {
          'GET /psa/connections': { data: [] },
          'POST /psa/connections': { id: 'c-new', provider: 'jira', name: 'Cust Jira', status: 'active', ownerScope: 'organization' },
        },
        recorded
      );

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      await user.click(screen.getByTestId('psa-connection-owner-org'));
      fillJiraForm('Cust Jira');
      await user.click(screen.getByRole('button', { name: /create connection/i }));

      await waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
      expect((recorded[0]!.body as Record<string, unknown>).ownerScope).toBe('organization');
    });

    it('takes its create default from useDefaultOwnerScope, not a literal', async () => {
      // Review finding 4: with a concrete org selected the shared hook returns
      // 'organization', and this form must follow it rather than always
      // pre-selecting partner-wide.
      asPartnerAdmin();
      ownerScopeState.defaultOwnerScope = 'organization';
      orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
      orgStoreState.currentOrgId = 'org-1';
      installFetchRouter({ 'GET /psa/connections': { data: [] } }, []);

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      expect(screen.getByTestId('psa-connection-owner-org')).toBeChecked();
      expect(screen.getByTestId('psa-connection-owner-partner')).not.toBeChecked();
    });

    it('MULTI-ORG CREATE: sends orgId with the org-owned branch so the API does not 400', async () => {
      // Review finding 6: the "This organization only" radio previously sent no
      // orgId, so create failed for any partner with 2+ orgs.
      asPartnerAdmin();
      orgStoreState.organizations = [
        { id: 'org-1', name: 'Acme' },
        { id: 'org-2', name: 'Globex' },
      ];
      orgStoreState.currentOrgId = 'org-1';
      const recorded: RecordedRequest[] = [];
      installFetchRouter(
        {
          'GET /psa/connections': { data: [] },
          'POST /psa/connections': { id: 'c-new', provider: 'jira', name: 'Globex Jira', status: 'active', ownerScope: 'organization' },
        },
        recorded
      );

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      await user.click(screen.getByTestId('psa-connection-owner-org'));
      // The picker only appears on the org-owned branch.
      const picker = await screen.findByTestId('psa-connection-owner-org-select');
      await user.selectOptions(picker, 'org-2');

      fillJiraForm('Globex Jira');
      await user.click(screen.getByRole('button', { name: /create connection/i }));

      await waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
      const body = recorded[0]!.body as Record<string, unknown>;
      expect(body.ownerScope).toBe('organization');
      expect(body.orgId).toBe('org-2');
    });

    it('hides the org picker on the partner-wide branch', async () => {
      asPartnerAdmin();
      orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
      installFetchRouter({ 'GET /psa/connections': { data: [] } }, []);

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      expect(screen.getByTestId('psa-connection-owner-partner')).toBeChecked();
      expect(screen.queryByTestId('psa-connection-owner-org-select')).toBeNull();
    });

    it('ROW ACTIONS: disables edit/pause/delete on a partner-wide row the user cannot manage', async () => {
      // Review finding 7: these used to render enabled and the click landed on
      // the server's new 403 as an error toast.
      jwtClaims.scope = 'partner';
      jwtClaims.partnerId = 'p-1';
      authUser.canManagePartnerWide = false;
      ownerScopeState.isPartnerScope = true;
      installFetchRouter(
        {
          'GET /psa/connections': {
            data: [{ id: 'c1', provider: 'jira', name: 'MSP Jira', status: 'active', ownerScope: 'partner' }],
          },
        },
        []
      );

      render(<PsaConnectionsPage />);

      await screen.findByText('MSP Jira');
      expect(screen.getByTestId('psa-connection-edit')).toBeDisabled();
      expect(screen.getByTestId('psa-connection-toggle')).toBeDisabled();
      expect(screen.getByTestId('psa-connection-delete')).toBeDisabled();
    });

    it('leaves row actions enabled on an ORG-owned row for the same restricted user', async () => {
      jwtClaims.scope = 'partner';
      jwtClaims.partnerId = 'p-1';
      authUser.canManagePartnerWide = false;
      ownerScopeState.isPartnerScope = true;
      installFetchRouter(
        {
          'GET /psa/connections': {
            data: [{ id: 'c2', provider: 'zendesk', name: 'Customer Zendesk', status: 'active', ownerScope: 'organization' }],
          },
        },
        []
      );

      render(<PsaConnectionsPage />);

      await screen.findByText('Customer Zendesk');
      expect(screen.getByTestId('psa-connection-edit')).toBeEnabled();
      expect(screen.getByTestId('psa-connection-delete')).toBeEnabled();
    });

    it('leaves row actions enabled on a partner-wide row for a FULL partner admin', async () => {
      asPartnerAdmin();
      installFetchRouter(
        {
          'GET /psa/connections': {
            data: [{ id: 'c1', provider: 'jira', name: 'MSP Jira', status: 'active', ownerScope: 'partner' }],
          },
        },
        []
      );

      render(<PsaConnectionsPage />);

      await screen.findByText('MSP Jira');
      expect(screen.getByTestId('psa-connection-edit')).toBeEnabled();
      expect(screen.getByTestId('psa-connection-delete')).toBeEnabled();
    });

    it('hides the selector for a partner user without the partner-wide capability', async () => {
      jwtClaims.scope = 'partner';
      jwtClaims.partnerId = 'p-1';
      authUser.canManagePartnerWide = false;
      ownerScopeState.isPartnerScope = true;
      ownerScopeState.defaultOwnerScope = 'partner';
      installFetchRouter({ 'GET /psa/connections': { data: [] } }, []);

      const user = userEvent.setup();
      render(<PsaConnectionsPage />);
      await user.click(await screen.findByRole('button', { name: /add connection/i }));

      expect(screen.queryByTestId('psa-connection-owner')).toBeNull();
    });
  });

  it('no longer offers a "Sync now" action (sync endpoint is an honest 501)', async () => {
    installFetchRouter(
      {
        'GET /psa/connections': {
          data: [{ id: 'c1', provider: 'jira', name: 'Primary', status: 'active' }],
        },
      },
      []
    );

    render(<PsaConnectionsPage />);

    await screen.findByRole('button', { name: /^edit$/i });
    expect(screen.queryByRole('button', { name: /sync now/i })).toBeNull();
  });
  it('does not promise ticket sync in the page copy or the connection form (#9655)', async () => {
    const user = userEvent.setup();
    installFetchRouter({ 'GET /psa/connections': { data: [] } }, []);

    render(<PsaConnectionsPage />);

    expect(await screen.findByText(/import companies as organizations/i)).toBeTruthy();
    expect(screen.queryByText(/sync tickets/i)).toBeNull();
    expect(screen.queryByText(/start syncing tickets/i)).toBeNull();

    await user.click(await screen.findByRole('button', { name: /add connection/i }));
    expect(screen.queryByLabelText(/enable sync/i)).toBeNull();
    expect(screen.queryByLabelText(/sync interval/i)).toBeNull();
    expect(screen.queryByLabelText(/sync direction/i)).toBeNull();
    expect(screen.queryByTestId('psa-ticket-sync-unavailable')).toBeNull();
    expect(screen.queryByRole('heading', { name: /ticket sync/i })).toBeNull();
  });

  it('titles the ticket card for what it shows, not as synced tickets (#9947)', async () => {
    installFetchRouter({ 'GET /psa/connections': { data: [] } }, []);

    render(<PsaConnectionsPage />);

    expect(await screen.findByRole('heading', { name: /^alert tickets$/i })).toBeTruthy();
    expect(screen.queryByText(/synced tickets/i)).toBeNull();
  });
});

describe('PsaConnectionsPage alert ticketing card mount', () => {
  afterEach(() => {
    ownerScopeState.isPartnerScope = false;
  });

  const connections = [
    { id: 'cw-partner', provider: 'connectwise', name: 'MSP CW', status: 'active', ownerScope: 'partner' },
    { id: 'cw-org', provider: 'connectwise', name: 'Org CW', status: 'active', ownerScope: 'organization' },
    { id: 'jira-partner', provider: 'jira', name: 'MSP Jira', status: 'active', ownerScope: 'partner' },
  ];

  it('mounts only for a partner-owned, capable provider in a partner session', async () => {
    ownerScopeState.isPartnerScope = true;
    installFetchRouter({ 'GET /psa/connections': { data: connections } }, []);
    render(<PsaConnectionsPage />);
    await screen.findByText('MSP Jira');
    expect(screen.getByTestId('alert-ticketing-card-cw-partner')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-ticketing-card-cw-org')).toBeNull();
    expect(screen.queryByTestId('alert-ticketing-card-jira-partner')).toBeNull();
  });

  it('does not mount in an org-scope session', async () => {
    ownerScopeState.isPartnerScope = false;
    installFetchRouter({ 'GET /psa/connections': { data: connections } }, []);
    render(<PsaConnectionsPage />);
    await screen.findByText('MSP Jira');
    expect(screen.queryByTestId('alert-ticketing-card-cw-partner')).toBeNull();
  });
});
