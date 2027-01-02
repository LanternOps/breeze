import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(), runAction: vi.fn(), handleActionError: vi.fn(),
  currentUserId: '' as string,
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: mocks.currentUserId } }),
}));
vi.mock('../../lib/runAction', () => ({ runAction: mocks.runAction, handleActionError: mocks.handleActionError }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/i18n', () => ({ default: {}, i18n: {}, getFallbackFormattingLocale: () => 'en-US' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { owner?: string; name?: string; principal?: string; keys?: string }) => {
      const values = [options?.owner, options?.name, options?.principal, options?.keys].filter(Boolean);
      return values.length ? `${key}[${values.join('|')}]` : key;
    },
  }),
}));

import PartnerServicePrincipalsPage from './PartnerServicePrincipalsPage';
import enSettings from '../../locales/en/settings.json';
import { leavingAsks } from '@/__tests__/leavingAsks';

const PRINCIPAL_ID = '22222222-2222-4222-8222-222222222222';
const KEY_ID = '33333333-3333-4333-8333-333333333333';
const OWNER_ID = '66666666-6666-4666-8666-666666666666';
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444';
const OWNER = { id: OWNER_ID, name: 'Pat Owner' };

function response(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function principalListResponse() {
  return response({ data: [{
    id: PRINCIPAL_ID,
    name: 'Weavestream', description: null, status: 'active', scopes: ['devices:read'],
    expiresAt: null, sourceCidrs: [], owner: OWNER,
    keys: [{ id: KEY_ID, name: 'Production', keyPrefix: 'brz_sp_abc123', status: 'active', expiresAt: null, rateLimit: 600 }],
  }] });
}

const confirmQuestion = () => fireEvent.click(screen.getByTestId('confirm-principal-action'));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('PartnerServicePrincipalsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUserId = OWNER_ID;
    mocks.fetchWithAuth.mockResolvedValue(principalListResponse());
  });

  it('empty state gives a next-step sentence, not just a bare noun phrase (matches sibling Settings pages)', () => {
    // A bare "No service principals yet." (no second sentence, no call to
    // action) is the paper cut — sibling empty states (e.g. enrollment keys:
    // "No enrollment keys found. Create one to get started.") always add one.
    const empty = enSettings.partnerServicePrincipals.empty;
    expect(empty.trim().split('. ').length).toBeGreaterThan(1);
    expect(empty.toLowerCase()).toContain('create');
  });

  it('says that access is missing on a 403 instead of asking to try again', async () => {
    mocks.fetchWithAuth.mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) } as Response);
    render(<PartnerServicePrincipalsPage />);
    expect(await screen.findByTestId('service-principals-error')).toHaveTextContent('accessDenied');
    expect(screen.queryByTestId('service-principals-error-retry')).toBeNull();
  });

  it('reads the principals again on Retry', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) } as Response);
    render(<PartnerServicePrincipalsPage />);
    fireEvent.click(await screen.findByTestId('service-principals-error-retry'));
    expect(await screen.findByText('Weavestream')).toBeInTheDocument();
  });

  it('keeps the list on screen while it is read again after an action, also when that read fails', async () => {
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    const again = deferred<Response>();
    mocks.runAction.mockResolvedValue({});
    mocks.fetchWithAuth.mockReturnValue(again.promise);
    fireEvent.click(screen.getByRole('button', { name: 'partnerServicePrincipals.disable' }));
    confirmQuestion();
    await waitFor(() => expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Weavestream')).toBeInTheDocument();
    again.resolve({ ok: false, status: 500, json: async () => ({}) } as Response);
    expect(await screen.findByTestId('service-principals-error')).toBeInTheDocument();
    expect(screen.getByText('Weavestream')).toBeInTheDocument();
  });

  const key = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, keyPrefix: `brz_${id}`, status: 'active', expiresAt: null, rateLimit: 600, ...over });
  const principalWith = (over: Record<string, unknown> = {}) => ({
    id: PRINCIPAL_ID, name: 'Weavestream', description: null, status: 'active', scopes: ['devices:read'],
    expiresAt: null, sourceCidrs: [], owner: OWNER, keys: [], ...over,
  });

  it('sorts the keys of a principal by every column, each principal for itself', async () => {
    mocks.fetchWithAuth.mockResolvedValue(response({ data: [
      principalWith({ keys: [
        key('b', { status: 'revoked', expiresAt: '2099-02-01T00:00:00.000Z', rateLimit: 10, lastUsedAt: '2026-02-01T00:00:00.000Z' }),
        key('a', { rateLimit: 300 }),
        key('c', { expiresAt: '2099-01-01T00:00:00.000Z', rateLimit: 20, lastUsedAt: '2026-01-01T00:00:00.000Z' }),
      ] }),
      principalWith({ id: 'p2', name: 'Other', keys: [key('z'), key('y')] }),
    ] }));
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    const names = () => screen.getAllByTestId(/^principal-key-/).map((row) => row.getAttribute('data-testid')!.replace('principal-key-', ''));
    const sortBy = (column: string) => fireEvent.click(screen.getByTestId(`principal-keys-${PRINCIPAL_ID}-sort-${column}`));
    sortBy('name');
    expect(names()).toEqual(['a', 'b', 'c', 'z', 'y']);
    sortBy('prefix');
    sortBy('prefix');
    expect(names()).toEqual(['c', 'b', 'a', 'z', 'y']);
    sortBy('status');
    expect(names().slice(0, 3).at(-1)).toBe('b');
    sortBy('expiry');
    expect(names()).toEqual(['c', 'b', 'a', 'z', 'y']);
    sortBy('lastUsed');
    expect(names()).toEqual(['c', 'b', 'a', 'z', 'y']);
    sortBy('rateLimit');
    expect(names()).toEqual(['b', 'c', 'a', 'z', 'y']);
  });

  it('many keys and many principals have pages', async () => {
    mocks.fetchWithAuth.mockResolvedValue(response({ data: [
      principalWith({ keys: Array.from({ length: 60 }, (_, i) => key(`k${i}`)) }),
      ...Array.from({ length: 59 }, (_, i) => principalWith({ id: `p${i}`, name: `Principal ${i}` })),
    ] }));
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    expect(screen.getAllByTestId(/^principal-key-/)).toHaveLength(50);
    fireEvent.click(screen.getByTestId(`principal-keys-${PRINCIPAL_ID}-pager-next`));
    expect(screen.getAllByTestId(/^principal-key-/)).toHaveLength(10);
    expect(screen.getAllByTestId(/^principal-status-/)).toHaveLength(50);
    fireEvent.click(screen.getByTestId('service-principals-pager-next'));
    expect(screen.getAllByTestId(/^principal-status-/)).toHaveLength(10);
    expect(screen.queryByText('Weavestream')).toBeNull();
  });

  it('principals can be sorted by name', async () => {
    const one = (await principalListResponse().json()).data[0];
    mocks.fetchWithAuth.mockImplementation(async () => response({ data: ['Alpha', 'Zulu'].map((name) => ({ ...one, id: `p-${name}`, name, keys: [] })) }));
    render(<PartnerServicePrincipalsPage />);
    fireEvent.change(await screen.findByTestId('service-principals-sort'), { target: { value: 'name:desc' } });
    expect(screen.getAllByTestId(/^principal-status-/).map((el) => el.dataset.testid)).toEqual(['principal-status-p-Zulu', 'principal-status-p-Alpha']);
  });

  it('the owner opens their user row', async () => {
    render(<PartnerServicePrincipalsPage />);
    expect(await screen.findByRole('link', { name: 'Pat Owner' })).toHaveAttribute('href', `/settings/users#${OWNER_ID}`);
  });

  it('lists only masked prefixes', async () => {
    render(<PartnerServicePrincipalsPage />);
    expect(await screen.findByText('Weavestream')).toBeInTheDocument();
    expect(screen.getByText('brz_sp_abc123…')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('keyHash');
  });

  it('shows the principal row\'s granted scopes without opening Edit (sweep A5)', async () => {
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');

    const scopesRow = screen.getByTestId(`principal-scopes-${PRINCIPAL_ID}`);
    expect(scopesRow).toHaveTextContent('devices:read');
  });

  it('shows a "no scopes" placeholder for a principal with zero scopes', async () => {
    mocks.fetchWithAuth.mockResolvedValue(response({ data: [{
      id: PRINCIPAL_ID,
      name: 'Weavestream', description: null, status: 'active', scopes: [],
      expiresAt: null, sourceCidrs: [], owner: OWNER, keys: [],
    }] }));
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');

    const scopesRow = screen.getByTestId(`principal-scopes-${PRINCIPAL_ID}`);
    expect(scopesRow).toHaveTextContent('partnerServicePrincipals.noScopes');
  });

  it('uses runAction for issuing, rotating, revoking, and disabling', async () => {
    mocks.runAction.mockResolvedValueOnce({ key: 'brz_sp_ONETIME', keyId: KEY_ID, keyPrefix: 'brz_sp_ONE' });
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');

    fireEvent.click(screen.getByTestId(`issue-key-${PRINCIPAL_ID}`));
    fireEvent.change(screen.getByLabelText('partnerServicePrincipals.keyName'), { target: { value: 'Secondary' } });
    fireEvent.click(screen.getByTestId('confirm-issue-key'));
    expect(await screen.findByText('brz_sp_ONETIME')).toBeInTheDocument();
    expect(mocks.runAction).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('close-key-reveal'));
    expect(screen.queryByText('brz_sp_ONETIME')).not.toBeInTheDocument();

    mocks.runAction.mockResolvedValue({ key: 'brz_sp_ROTATED', keyId: KEY_ID, keyPrefix: 'brz_sp_ROT' });
    fireEvent.click(screen.getByTestId(`rotate-key-${KEY_ID}`));
    confirmQuestion();
    await waitFor(() => expect(mocks.runAction).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('brz_sp_ROTATED')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('close-key-reveal'));

    fireEvent.click(await screen.findByTestId(`revoke-key-${KEY_ID}`));
    confirmQuestion();
    await waitFor(() => expect(mocks.runAction).toHaveBeenCalledTimes(3));
    fireEvent.click(await screen.findByTestId(`disable-principal-${PRINCIPAL_ID}`));
    confirmQuestion();
    await waitFor(() => expect(mocks.runAction).toHaveBeenCalledTimes(4));
  });

  it.each([
    [`rotate-key-${KEY_ID}`, 'rotateConfirm', 'Production|Weavestream'],
    [`revoke-key-${KEY_ID}`, 'revokeConfirm', 'Production|Weavestream'],
    [`disable-principal-${PRINCIPAL_ID}`, 'disableConfirm', 'Weavestream|Production'],
  ])('%s asks first, naming the key and the principal, and Cancel sends nothing', async (button, message, names) => {
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    fireEvent.click(screen.getByTestId(button));
    const dialog = screen.getByTestId('principal-action-dialog');
    expect(dialog.textContent).toContain(`partnerServicePrincipals.${message}[${names}]`);
    fireEvent.click(screen.getByText('actions.cancel'));
    expect(screen.queryByTestId('principal-action-dialog')).not.toBeInTheDocument();
    expect(mocks.runAction).not.toHaveBeenCalled();
  });

  describe('a disabled principal', () => {
    beforeEach(() => {
      mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method) return response({});
        const body = await principalListResponse().json();
        body.data[0].status = 'disabled';
        return response(body);
      });
      mocks.runAction.mockImplementation(async (options: { request: () => Promise<Response> }) => (await options.request()).json());
    });

    it('can be enabled again by its owner', async () => {
      render(<PartnerServicePrincipalsPage />);
      const enable = await screen.findByTestId(`enable-principal-${PRINCIPAL_ID}`);
      expect(screen.queryByTestId(`disable-principal-${PRINCIPAL_ID}`)).not.toBeInTheDocument();
      fireEvent.click(enable);
      await waitFor(() => expect(mocks.fetchWithAuth).toHaveBeenCalledWith(
        `/partner-service-principals/${PRINCIPAL_ID}`,
        { method: 'PATCH', body: JSON.stringify({ status: 'active' }) },
      ));
    });

    it('says to anyone else who can enable it', async () => {
      mocks.currentUserId = OTHER_USER_ID;
      render(<PartnerServicePrincipalsPage />);
      const enable = await screen.findByTestId(`enable-principal-${PRINCIPAL_ID}`);
      expect(enable).toBeDisabled();
      expect(enable.closest('[title]')).toHaveAttribute('title', 'partnerServicePrincipals.ownerOnlyEnableTooltip[Pat Owner]');
    });
  });

  it('reveals an issued plaintext key immediately while list refresh is pending', async () => {
    const refresh = deferred<Response>();
    mocks.fetchWithAuth
      .mockResolvedValueOnce(principalListResponse())
      .mockReturnValueOnce(refresh.promise);
    mocks.runAction.mockResolvedValueOnce({ key: 'brz_sp_ISSUED_ONCE', keyId: KEY_ID, keyPrefix: 'brz_sp_ISS' });
    const localStore = vi.spyOn(Storage.prototype, 'setItem');

    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    fireEvent.click(screen.getByTestId(`issue-key-${PRINCIPAL_ID}`));
    fireEvent.change(screen.getByLabelText('partnerServicePrincipals.keyName'), { target: { value: 'Secondary' } });
    fireEvent.click(screen.getByTestId('confirm-issue-key'));

    expect(await screen.findByText('brz_sp_ISSUED_ONCE')).toBeInTheDocument();
    expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mocks.fetchWithAuth.mock.calls)).not.toContain('brz_sp_ISSUED_ONCE');
    expect(localStore).not.toHaveBeenCalled();

    refresh.resolve(principalListResponse());
    fireEvent.click(screen.getByTestId('close-key-reveal'));
    expect(screen.queryByText('brz_sp_ISSUED_ONCE')).not.toBeInTheDocument();
    localStore.mockRestore();
  });

  it('offers a Copy button on the one-time key reveal that writes the key to the clipboard', async () => {
    mocks.fetchWithAuth.mockResolvedValue(principalListResponse());
    mocks.runAction.mockResolvedValueOnce({ key: 'brz_sp_COPY_ME', keyId: KEY_ID, keyPrefix: 'brz_sp_COP' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    fireEvent.click(screen.getByTestId(`issue-key-${PRINCIPAL_ID}`));
    fireEvent.change(screen.getByLabelText('partnerServicePrincipals.keyName'), { target: { value: 'Secondary' } });
    fireEvent.click(screen.getByTestId('confirm-issue-key'));
    await screen.findByText('brz_sp_COPY_ME');

    fireEvent.click(screen.getByRole('button', { name: 'partnerServicePrincipals.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('brz_sp_COPY_ME'));
    expect(await screen.findByRole('button', { name: 'partnerServicePrincipals.copied' })).toBeInTheDocument();
  });

  it('keeps a rotated plaintext key visible when list refresh fails', async () => {
    mocks.fetchWithAuth
      .mockResolvedValueOnce(principalListResponse())
      .mockRejectedValueOnce(new Error('refresh failed'));
    mocks.runAction.mockResolvedValueOnce({ key: 'brz_sp_ROTATED_ONCE', keyId: KEY_ID, keyPrefix: 'brz_sp_ROT' });
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem');

    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    fireEvent.click(screen.getByTestId(`rotate-key-${KEY_ID}`));
    confirmQuestion();

    expect(await screen.findByText('brz_sp_ROTATED_ONCE')).toBeInTheDocument();
    await waitFor(() => expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(mocks.fetchWithAuth.mock.calls)).not.toContain('brz_sp_ROTATED_ONCE');
    expect(storageWrite).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('close-key-reveal'));
    expect(screen.queryByText('brz_sp_ROTATED_ONCE')).not.toBeInTheDocument();
    storageWrite.mockRestore();
  });
  it('renders the write scope as opt-in and requires CIDR plus expiry when selected', async () => {
    render(<PartnerServicePrincipalsPage />);
    await screen.findByText('Weavestream');
    fireEvent.click(screen.getByTestId('create-principal'));
    fireEvent.change(screen.getByText('partnerServicePrincipals.name').querySelector('input')!, { target: { value: 'Sync' } });

    const defaultScopes = [
      'organizations:read', 'sites:read', 'devices:read', 'inventory:read',
      'configuration:read', 'scripts:read', 'backup-configuration:read', 'custom-fields:read',
    ];
    for (const scope of defaultScopes) expect(screen.getByTestId(`scope-checkbox-${scope}`)).toBeChecked();
    const checkedScopes = Array.from(document.querySelectorAll<HTMLInputElement>('[data-testid^="scope-checkbox-"]:checked'))
      .map((input) => input.dataset.testid!.replace('scope-checkbox-', ''));
    expect(checkedScopes).toEqual(defaultScopes);
    // alerts:read is offered but opt-in, never pre-selected.
    expect(screen.getByTestId('scope-checkbox-alerts:read')).not.toBeChecked();
    // device-status:read (#7577) is offered but opt-in, never pre-selected.
    expect(screen.getByTestId('scope-checkbox-device-status:read')).not.toBeChecked();
    const writeScope = screen.getByTestId('scope-checkbox-enrollment-keys:write');
    expect(writeScope).not.toBeChecked();
    expect(screen.getByTestId('scope-checkbox-contracts:write')).not.toBeChecked();
    // Ticket scopes: offered, opt-in, never pre-selected.
    expect(screen.getByTestId('scope-checkbox-tickets:read')).not.toBeChecked();
    expect(screen.getByTestId('scope-checkbox-tickets:write')).not.toBeChecked();
    // MCP scopes are offered but never pre-selected.
    for (const scope of ['ai:read', 'ai:write', 'ai:execute', 'ai:execute_admin']) {
      expect(screen.getByTestId(`scope-checkbox-${scope}`)).not.toBeChecked();
    }
    expect(screen.queryByTestId('write-scope-restrictions-required')).not.toBeInTheDocument();

    fireEvent.click(writeScope);
    expect(screen.getByTestId('write-scope-restrictions-required')).toBeInTheDocument();
    expect(screen.getByTestId('save-principal')).toBeDisabled();

    fireEvent.change(screen.getByText('partnerServicePrincipals.sourceCidrs').querySelector('textarea')!, {
      target: { value: '203.0.113.0/24' },
    });
    const future = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
    fireEvent.change(screen.getByText('partnerServicePrincipals.expiresAt').querySelector('input')!, {
      target: { value: future },
    });
    expect(screen.queryByTestId('write-scope-restrictions-required')).not.toBeInTheDocument();
    expect(screen.getByTestId('save-principal')).not.toBeDisabled();
  });

  describe('editing a principal with an expiry', () => {
    const EXPIRES_AT = '2026-12-01T15:30:45.123Z';

    beforeEach(() => {
      // A UTC-minus zone: the expiry must round-trip through the
      // datetime-local input without moving.
      vi.stubEnv('TZ', 'America/New_York');
      mocks.fetchWithAuth.mockResolvedValue(response({ data: [{
        id: PRINCIPAL_ID,
        name: 'Weavestream', description: null, status: 'active', scopes: ['devices:read'],
        expiresAt: EXPIRES_AT, sourceCidrs: ['203.0.113.0/24'], owner: OWNER, keys: [],
      }] }));
      mocks.runAction.mockImplementation(async ({ request }: { request: () => Promise<Response> }) => {
        await request();
        return {};
      });
    });

    afterEach(() => {
      // Restores TZ, or deletes it when it was unset.
      vi.unstubAllEnvs();
    });

    function patchBody() {
      const call = mocks.fetchWithAuth.mock.calls.find(([, init]) => init?.method === 'PATCH');
      return call ? JSON.parse(call[1].body as string) : undefined;
    }

    async function openEdit() {
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      fireEvent.click(screen.getByText('partnerServicePrincipals.edit'));
    }

    it('shows the expiry in the browser time zone', async () => {
      await openEdit();
      expect(screen.getByText('partnerServicePrincipals.expiresAt').querySelector('input')).toHaveValue('2026-12-01T10:30');
    });

    it('a rename sends only the name, so the expiry is neither moved nor read as extended', async () => {
      await openEdit();
      fireEvent.change(screen.getByText('partnerServicePrincipals.name').querySelector('input')!, {
        target: { value: 'Weavestream sync' },
      });
      expect(leavingAsks()).toBe(true);
      fireEvent.click(screen.getByTestId('save-principal'));

      await waitFor(() => expect(patchBody()).toEqual({ name: 'Weavestream sync' }));
      await waitFor(() => expect(screen.queryByTestId('save-principal')).toBeNull());
      expect(leavingAsks()).toBe(false);
    });

    it('a changed expiry is sent as the instant picked in the browser time zone', async () => {
      await openEdit();
      fireEvent.change(screen.getByText('partnerServicePrincipals.expiresAt').querySelector('input')!, {
        target: { value: '2026-12-02T09:00' },
      });
      fireEvent.click(screen.getByTestId('save-principal'));

      await waitFor(() => expect(patchBody()).toEqual({ expiresAt: '2026-12-02T14:00:00.000Z' }));
    });

    describe('as a non-owner (#8368)', () => {
      beforeEach(() => { mocks.currentUserId = OTHER_USER_ID; });

      const expiryInput = () => screen.getByText('partnerServicePrincipals.expiresAt').querySelector('input')!;
      const cidrInput = () => screen.getByText('partnerServicePrincipals.sourceCidrs').querySelector('textarea')!;

      it.each([
        ['extends the expiry', () => fireEvent.change(expiryInput(), { target: { value: '2027-01-01T10:30' } })],
        ['clears the expiry', () => fireEvent.change(expiryInput(), { target: { value: '' } })],
        ['clears the source CIDRs', () => fireEvent.change(cidrInput(), { target: { value: '' } })],
        ['adds a source CIDR', () => fireEvent.change(cidrInput(), { target: { value: '203.0.113.0/24\n198.51.100.0/24' } })],
      ])('blocks Save with an owner-only message when the edit %s', async (_label, edit) => {
        await openEdit();
        edit();
        expect(screen.getByTestId('owner-only-widening')).toHaveTextContent('partnerServicePrincipals.ownerOnlyWidening[Pat Owner]');
        expect(screen.getByTestId('save-principal')).toBeDisabled();
        fireEvent.click(screen.getByTestId('save-principal'));
        expect(patchBody()).toBeUndefined();
      });

      it('still lets a non-owner shorten the expiry', async () => {
        await openEdit();
        fireEvent.change(expiryInput(), { target: { value: '2026-11-30T10:30' } });
        expect(screen.queryByTestId('owner-only-widening')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('save-principal'));
        await waitFor(() => expect(patchBody()).toEqual({ expiresAt: '2026-11-30T15:30:00.000Z' }));
      });
    });

    it('saving without changes sends no request', async () => {
      await openEdit();
      fireEvent.click(screen.getByTestId('save-principal'));

      await waitFor(() => expect(screen.queryByTestId('save-principal')).not.toBeInTheDocument());
      expect(mocks.runAction).not.toHaveBeenCalled();
      expect(patchBody()).toBeUndefined();
    });
  });

  describe('owner-only actions (#8368)', () => {
    it('names the owner on each principal row', async () => {
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      expect(screen.getByTestId(`principal-owner-${PRINCIPAL_ID}`)).toHaveTextContent('Pat Owner');
    });

    it('falls back to a placeholder when the owner name is not visible', async () => {
      mocks.fetchWithAuth.mockResolvedValue(response({ data: [{
        id: PRINCIPAL_ID, name: 'Weavestream', description: null, status: 'active', scopes: ['devices:read'],
        expiresAt: null, sourceCidrs: [], owner: { id: OWNER_ID, name: null }, keys: [],
      }] }));
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      expect(screen.getByTestId(`principal-owner-${PRINCIPAL_ID}`)).toHaveTextContent('partnerServicePrincipals.unknownOwner');
    });

    it('disables Issue key and Rotate for a non-owner and says who can use them', async () => {
      mocks.currentUserId = OTHER_USER_ID;
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');

      const issue = screen.getByTestId(`issue-key-${PRINCIPAL_ID}`);
      const rotate = screen.getByTestId(`rotate-key-${KEY_ID}`);
      expect(issue).toBeDisabled();
      expect(rotate).toBeDisabled();
      const tooltip = 'partnerServicePrincipals.ownerOnlyTooltip[Pat Owner]';
      expect(issue.closest('[title]')).toHaveAttribute('title', tooltip);
      expect(rotate.closest('[title]')).toHaveAttribute('title', tooltip);

      fireEvent.click(issue);
      fireEvent.click(rotate);
      expect(screen.queryByTestId('confirm-issue-key')).not.toBeInTheDocument();
      expect(mocks.runAction).not.toHaveBeenCalled();
    });

    it('keeps Revoke, Disable and Edit open to a non-owner', async () => {
      mocks.currentUserId = OTHER_USER_ID;
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      expect(screen.getByTestId(`revoke-key-${KEY_ID}`)).toBeEnabled();
      expect(screen.getByTestId(`disable-principal-${PRINCIPAL_ID}`)).toBeEnabled();
      expect(screen.getByText('partnerServicePrincipals.edit')).toBeEnabled();
    });

    it('enables Issue key and Rotate for the owner', async () => {
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      expect(screen.getByTestId(`issue-key-${PRINCIPAL_ID}`)).toBeEnabled();
      expect(screen.getByTestId(`rotate-key-${KEY_ID}`)).toBeEnabled();
    });

    it('lets a non-owner remove a scope in Edit but not add one', async () => {
      mocks.currentUserId = OTHER_USER_ID;
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      fireEvent.click(screen.getByText('partnerServicePrincipals.edit'));

      expect(screen.getByTestId('scope-checkbox-devices:read')).toBeEnabled();
      const unheld = screen.getByTestId('scope-checkbox-tickets:read');
      expect(unheld).toBeDisabled();
      expect(unheld.closest('[title]')).toHaveAttribute('title', 'partnerServicePrincipals.ownerOnlyScopeTooltip[Pat Owner]');
      expect(screen.getByTestId('owner-only-edit-notice')).toHaveTextContent('partnerServicePrincipals.ownerOnlyEditNotice[Pat Owner]');
    });

    it('lets the owner add a scope in Edit', async () => {
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      fireEvent.click(screen.getByText('partnerServicePrincipals.edit'));
      expect(screen.getByTestId('scope-checkbox-tickets:read')).toBeEnabled();
      expect(screen.queryByTestId('owner-only-edit-notice')).not.toBeInTheDocument();
    });

    it('treats a missing signed-in user as a non-owner', async () => {
      mocks.currentUserId = '';
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      expect(screen.getByTestId(`issue-key-${PRINCIPAL_ID}`)).toBeDisabled();
      expect(screen.getByTestId(`rotate-key-${KEY_ID}`)).toBeDisabled();
    });

    it('sends one rotate request when Rotate is clicked twice before the first answers', async () => {
      const pending = deferred<{ key: string }>();
      mocks.runAction.mockReturnValueOnce(pending.promise);
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');

      fireEvent.click(screen.getByTestId(`rotate-key-${KEY_ID}`));
      const confirm = screen.getByTestId('confirm-principal-action');
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(mocks.runAction).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId(`rotate-key-${KEY_ID}`)).toBeDisabled();

      pending.resolve({ key: 'brz_sp_ROT_ONCE' });
      expect(await screen.findByText('brz_sp_ROT_ONCE')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('close-key-reveal'));
      await waitFor(() => expect(screen.getByTestId(`rotate-key-${KEY_ID}`)).toBeEnabled());
    });

    it('sends one issue request when Issue is clicked twice before the first answers', async () => {
      const pending = deferred<{ key: string }>();
      mocks.runAction.mockReturnValueOnce(pending.promise);
      render(<PartnerServicePrincipalsPage />);
      await screen.findByText('Weavestream');
      fireEvent.click(screen.getByTestId(`issue-key-${PRINCIPAL_ID}`));
      fireEvent.change(screen.getByLabelText('partnerServicePrincipals.keyName'), { target: { value: 'Secondary' } });

      fireEvent.click(screen.getByTestId('confirm-issue-key'));
      fireEvent.click(screen.getByTestId('confirm-issue-key'));
      expect(mocks.runAction).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('confirm-issue-key')).toBeDisabled();

      pending.resolve({ key: 'brz_sp_ONCE' });
      expect(await screen.findByText('brz_sp_ONCE')).toBeInTheDocument();
    });
  });

});
