/**
 * What the page says about expiry and use of a principal and its keys, the
 * fields of a new key, and a key that could not be copied. Real strings, and
 * the real runAction, so a sentence that names nothing shows up here.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: 'owner' } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: mocks.showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import PartnerServicePrincipalsPage from './PartnerServicePrincipalsPage';

const PAST = '2020-03-04T12:00:00.000Z';
const FUTURE = '2090-03-04T12:00:00.000Z';
const ONE_TIME = 'one-time-value';

const key = (over: Record<string, unknown> = {}) => ({
  id: 'k1', name: 'Production', keyPrefix: 'brz_sp_abc', status: 'active',
  expiresAt: null, rateLimit: 1200, lastUsedAt: null, ...over,
});
const principal = (over: Record<string, unknown> = {}) => ({
  id: 'p1', name: 'Weavestream', description: null, status: 'active', scopes: ['devices:read'],
  expiresAt: null, sourceCidrs: [], owner: { id: 'owner', name: 'Pat Owner' }, keys: [key()], ...over,
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function serve(row: Record<string, unknown>) {
  mocks.fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return init?.method === 'POST' ? json({ key: ONE_TIME }, 201) : json({ data: [row] });
  });
}

const posted = () => mocks.fetchWithAuth.mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([, init]) => JSON.parse(init.body as string));

async function renderPage(row = principal()) {
  serve(row);
  render(<PartnerServicePrincipalsPage />);
  await screen.findByText('Weavestream');
}

async function openIssue() {
  await renderPage();
  fireEvent.click(screen.getByTestId('issue-key-p1'));
}
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const issue = () => fireEvent.click(screen.getByTestId('confirm-issue-key'));

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('what a principal and its keys show', () => {
  it('reads an expired principal as expired, with the date and what stopped', async () => {
    await renderPage(principal({ expiresAt: PAST }));
    expect(screen.getByTestId('principal-status-p1')).toHaveTextContent(/^Expired$/);
    const line = screen.getByTestId('principal-expiry-p1');
    expect(line).toHaveTextContent('2020');
    expect(line).toHaveTextContent('Its keys no longer work');
  });

  it('shows the expiry of a principal that still works, and says when there is none', async () => {
    await renderPage(principal({ expiresAt: FUTURE }));
    expect(screen.getByTestId('principal-status-p1')).toHaveTextContent(/^Active$/);
    expect(screen.getByTestId('principal-expiry-p1')).toHaveTextContent('2090');
    expect(screen.getByTestId('principal-expiry-p1')).not.toHaveTextContent('no longer work');
  });

  it('keeps a disabled principal disabled when it is also past its expiry', async () => {
    await renderPage(principal({ status: 'disabled', expiresAt: PAST }));
    expect(screen.getByTestId('principal-status-p1')).toHaveTextContent(/^Disabled$/);
    expect(screen.getByTestId('principal-expiry-p1')).toHaveTextContent('2020');
  });

  it('shows status, expiry, last use and rate limit of every key', async () => {
    await renderPage(principal({ keys: [
      key({ id: 'k1', name: 'Old', expiresAt: PAST, lastUsedAt: '2020-02-01T12:00:00.000Z' }),
      key({ id: 'k2', name: 'Fresh' }),
      key({ id: 'k3', name: 'Gone', status: 'revoked', expiresAt: PAST }),
    ] }));
    const row = (name: string) => screen.getByText(name).closest('tr')!;
    expect(row('Old')).toHaveTextContent('Expired');
    expect(within(row('Old')).getAllByText(/2020/)).toHaveLength(2);
    expect(row('Old')).toHaveTextContent('1,200 per hour');
    expect(row('Fresh')).toHaveTextContent('Active');
    expect(row('Fresh')).toHaveTextContent('Never expires');
    expect(row('Fresh')).toHaveTextContent('Never used');
    expect(row('Gone')).toHaveTextContent('Revoked');
    expect(row('Gone')).not.toHaveTextContent('Expired');
  });
});

describe('an expired principal or key', () => {
  const off = (id: string, reason: RegExp) => {
    expect(screen.getByTestId(id)).toBeDisabled();
    expect(screen.getByTestId(id).closest('[title]')).toHaveAttribute('title', expect.stringMatching(reason));
  };

  it('offers neither Issue nor Rotate on an expired principal, says why, and still offers Revoke', async () => {
    await renderPage(principal({ expiresAt: PAST }));
    off('issue-key-p1', /service principal has expired/i);
    off('rotate-key-k1', /service principal has expired/i);
    expect(screen.getByTestId('revoke-key-k1')).toBeEnabled();
  });

  it.each([['not expired', null], ['also expired', PAST]])('says that a disabled principal is disabled, %s', async (_, expiresAt) => {
    await renderPage(principal({ status: 'disabled', expiresAt }));
    off('issue-key-p1', /service principal is disabled/i);
  });

  it('gives no reason on an active principal of the owner', async () => {
    await renderPage(principal());
    expect(screen.getByTestId('issue-key-p1')).toBeEnabled();
    expect(screen.getByTestId('issue-key-p1').closest('[title]')).toBeNull();
  });

  it('does not offer Rotate on an expired key, says why, and still offers Revoke and Issue', async () => {
    await renderPage(principal({ keys: [key({ expiresAt: PAST }), key({ id: 'k2', name: 'Fresh', expiresAt: FUTURE })] }));
    off('rotate-key-k1', /expired key cannot be rotated/i);
    expect(screen.getByTestId('revoke-key-k1')).toBeEnabled();
    expect(screen.getByTestId('rotate-key-k2')).toBeEnabled();
    expect(screen.getByTestId('issue-key-p1')).toBeEnabled();
  });
});

describe('two one-time keys', () => {
  it('cannot be asked for at the same time, and none while one is on screen', async () => {
    await renderPage(principal({ keys: [key(), key({ id: 'k2', name: 'Fresh' })] }));
    const base = mocks.fetchWithAuth.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') await held;
      return base(url, init);
    });
    const allOff = () => {
      for (const id of ['issue-key-p1', 'rotate-key-k1', 'rotate-key-k2']) expect(screen.getByTestId(id)).toBeDisabled();
    };
    fireEvent.click(screen.getByTestId('rotate-key-k1'));
    fireEvent.click(screen.getByTestId('confirm-principal-action'));
    allOff();
    release();
    await screen.findByText(ONE_TIME);
    await screen.findByTestId('issue-key-p1');
    allOff();
    fireEvent.click(screen.getByTestId('close-key-reveal'));
    expect(screen.getByTestId('issue-key-p1')).toBeEnabled();
    expect(screen.getByTestId('rotate-key-k2')).toBeEnabled();
  });
});

describe('a form that cannot be sent', () => {
  it('says that Save needs a name and a scope', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('create-principal'));
    fireEvent.click(screen.getByTestId('scope-preset-custom'));
    const save = screen.getByTestId('save-principal');
    expect(save).toBeDisabled();
    expect(save).toHaveAccessibleDescription('Still needed: Name and Scopes');
    type('Name', 'Sync');
    expect(save).toHaveAccessibleDescription('Still needed: Scopes');
    fireEvent.click(screen.getByTestId('scope-checkbox-devices:read'));
    expect(save).toBeEnabled();
  });

  it('says that Issue needs a key name', async () => {
    await openIssue();
    expect(screen.getByTestId('confirm-issue-key')).toBeDisabled();
    expect(screen.getByTestId('confirm-issue-key')).toHaveAccessibleDescription('Still needed: Key name');
    type('Key name', 'Nightly');
    expect(screen.getByTestId('confirm-issue-key')).toBeEnabled();
  });
});

describe('the expiry of a principal', () => {
  it('is not removed by a half-typed date', async () => {
    await renderPage(principal({ expiresAt: FUTURE }));
    fireEvent.click(screen.getByText('Edit'));
    const field = screen.getByLabelText('Expires at');
    fireEvent.change(field, { target: { value: '' } });
    Object.defineProperty(field, 'validity', { value: { badInput: true } });
    fireEvent.click(screen.getByTestId('save-principal'));
    expect(await screen.findByText('Pick a full date and time, or clear the field.')).toBeInTheDocument();
    expect(field).toBeInvalid();
    expect(mocks.fetchWithAuth.mock.calls.filter(([, init]) => init?.method)).toEqual([]);
  });
});

describe('expiry and rate limit of a new key', () => {
  it('sends neither when both are left empty', async () => {
    await openIssue();
    type('Key name', 'Nightly');
    issue();
    await screen.findByText(ONE_TIME);
    expect(posted()).toEqual([{ name: 'Nightly' }]);
  });

  it('sends the instant picked and the number typed', async () => {
    await openIssue();
    type('Key name', 'Nightly');
    type(/^Expires at/, '2090-03-04T10:30');
    type(/^Rate limit/, '10000');
    issue();
    await screen.findByText(ONE_TIME);
    expect(posted()).toEqual([{
      name: 'Nightly', expiresAt: new Date('2090-03-04T10:30').toISOString(), rateLimit: 10000,
    }]);
  });

  it.each(['0', '10001', '1.5'])('refuses a rate limit of %s and says the limits', async (value) => {
    await openIssue();
    type('Key name', 'Nightly');
    type(/^Rate limit/, value);
    issue();
    expect(await screen.findByText('Enter a whole number from 1 to 10,000.')).toBeInTheDocument();
    expect(screen.getByLabelText(/^Rate limit/)).toBeInvalid();
    expect(posted()).toEqual([]);
  });

  it('refuses an expiry in the past', async () => {
    await openIssue();
    type('Key name', 'Nightly');
    type(/^Expires at/, '2020-03-04T10:30');
    issue();
    expect(await screen.findByText('Pick a full date and time in the future.')).toBeInTheDocument();
    expect(posted()).toEqual([]);
  });

  it('does not read a half-typed date as "no expiry"', async () => {
    await openIssue();
    type('Key name', 'Nightly');
    Object.defineProperty(screen.getByLabelText(/^Expires at/), 'validity', { value: { badInput: true } });
    issue();
    expect(await screen.findByText('Pick a full date and time in the future.')).toBeInTheDocument();
    expect(posted()).toEqual([]);
  });

  it('starts empty for the next key', async () => {
    await openIssue();
    type(/^Rate limit/, '5');
    fireEvent.click(screen.getByText('Cancel'));
    fireEvent.click(screen.getByTestId('issue-key-p1'));
    expect(screen.getByLabelText(/^Rate limit/)).toHaveValue(null);
  });
});

describe('a new key that could not be copied', () => {
  async function reveal() {
    await openIssue();
    type('Key name', 'Nightly');
    issue();
    return screen.findByText(ONE_TIME);
  }

  it.each([
    ['is refused', () => writeText.mockRejectedValue(new Error('denied'))],
    ['is missing', () => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })],
  ])('says so and keeps the key when the clipboard %s', async (_label, breakIt) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const shown = await reveal();
    breakIt();
    fireEvent.click(screen.getByTestId('copy-key'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The key was not copied');
    expect(alert.textContent).not.toContain(ONE_TIME);
    expect(shown).toHaveTextContent(ONE_TIME);
    expect(JSON.stringify([log.mock.calls, mocks.showToast.mock.calls])).not.toContain(ONE_TIME);
  });

  it('takes the message away once a copy works', async () => {
    await reveal();
    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByTestId('copy-key'));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByTestId('copy-key'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByTestId('copy-key')).toHaveTextContent('Copied');
  });
});

it('the columns of the keys table keep a space between them', async () => {
  await renderPage();
  const table = screen.getByRole('table');
  // jsdom has no layout: each cell but the last has its own space, so a narrow table scrolls in its box.
  for (const cell of within(table).getAllByRole('columnheader').slice(0, -1)) expect(cell).toHaveClass('pr-4', 'whitespace-nowrap');
  for (const cell of within(table).getAllByRole('cell').slice(0, -1)) expect(cell).toHaveClass('pr-4');
});

it('Issue key and Rotate on a disabled principal say the same', async () => {
  await renderPage(principal({ status: 'disabled' }));
  const why = screen.getByTestId('issue-key-p1').parentElement!.title;
  expect(why).not.toBe('');
  expect(screen.getByTestId('rotate-key-k1').parentElement).toHaveAttribute('title', why);
});
