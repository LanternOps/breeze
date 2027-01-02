import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { fetchMock, mintMock, toastMock, tierMock, authUser } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  mintMock: vi.fn(),
  toastMock: vi.fn(),
  tierMock: vi.fn(),
  authUser: { current: { mfaEnabled: false, hasPassword: true } as { mfaEnabled?: boolean; hasPassword?: boolean } },
}));

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: fetchMock,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: { user: typeof authUser.current }) => unknown) => select({ user: authUser.current }),
}));
vi.mock('../../../lib/mfaStepUp', () => ({
  mintStepUpGrant: mintMock,
  StepUpMintError: class StepUpMintError extends Error {},
}));
vi.mock('../../../lib/reauthTier', () => ({
  discoverReauthTier: tierMock,
  ReauthDiscoveryError: class ReauthDiscoveryError extends Error {
    constructor(readonly twoFactorUnavailable: boolean) { super('discovery'); }
  },
}));
// The phone cards draw every row a second time; here the table is enough.
vi.mock('../../shared/ResponsiveTable', async (original) => ({
  ...(await original<typeof import('../../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: unknown }) => table,
}));
vi.mock('../../shared/Toast', () => ({ showToast: toastMock }));
vi.mock('./DeployKeyIssueDialog', () => ({
  default: (props: { rotateFrom: { id: string } | null; partnerId: string; requestPartnerId?: string | null; onClose: () => void }) => (
    <div data-testid="issue-dialog-stub">
      <span data-testid="issue-dialog-mode">{props.rotateFrom ? `rotate:${props.rotateFrom.id}` : 'mint'}</span>
      <span data-testid="issue-dialog-partner">{props.partnerId}</span>
      <span data-testid="issue-dialog-request-partner">{props.requestPartnerId ?? ''}</span>
      <button type="button" data-testid="issue-dialog-close" onClick={props.onClose}>close</button>
    </div>
  ),
}));

import DeployKeysPanel from './DeployKeysPanel';

const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY = '66666666-6666-4666-8666-666666666666';
const OLD_KEY = '77777777-7777-4777-8777-777777777777';
const GRANT = '99999999-9999-4999-8999-999999999999';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function keyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: KEY,
    name: 'Front desk',
    imageLabel: 'win11-2026q4',
    status: 'active',
    createdAt: '2026-11-01T00:00:00.000Z',
    expiresAt: '2027-11-01T00:00:00.000Z',
    expired: false,
    maxUsage: 100,
    usageCount: 12,
    maxParked: 10,
    parkedCount: 3,
    revokedAt: null,
    rotatedFromId: null,
    lastUsedAt: '2026-12-01T10:00:00.000Z',
    lastUsedIp: '203.0.113.7',
    sourceCidrs: ['203.0.113.0/24'],
    ...overrides,
  };
}

function listing(overrides: Record<string, unknown> = {}) {
  return {
    partnerId: PARTNER,
    deployKeys: [keyRow()],
    holdingArea: { parkedCount: 3, parkedCap: 50 },
    enrollment: { switchEnabled: true, eligible: true, reason: null },
    limits: { maxTtlDays: 365, maxUsage: 1000, maxParked: 20, maxActivePerImage: 2, maxActivePerPartner: 50 },
    ...overrides,
  };
}

function routeFetch(handlers: Record<string, (init?: RequestInit) => Response>) {
  fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const handler = handlers[`${method} ${path}`];
    if (!handler) throw new Error(`unexpected ${method} ${path}`);
    return handler(init);
  });
}

const posts = (path: string) => fetchMock.mock.calls
  .filter(([p, init]) => p === path && (init as RequestInit | undefined)?.method === 'POST')
  .map(([, init]) => JSON.parse(String((init as RequestInit).body ?? '{}')));

async function openMenu(user: ReturnType<typeof userEvent.setup>, keyId = KEY) {
  await user.click(screen.getByTestId(`deploy-keys-menu-${keyId}`));
}

beforeEach(() => {
  window.history.replaceState(null, '', '/devices/unassigned');
  fetchMock.mockReset();
  mintMock.mockReset();
  toastMock.mockReset();
  tierMock.mockReset();
  authUser.current = { mfaEnabled: false, hasPassword: true };
});

describe('DeployKeysPanel — list', () => {
  it('shows only the keys of the name in the address, says so, and shows all on request', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys&key=Front%20desk');
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing({ deployKeys: [keyRow(), keyRow({ id: OLD_KEY, name: 'Warehouse' })] })) });
    render(<DeployKeysPanel />);
    expect(await screen.findByTestId('deploy-keys-only')).toHaveTextContent('Shows only the keys named “Front desk”.');
    expect(screen.getByTestId(`deploy-keys-table-row-${KEY}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`deploy-keys-table-row-${OLD_KEY}`)).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show all keys' }));
    expect(screen.getByTestId(`deploy-keys-table-row-${OLD_KEY}`)).toBeInTheDocument();
    expect(window.location.hash).toBe('#deploy-keys');
  });

  it('shows each key with its state, uses, parked devices, last use and source networks', async () => {
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing()) });
    render(<DeployKeysPanel />);
    const row = await screen.findByTestId(`deploy-keys-table-row-${KEY}`);
    expect(row.textContent).toContain('Front desk');
    expect(row.textContent).toContain('win11-2026q4');
    expect(screen.getByTestId(`deploy-key-state-${KEY}`).textContent).toContain('Active');
    expect(screen.getByTestId(`deploy-key-uses-${KEY}`).textContent).toBe('12 / 100');
    expect(screen.getByTestId(`deploy-key-parked-${KEY}`).textContent).toBe('3 / 10');
    expect(row.textContent).toContain('203.0.113.7');
    expect(row.textContent).toContain('203.0.113.0/24');
    expect(screen.getByTestId('deploy-keys-usage').textContent).toContain('3 of 50');
    expect(screen.getByTestId('deploy-key-switch-state').textContent).toContain('On');
  });

  it('links the number of waiting devices to the list of exactly those', async () => {
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing({ deployKeys: [keyRow({ name: 'Front desk, new' }), keyRow({ id: OLD_KEY, name: 'Warehouse', parkedCount: 0 })] })) });
    render(<DeployKeysPanel />);
    const cell = await screen.findByTestId(`deploy-key-parked-${KEY}`);
    const link = within(cell).getByRole('link', { name: 'Show the 3 waiting devices enrolled with “Front desk, new”' });
    expect(link).toHaveTextContent(/^3$/);
    expect(link).toHaveAttribute('href', '#parkedKey=Front%20desk%2C%20new');
    expect(cell.textContent).toBe('3 / 10');
    // Nothing waits under the other key: nothing to open.
    expect(within(screen.getByTestId(`deploy-key-parked-${OLD_KEY}`)).queryByRole('link')).toBeNull();
  });

  // The list knows only the name of a device's key, and a rotated key keeps its name.
  it('does not link a number when devices of another key with the same name wait too', async () => {
    const both = (parkedCount: number) => listing({ deployKeys: [keyRow(), keyRow({ id: OLD_KEY, status: 'revoked', parkedCount })] });
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, both(2)) });
    const { unmount } = render(<DeployKeysPanel />);
    expect(within(await screen.findByTestId(`deploy-key-parked-${KEY}`)).queryByRole('link')).toBeNull();
    unmount();
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, both(0)) });
    render(<DeployKeysPanel />);
    expect(within(await screen.findByTestId(`deploy-key-parked-${KEY}`)).getByRole('link')).toBeInTheDocument();
  });

  it('labels expired and revoked keys, and a key with no source networks as any network', async () => {
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => json(200, listing({
        deployKeys: [
          keyRow({ expired: true, sourceCidrs: null, lastUsedAt: null, lastUsedIp: null }),
          keyRow({ id: OLD_KEY, status: 'revoked', parkedCount: 0 }),
        ],
      })),
    });
    render(<DeployKeysPanel />);
    expect((await screen.findByTestId(`deploy-key-state-${KEY}`)).textContent).toContain('Expired');
    expect(screen.getByTestId(`deploy-key-state-${OLD_KEY}`).textContent).toContain('Revoked');
    expect(screen.getByTestId(`deploy-keys-table-row-${KEY}`).textContent).toContain('Any network');
    expect(screen.getByTestId(`deploy-keys-table-row-${KEY}`).textContent).toContain('Never used');
  });

  it('shows the empty state', async () => {
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing({ deployKeys: [] })) });
    render(<DeployKeysPanel />);
    expect(await screen.findByTestId('deploy-keys-empty')).toBeTruthy();
  });

  it('shows AccessDenied on a 403', async () => {
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(403, { error: 'denied' }) });
    render(<DeployKeysPanel />);
    expect(await screen.findByTestId('deploy-keys-denied')).toBeTruthy();
    expect(screen.queryByTestId('deploy-keys-denied-mfa')).toBeNull();
    expect(screen.queryByTestId('deploy-keys-panel')).toBeNull();
  });

  // #13250 review: a session without MFA is refused with 403 MFA_REQUIRED,
  // which no role fixes; the tab says how to get an MFA-assured session.
  it('on a 403 MFA_REQUIRED, points to setting up MFA instead of AccessDenied', async () => {
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }) });
    render(<DeployKeysPanel />);
    const mfa = await screen.findByTestId('deploy-keys-denied-mfa');
    expect(screen.queryByTestId('deploy-keys-denied')).toBeNull();
    expect(mfa.textContent).toMatch(/Multi-factor sign-in required/);
    expect(screen.getByTestId('deploy-keys-denied-mfa-setup').getAttribute('href')).toBe('/settings/profile');
  });

  it('on a 403 MFA_REQUIRED with a factor already enrolled, asks to sign in again with it', async () => {
    authUser.current = { mfaEnabled: true, hasPassword: true };
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }) });
    render(<DeployKeysPanel />);
    expect((await screen.findByTestId('deploy-keys-denied-mfa')).textContent).toMatch(/sign in again with your second factor/);
    expect(screen.queryByTestId('deploy-keys-denied-mfa-setup')).toBeNull();
  });

  it('on a 403 MFA_REQUIRED for an SSO-only account, names the identity provider road', async () => {
    authUser.current = { mfaEnabled: false, hasPassword: false };
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }) });
    render(<DeployKeysPanel />);
    expect((await screen.findByTestId('deploy-keys-denied-mfa')).textContent).toMatch(/identity provider/);
  });

  it('shows a load failure with a retry', async () => {
    const user = userEvent.setup();
    let calls = 0;
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => (++calls === 1 ? json(500, { error: 'boom' }) : json(200, listing())),
    });
    render(<DeployKeysPanel />);
    expect((await screen.findByTestId('deploy-keys-error')).textContent).toContain('boom');
    await user.click(screen.getByTestId('deploy-keys-retry'));
    expect(await screen.findByTestId(`deploy-keys-table-row-${KEY}`)).toBeTruthy();
  });
});

describe('DeployKeysPanel — mint and rotate', () => {
  it('New deploy key opens the dialog bound to the partner', async () => {
    const user = userEvent.setup();
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing()) });
    render(<DeployKeysPanel />);
    await user.click(await screen.findByTestId('deploy-keys-mint'));
    expect(screen.getByTestId('issue-dialog-mode').textContent).toBe('mint');
    expect(screen.getByTestId('issue-dialog-partner').textContent).toBe(PARTNER);
  });

  it('Rotate opens the dialog for that key', async () => {
    const user = userEvent.setup();
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing()) });
    render(<DeployKeysPanel />);
    await screen.findByTestId(`deploy-keys-table-row-${KEY}`);
    await openMenu(user);
    await user.click(screen.getByTestId(`deploy-keys-action-rotate-${KEY}`));
    expect(screen.getByTestId('issue-dialog-mode').textContent).toBe(`rotate:${KEY}`);
  });

  it('disables mint and rotate with the reason the server gives when the partner is not eligible', async () => {
    const user = userEvent.setup();
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => json(200, listing({
        enrollment: { switchEnabled: true, eligible: false, reason: 'partner_not_trusted' },
      })),
    });
    render(<DeployKeysPanel />);
    const mint = await screen.findByTestId('deploy-keys-mint') as HTMLButtonElement;
    expect(mint.disabled).toBe(true);
    expect(mint.title).toMatch(/good standing/);
    expect(screen.getByTestId('deploy-keys-ineligible').textContent).toMatch(/good standing/);
    await openMenu(user);
    const rotate = screen.getByTestId(`deploy-keys-action-rotate-${KEY}`);
    expect(rotate.getAttribute('aria-disabled')).toBe('true');
    await user.click(rotate);
    expect(screen.queryByTestId('issue-dialog-stub')).toBeNull();
  });
});

describe('DeployKeysPanel — revoke', () => {
  it('confirms that revoking expires the devices the key parked, then revokes and reloads', async () => {
    const user = userEvent.setup();
    let listed = 0;
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => {
        listed += 1;
        return json(200, listed === 1 ? listing() : listing({ deployKeys: [keyRow({ status: 'revoked', parkedCount: 0 })] }));
      },
      [`POST /pre-assignment/deploy-keys/${KEY}/revoke`]: () => json(200, {
        deployKey: keyRow({ status: 'revoked' }),
        alreadyRevoked: false,
        expiry: { matched: 3, expired: 3, skipped: 0, failed: 0 },
      }),
    });
    render(<DeployKeysPanel />);
    await screen.findByTestId(`deploy-keys-table-row-${KEY}`);
    await openMenu(user);
    await user.click(screen.getByTestId(`deploy-keys-action-revoke-${KEY}`));
    const dialog = screen.getByTestId('deploy-key-revoke-dialog');
    expect(dialog.textContent).toMatch(/3 devices it parked/);
    expect(dialog.textContent).toMatch(/cannot be undone/);
    await user.click(screen.getByTestId('deploy-key-revoke-confirm'));
    await waitFor(() => expect(screen.getByTestId(`deploy-key-state-${KEY}`).textContent).toContain('Revoked'));
    expect(posts(`/pre-assignment/deploy-keys/${KEY}/revoke`)).toHaveLength(1);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringMatching(/3 waiting devices expired/) }));
  });

  it('says so when the key holds no waiting device', async () => {
    const user = userEvent.setup();
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing({ deployKeys: [keyRow({ parkedCount: 0 })] })) });
    render(<DeployKeysPanel />);
    await screen.findByTestId(`deploy-keys-table-row-${KEY}`);
    await openMenu(user);
    await user.click(screen.getByTestId(`deploy-keys-action-revoke-${KEY}`));
    const dialog = screen.getByTestId('deploy-key-revoke-dialog');
    expect(dialog.textContent).toMatch(/No device it parked is waiting now/);
    expect(dialog.textContent).not.toMatch(/0 devices/);
  });

  it('warns when some devices could not be expired, and offers to expire the rest of a revoked key', async () => {
    const user = userEvent.setup();
    let listed = 0;
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => {
        listed += 1;
        return json(200, listed === 1 ? listing() : listing({ deployKeys: [keyRow({ status: 'revoked', parkedCount: 1 })] }));
      },
      [`POST /pre-assignment/deploy-keys/${KEY}/revoke`]: () => json(200, {
        deployKey: keyRow({ status: 'revoked' }),
        alreadyRevoked: false,
        expiry: { matched: 3, expired: 2, skipped: 0, failed: 1 },
      }),
    });
    render(<DeployKeysPanel />);
    await screen.findByTestId(`deploy-keys-table-row-${KEY}`);
    await openMenu(user);
    await user.click(screen.getByTestId(`deploy-keys-action-revoke-${KEY}`));
    await user.click(screen.getByTestId('deploy-key-revoke-confirm'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/1 device could not be expired/) })));
    await waitFor(() => expect(screen.getByTestId(`deploy-key-state-${KEY}`).textContent).toContain('Revoked'));
    await openMenu(user);
    expect(screen.queryByTestId(`deploy-keys-action-rotate-${KEY}`)).toBeNull();
    expect(screen.getByTestId(`deploy-keys-action-expire-${KEY}`)).toBeTruthy();
  });
});

describe('DeployKeysPanel — the enrollment switch', () => {
  it('turning it off posts enabled:false with no step-up', async () => {
    const user = userEvent.setup();
    let listed = 0;
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => {
        listed += 1;
        return json(200, listed === 1 ? listing() : listing({ enrollment: { switchEnabled: false, eligible: false, reason: 'enrollment_switch_off' } }));
      },
      'POST /pre-assignment/switch': () => json(200, { enabled: false, previous: true }),
    });
    render(<DeployKeysPanel />);
    await user.click(await screen.findByTestId('deploy-key-switch-off'));
    await waitFor(() => expect(screen.getByTestId('deploy-key-switch-state').textContent).toContain('Off'));
    expect(posts('/pre-assignment/switch')).toEqual([{ enabled: false }]);
    expect(mintMock).not.toHaveBeenCalled();
    // Switched off: mint says why, and the separate ineligibility banner stays hidden.
    expect((screen.getByTestId('deploy-keys-mint') as HTMLButtonElement).title).toMatch(/Turn deploy-key enrollment on/);
    expect(screen.queryByTestId('deploy-keys-ineligible')).toBeNull();
  });

  it('turning it on asks for the second factor and retries with a grant bound to the partner', async () => {
    const user = userEvent.setup();
    let listed = 0;
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => {
        listed += 1;
        return json(200, listed === 1
          ? listing({ enrollment: { switchEnabled: false, eligible: false, reason: 'enrollment_switch_off' } })
          : listing());
      },
      'POST /pre-assignment/switch': (init) => (JSON.parse(String(init?.body)).stepUpGrant
        ? json(200, { enabled: true, previous: false })
        : json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' })),
    });
    tierMock.mockResolvedValue('totp');
    mintMock.mockResolvedValue(GRANT);
    render(<DeployKeysPanel />);
    await user.click(await screen.findByTestId('deploy-key-switch-on'));
    await user.type(await screen.findByTestId('deploy-key-switch-stepup-code'), '123456');
    await user.click(screen.getByTestId('deploy-key-switch-stepup-confirm'));
    await waitFor(() => expect(screen.getByTestId('deploy-key-switch-state').textContent).toContain('On'));
    expect(mintMock).toHaveBeenCalledWith({
      operation: 'pre_assignment_enable',
      resource: { partnerId: PARTNER, enabled: true },
      reauth: { method: 'totp', code: '123456' },
    });
    expect(posts('/pre-assignment/switch')).toEqual([{ enabled: true }, { enabled: true, stepUpGrant: GRANT }]);
    // The expected first 403 is not toasted as an error.
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('cannot be turned on while the platform flag is off, and says why', async () => {
    routeFetch({
      'GET /pre-assignment/deploy-keys': () => json(200, listing({
        enrollment: { switchEnabled: false, eligible: false, reason: 'platform_disabled' },
      })),
    });
    render(<DeployKeysPanel />);
    const on = await screen.findByTestId('deploy-key-switch-on') as HTMLButtonElement;
    expect(on.disabled).toBe(true);
    expect(on.title).toMatch(/not enabled on this Breeze instance/);
  });
});

// #13250 review: the routes answer 400 to a system-scope caller without
// `?partnerId=`; the page passes the partner of the current context.
describe('DeployKeysPanel — system scope', () => {
  const Q = `?partnerId=${PARTNER}`;

  it('names the partner on the list, the kill switch, revoke and the issue dialog', async () => {
    const user = userEvent.setup();
    routeFetch({
      [`GET /pre-assignment/deploy-keys${Q}`]: () => json(200, listing()),
      [`POST /pre-assignment/switch${Q}`]: () => json(200, { enabled: false, previous: true }),
      [`POST /pre-assignment/deploy-keys/${KEY}/revoke${Q}`]: () => json(200, {
        deployKey: keyRow({ status: 'revoked' }),
        alreadyRevoked: false,
        expiry: { matched: 3, expired: 3, skipped: 0, failed: 0 },
      }),
    });
    render(<DeployKeysPanel partnerId={PARTNER} />);
    expect(await screen.findByTestId(`deploy-keys-table-row-${KEY}`)).toBeTruthy();

    await user.click(screen.getByTestId('deploy-key-switch-off'));
    await waitFor(() => expect(posts(`/pre-assignment/switch${Q}`)).toEqual([{ enabled: false }]));

    await openMenu(user);
    await user.click(screen.getByTestId(`deploy-keys-action-revoke-${KEY}`));
    await user.click(screen.getByTestId('deploy-key-revoke-confirm'));
    await waitFor(() => expect(posts(`/pre-assignment/deploy-keys/${KEY}/revoke${Q}`)).toHaveLength(1));

    await user.click(screen.getByTestId('deploy-keys-mint'));
    expect(screen.getByTestId('issue-dialog-request-partner').textContent).toBe(PARTNER);
  });

  it('partner scope sends no partnerId', async () => {
    const user = userEvent.setup();
    routeFetch({ 'GET /pre-assignment/deploy-keys': () => json(200, listing()) });
    render(<DeployKeysPanel />);
    await screen.findByTestId(`deploy-keys-table-row-${KEY}`);
    await user.click(screen.getByTestId('deploy-keys-mint'));
    expect(screen.getByTestId('issue-dialog-request-partner').textContent).toBe('');
  });
});
