import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));

// jsdom has no layout: what it is asked to show is all that can be seen here.
const scrollWithinNearest = vi.fn();
vi.mock('../../lib/scrollWithin', () => ({ scrollWithinNearest: (...args: unknown[]) => scrollWithinNearest(...args) }));

// Exercise the real runAction wrapper so these endpoint tests also verify
// operator-visible success feedback.
import { useAuthStore } from '../../stores/auth';
import TrustQueue from './TrustQueue';
import { adminRow, adminRowAction } from './adminListTestKit';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

const card = {
  partner: {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme-msp',
    plan: 'professional',
    status: 'active',
    trustState: 'probation',
  },
  signup: { ip: '203.0.113.10', ipClass: 'datacenter', asn: 64500 },
  emailDomain: { domain: 'acme.example', ageDays: null, hasMx: true },
  identity: {
    userName: 'Alex Admin',
    userEmail: 'alex@acme.example',
    cardholderName: 'Alex Admin',
    namesMatch: true,
  },
  billing: { distinctPaymentMethods: 1, failedAttempts: 2, region: 'US-CO' },
  devices: [{
    hostname: 'ACME-LAPTOP',
    enrollmentIpClass: 'residential',
    isVirtual: false,
    enrollmentIp: '198.51.100.2',
  }],
  denials24h: 3,
  sendingDomains: [
    { domain: 'mail.acme.example', status: 'verified', verifiedAt: '2026-09-01T00:00:00.000Z' },
  ],
  matchedSuspendedAxes: ['email_domain'],
};

const row = {
  id: 'partner-1',
  name: 'Acme MSP',
  slug: 'acme-msp',
  plan: 'professional',
  status: 'active',
  trustState: 'probation',
  trustReason: 'New partner review',
  trustChangedAt: '2026-09-01T12:00:00Z',
  trustReviewRequestedAt: '2026-09-02T12:00:00Z',
  createdAt: '2026-08-30T12:00:00Z',
  signupIp: '203.0.113.10',
  signupIpClass: 'datacenter',
  signupIpAsn: 64500,
  deviceCount: 1,
  card,
};

function queueResponse(partners = [row], nextCursor: string | null = null) {
  return jsonResponse({ partners, nextCursor });
}

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchWithAuth.mockReset();
  showToast.mockReset();
  vi.restoreAllMocks();
  vi.spyOn(window, 'prompt').mockImplementation(() => { throw new Error('A browser window asked'); });
});

/** The rows stand in the table and, for a phone, as cards: what the table shows. */
const inTable = () => within(screen.getAllByRole('table')[0]!);
const isThere = (name: string) => screen.queryAllByText(name).length > 0;
const firstRow = () => inTable().getAllByRole('row')[1]!;
const press = (action: string) => fireEvent.click(adminRowAction(firstRow(), action)!);
const posts = () => fetchWithAuth.mock.calls.filter(([, options]) => options);
const confirmButton = () => screen.getByTestId('trust-queue-action-confirm');
/** Opens the window of a row's action and fills it in. */
async function fillIn(action: 'Approve' | 'Restrict' | 'Suspend', reason: string, email?: string) {
  press(action);
  fireEvent.change(await screen.findByTestId('trust-queue-action-reason'), { target: { value: reason } });
  if (email !== undefined) fireEvent.change(screen.getByTestId('trust-queue-action-email'), { target: { value: email } });
}
async function send(action: 'Approve' | 'Restrict' | 'Suspend', reason: string, email?: string) {
  await fillIn(action, reason, email);
  fireEvent.click(confirmButton());
}

describe('TrustQueue', () => {
  it('renders queue rows with the operator summary fields', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());

    render(<TrustQueue />);

    expect(await adminRow('Acme MSP')).toBeTruthy();
    expect(inTable().getByText('professional')).toBeTruthy();
    expect(inTable().getByText('probation')).toBeTruthy();
    expect(inTable().getByText('New partner review')).toBeTruthy();
    expect(inTable().getByText('datacenter')).toBeTruthy();
    expect(inTable().getByText('ASN 64500')).toBeTruthy();
    expect(fetchWithAuth).toHaveBeenCalledWith('/admin/trust/queue?limit=50&card=1');
  });

  it('leaves the line of the ASN out when there is no number', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse([{ ...row, signupIpAsn: null as never }]));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(inTable().getByText('datacenter')).toBeTruthy();
    expect(screen.queryByText(/ASN/)).toBeNull();
  });

  it('expands the preloaded evidence card inline', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    fireEvent.click(inTable().getByTestId('trust-queue-expand-partner-1'));

    expect(inTable().getByTestId('trust-queue-card-partner-1')).toBeTruthy();
    expect(inTable().getAllByText('Alex Admin')).toHaveLength(2);
    expect(inTable().getByText('ACME-LAPTOP')).toBeTruthy();
    expect(inTable().getByText('Email domain')).toBeTruthy();
  });

  it.each([
    ['approve', 'Approve', '/admin/partners/partner-1/trust/promote', { reason: 'Reviewed and approved' }, 'Partner approved'],
    ['restrict', 'Restrict', '/admin/partners/partner-1/trust/restrict', { reason: 'Risk needs more review' }, 'Partner restricted'],
  ] as const)('runs the %s flow through the correct endpoint', async (_action, label, endpoint, expectedBody, toast) => {
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse());
      if (url === endpoint && options.method === 'POST') return Promise.resolve(jsonResponse({ success: true }));
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    await send(label, expectedBody.reason);

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
      expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual(expectedBody);
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: toast, type: 'success' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks for the reason and the email in one window before suspending', async () => {
    const endpoint = '/admin/partners/partner-1/suspend-for-abuse';
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse());
      if (url === endpoint && options.method === 'POST') return Promise.resolve(jsonResponse({ success: true, status: 'suspended' }));
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    await send('Suspend', 'Confirmed abusive activity', 'operator@example.com');

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
      expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual({
        reason: 'Confirmed abusive activity',
        confirmEmail: 'operator@example.com',
      });
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'Partner suspended', type: 'success' }));
  });

  it('loads the next cursor and appends rows', async () => {
    const secondRow = {
      ...row,
      id: 'partner-2',
      name: 'Beta IT',
      slug: 'beta-it',
      card: { ...card, partner: { ...card.partner, id: 'partner-2', name: 'Beta IT', slug: 'beta-it' } },
    };
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/admin/trust/queue?limit=50&card=1') return Promise.resolve(queueResponse([row], 'next/page'));
      if (url === '/admin/trust/queue?limit=50&card=1&cursor=next%2Fpage') return Promise.resolve(queueResponse([secondRow]));
      throw new Error(`Unexpected request: GET ${url}`);
    });
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    expect(await adminRow('Beta IT')).toBeTruthy();
    expect(isThere('Acme MSP')).toBe(true);
  });

  describe('with a further page', () => {
    const FIRST = '/admin/trust/queue?limit=50&card=1';
    const second = { ...row, id: 'partner-2', name: 'Beta IT', slug: 'beta-it' };
    const third = { ...row, id: 'partner-3', name: 'Gamma IT', slug: 'gamma-it' };
    const reads = () => fetchWithAuth.mock.calls.filter(([, options]) => !options).map(([url]) => url);

    /** Pages by cursor; a function decides anew on each read. Approve always succeeds. */
    function serve(pages: Record<string, () => Response>) {
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return Promise.resolve(jsonResponse({ success: true }));
        const page = pages[url.slice(FIRST.length).replace('&cursor=', '')];
        if (!page) throw new Error(`Unexpected request: GET ${url}`);
        return Promise.resolve(page());
      });
    }

    async function approveOnlyRow() {
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      await send('Approve', 'known partner');
    }

    it('reads on when the last loaded partner leaves the queue', async () => {
      serve({ '': () => queueResponse([row], 'c2'), c2: () => queueResponse([second]) });
      await approveOnlyRow();
      expect(await adminRow('Beta IT')).toBeInTheDocument();
      expect(screen.queryByTestId('trust-queue-empty')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    });

    it('reads past a page that comes back empty', async () => {
      serve({ '': () => queueResponse([], 'c2'), c2: () => queueResponse([], 'c3'), c3: () => queueResponse([third]) });
      render(<TrustQueue />);
      expect(await adminRow('Gamma IT')).toBeInTheDocument();
      expect(screen.queryByTestId('trust-queue-empty')).toBeNull();
    });

    it('says the queue is empty only once no page is left', async () => {
      serve({ '': () => queueResponse([row], 'c2'), c2: () => queueResponse([]) });
      await approveOnlyRow();
      expect(await screen.findByTestId('trust-queue-empty')).toBeInTheDocument();
    });

    it('does not say the queue is empty, and does not read in a loop, when reading on fails', async () => {
      let fail = true;
      serve({ '': () => queueResponse([row], 'c2'), c2: () => (fail ? jsonResponse({}, 500) : queueResponse([second])) });
      await approveOnlyRow();
      const retry = await screen.findByTestId('trust-queue-more-error-retry');
      expect(screen.queryByTestId('trust-queue-empty')).toBeNull();
      expect(reads()).toEqual([FIRST, `${FIRST}&cursor=c2`]);

      fail = false;
      fireEvent.click(retry);
      expect(await adminRow('Beta IT')).toBeInTheDocument();
    });

    it('a Load more that fails keeps the rows', async () => {
      serve({ '': () => queueResponse([row], 'c2'), c2: () => jsonResponse({}, 500) });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      expect(await screen.findByTestId('trust-queue-more-error')).toBeInTheDocument();
      expect(isThere('Acme MSP')).toBe(true);
    });

    it.each([401, 403])('a Load more that is refused with %i ends the page like the first read: no rows, no actions, no error below', async (status) => {
      serve({ '': () => queueResponse([row], 'c2'), c2: () => jsonResponse({ error: 'forbidden' }, status) });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      press('Approve');
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByText('Load more'));
      expect(await screen.findByTestId('trust-queue-requires-platform-admin')).toBeInTheDocument();
      expect(isThere('Acme MSP')).toBe(false);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByTestId('trust-queue-more-error')).toBeNull();
    });

    it.each([
      ['with partners', () => queueResponse([second])],
      ['with an error', () => jsonResponse({}, 500)],
    ])('a Load more that answers %s after an action was refused brings nothing back', async (_how, late) => {
      let answer: (page: Response) => void = () => {};
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return Promise.resolve(jsonResponse({ error: 'No' }, 403));
        if (url === FIRST) return Promise.resolve(queueResponse([row], 'c2'));
        return new Promise<Response>((resolve) => { answer = resolve; });
      });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      await send('Approve', 'known partner');
      await screen.findByTestId('trust-queue-requires-platform-admin');
      await act(async () => answer(late()));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(screen.getByTestId('trust-queue-requires-platform-admin')).toBeInTheDocument();
      expect(screen.queryByRole('table')).toBeNull();
      expect(isThere('Beta IT')).toBe(false);
    });

    it('a failure that stands in a window is told in a toast when the page ends under it', async () => {
      let refuse: (answer: Response) => void = () => {};
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return Promise.resolve(jsonResponse({ error: 'It did not work' }, 500));
        return url === FIRST ? Promise.resolve(queueResponse([row], 'c2')) : new Promise<Response>((resolve) => { refuse = resolve; });
      });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      fireEvent.click(screen.getByText('Load more'));
      await send('Restrict', 'needs a closer look');
      expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('It did not work');
      expect(showToast).not.toHaveBeenCalled();
      await act(async () => refuse(jsonResponse({ error: 'forbidden' }, 403)));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('alert')).toHaveTextContent('Only platform administrators can open this page.');
      expect(showToast.mock.calls).toEqual([[{ message: 'It did not work', type: 'error' }]]);
    });

    it('an action that fails after the page ended is told in a toast, for its window is gone', async () => {
      let refuse: (answer: Response) => void = () => {};
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return new Promise<Response>((resolve) => { refuse = resolve; });
        return Promise.resolve(url === FIRST ? queueResponse([row], 'c2') : jsonResponse({ error: 'forbidden' }, 403));
      });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      await send('Restrict', 'needs a closer look');
      fireEvent.click(screen.getByText('Load more'));
      await screen.findByTestId('trust-queue-requires-platform-admin');
      await act(async () => refuse(jsonResponse({ error: 'It did not work' }, 500)));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'It did not work', type: 'error' }));
    });

    it('reads a page once when the last row leaves while Load more is under way', async () => {
      let answer: (page: Response) => void = () => {};
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return Promise.resolve(jsonResponse({ success: true }));
        if (url === FIRST) return Promise.resolve(queueResponse([row], 'c2'));
        return new Promise<Response>((resolve) => { answer = resolve; });
      });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      await send('Approve', 'known partner');
      await waitFor(() => expect(isThere('Acme MSP')).toBe(false));
      answer(queueResponse([second]));
      expect(await adminRow('Beta IT')).toBeInTheDocument();
      expect(reads()).toEqual([FIRST, `${FIRST}&cursor=c2`]);
    });

    it('Retry after a failed Load more reads the same page, not the first one', async () => {
      let fail = true;
      serve({ '': () => queueResponse([row], 'c2'), c2: () => (fail ? jsonResponse({}, 500) : queueResponse([second])) });
      render(<TrustQueue />);
      await adminRow('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      const retry = await screen.findByTestId('trust-queue-more-error-retry');
      fail = false;
      fireEvent.click(retry);
      expect(await adminRow('Beta IT')).toBeInTheDocument();
      expect(isThere('Acme MSP')).toBe(true);
      expect(screen.queryByTestId('trust-queue-more-error')).toBeNull();
      expect(reads()).toEqual([FIRST, `${FIRST}&cursor=c2`, `${FIRST}&cursor=c2`]);
    });
  });

  it('shows the platform-admin message for a 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ error: 'platform admin access required' }, 403));

    render(<TrustQueue />);

    expect(await screen.findByText('Only platform administrators can open this page.')).toBeTruthy();
  });

  it.each([
    ['Approve', 8, 'trust/promote'],
    ['Restrict', 8, 'trust/restrict'],
    ['Suspend', 10, 'suspend-for-abuse'],
  ] as const)('%s says the least length of the reason (%i) first, and goes only with it', async (action, least, path) => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) => Promise.resolve(options ? jsonResponse({ success: true }) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    // Spaces around it do not count, as on the server.
    await fillIn(action, `  ${'x'.repeat(least - 1)}  `, action === 'Suspend' ? 'operator@example.com' : undefined);
    expect(screen.getByLabelText('Reason')).toHaveAccessibleDescription(`At least ${least} characters.`);
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirmButton());
    expect(posts()).toEqual([]);
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Reason')).toHaveValue(`  ${'x'.repeat(least - 1)}  `);

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'x'.repeat(least) } });
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(confirmButton());
    await waitFor(() => expect(posts().map(([url]) => url)).toEqual([`/admin/partners/partner-1/${path}`]));
  });

  it('Suspend waits for the email too; the other actions do not ask for it', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await fillIn('Suspend', 'Confirmed abusive activity', '  ');
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(screen.getByTestId('trust-queue-action-email'), { target: { value: 'operator@example.com' } });
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'false');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    for (const action of ['Approve', 'Restrict'] as const) {
      press(action);
      await screen.findByTestId('trust-queue-action-reason');
      expect(screen.queryByTestId('trust-queue-action-email')).toBeNull();
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    }
  });

  it('an email that the server refuses is told in the window, and nothing typed is lost', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ error: 'confirmEmail must match your account email' }, 400) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send('Suspend', 'Confirmed abusive activity', 'someone@example.com');
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('confirmEmail must match your account email');
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByTestId('trust-queue-action-reason')).toHaveValue('Confirmed abusive activity');
    expect(screen.getByTestId('trust-queue-action-email')).toHaveValue('someone@example.com');
    fireEvent.change(screen.getByTestId('trust-queue-action-email'), { target: { value: 'operator@example.com' } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(JSON.parse((posts()[1]![1] as RequestInit).body as string)).toEqual({ reason: 'Confirmed abusive activity', confirmEmail: 'operator@example.com' });
  });

  it('on a low screen, where the text of the window scrolls, a refusal is brought into view', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ error: 'confirmEmail must match your account email' }, 400) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send('Suspend', 'Confirmed abusive activity', 'someone@example.com');
    const refusal = await within(screen.getByRole('dialog')).findByRole('alert');
    await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledWith(refusal, { block: 'center' }));
    // The same refusal a second time is shown again.
    fireEvent.click(confirmButton());
    await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(2));
  });

  it('a suspension that was not finished everywhere says that the partner is suspended, and the row shows it', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ error: 'partial_suspend', status: 'suspended' }, 500) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send('Suspend', 'Confirmed abusive activity', 'operator@example.com');
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(/is suspended, but/);
    expect(inTable().getByTestId('trust-queue-account-partner-1')).toHaveTextContent('Account suspended');
  });

  it('after Suspend the account is suspended, and the trust state keeps its reason and its time', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ success: true, status: 'suspended' }) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    const cells = () => within(firstRow()).getAllByRole('cell').map((cell) => cell.textContent);
    const before = cells();
    expect(screen.queryByTestId('trust-queue-account-partner-1')).toBeNull();
    await send('Suspend', 'Confirmed abusive activity', 'operator@example.com');
    await waitFor(() => expect(inTable().getByTestId('trust-queue-account-partner-1')).toHaveTextContent('Account suspended'));
    expect(within(screen.getByTestId('trust-queue-cards')).getByTestId('trust-queue-account-partner-1')).toHaveTextContent('Account suspended');
    expect(firstRow()).toHaveTextContent('New partner review');
    expect(firstRow()).not.toHaveTextContent('Confirmed abusive activity');
    // Only the cell with the name says something new.
    expect(cells().filter((text, i) => text !== before[i])).toEqual([expect.stringContaining('Account suspended')]);
  });

  it('after Restrict the reason reads as it does once the queue was read again, and not as it was typed', async () => {
    let stored = { ...row };
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse([stored]));
      stored = { ...row, trustState: 'restricted', trustReason: 'admin:restrict' };
      return Promise.resolve(jsonResponse({ success: true, trustState: 'restricted' }));
    });
    const { unmount } = render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send('Restrict', 'Risk needs more review');
    const reason = () => within(firstRow()).getAllByRole('cell').map((cell) => cell.textContent).find((text) => /administrator|admin:|Risk/.test(text ?? ''));
    await waitFor(() => expect(reason()).toBe('Restricted by a platform administrator'));
    unmount();
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(reason()).toBe('Restricted by a platform administrator');
  });

  it('a partner who was suspended before says so too, and an account state that the page does not know is shown as it is', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse([{ ...row, status: 'suspended' }, { ...row, id: 'partner-2', name: 'Beta IT', status: 'on_ice' }]));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(inTable().getByTestId('trust-queue-account-partner-1')).toHaveTextContent('Account suspended');
    expect(inTable().getByTestId('trust-queue-account-partner-2')).toHaveTextContent('on_ice');
  });

  it.each([
    ['its subscription', { billingCancelFailed: true }, /could not be canceled.*Cancel it in Stripe/],
    ['its open checkouts', { billingCheckoutsCloseFailed: true }, /checkouts could not be closed/],
    ['remote sessions', { remoteSessionTeardownFailures: 2 }, /remote sessions of 2 users could not be ended/],
  ])('a suspension that could not end %s says so, and the message stays', async (_what, left, text) => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ status: 'suspended', remoteSessionTeardownFailures: 0, ...left }) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send('Suspend', 'Confirmed abusive activity', 'operator@example.com');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', duration: 0, message: expect.stringMatching(text) }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['Approve', 'Restrict', 'Suspend'] as const)('Enter in a field of %s sends nothing', async (action) => {
    const user = userEvent.setup();
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await fillIn(action, 'A reason that is long enough', action === 'Suspend' ? 'operator@example.com' : undefined);
    for (const field of within(screen.getByRole('dialog')).getAllByRole('textbox')) {
      await user.click(field);
      await user.keyboard('{Enter}');
    }
    expect(posts()).toEqual([]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('a second press while it is on its way sends nothing more', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) => (options ? new Promise(() => {}) : Promise.resolve(queueResponse())));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send('Suspend', 'Confirmed abusive activity', 'operator@example.com');
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirmButton()).toHaveAttribute('aria-busy', 'true'));
    fireEvent.click(confirmButton());
    expect(posts()).toHaveLength(1);
  });

  it.each([
    ['Approve', 401], ['Approve', 403], ['Restrict', 401], ['Restrict', 403], ['Suspend', 401], ['Suspend', 403],
  ] as const)('%s answered with %i ends the page when no second factor is asked for, and a 403 says why', async (action, status) => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ error: 'platform admin access required' }, status) : queueResponse()));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    await send(action, 'Valid reason of sufficient length', action === 'Suspend' ? 'operator@example.com' : undefined);
    expect(await screen.findByText(status === 401 ? 'Sign in as a platform admin' : 'Only platform administrators can open this page.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(showToast.mock.calls).toEqual(status === 403 ? [[{ message: 'platform admin access required', type: 'error' }]] : []);
  });
});

describe("the evidence card's sending domains (W06)", () => {
  it("shows the partner's sending domains inside the expanded evidence card", async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    fireEvent.click(inTable().getByTestId('trust-queue-expand-partner-1'));
    const cardEl = inTable().getByTestId('trust-queue-card-partner-1');
    expect(within(cardEl).getByTestId('trust-queue-sending-domains-partner-1').textContent)
      .toContain('mail.acme.example');
  });
});

describe('IP classifier and promotion blockers (#11698)', () => {
  const offlineStatus = (asn: { source: string; entries: number }, current = false) => ({
    tor: { source: 'download', entries: 1200, updatedAt: '2026-11-11T00:00:00.000Z', lastError: null },
    hosting: { source: current ? 'download' : 'snapshot', entries: 700, updatedAt: '2026-11-11T00:00:00.000Z', lastError: current ? null : 'HTTP 503' },
    asn: { ...asn, updatedAt: null, lastError: null },
    current,
    reportedAt: '2026-11-11T00:05:00.000Z',
  });

  it('shows the offline baseline and warns when it is running Tor-only', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      partners: [row],
      nextCursor: null,
      classifier: { active: 'offline', offline: offlineStatus({ source: 'unavailable', entries: 0 }) },
    }));
    render(<TrustQueue />);

    const banner = await screen.findByTestId('trust-queue-classifier');
    expect(banner.textContent).toContain('Offline baseline');
    expect(banner.textContent).toContain('1,200');
    expect(screen.getByTestId('trust-queue-classifier-degraded').textContent).toContain('ASN database');
  });

  it('shows the full offline baseline without the degraded warning', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      partners: [row],
      nextCursor: null,
      classifier: { active: 'offline', offline: offlineStatus({ source: 'download', entries: 500000 }, true) },
    }));
    render(<TrustQueue />);

    expect((await screen.findByTestId('trust-queue-classifier')).textContent).toContain('500,000');
    expect(screen.queryByTestId('trust-queue-classifier-degraded')).toBeNull();
  });

  it('warns when the data is loaded but not current (snapshot or stale), and shows the source error', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      partners: [row],
      nextCursor: null,
      classifier: { active: 'offline', offline: offlineStatus({ source: 'download', entries: 500000 }, false) },
    }));
    render(<TrustQueue />);

    const degraded = await screen.findByTestId('trust-queue-classifier-degraded');
    expect(degraded.textContent).toContain('not current');
    expect(screen.getByTestId('trust-queue-classifier').textContent).toContain('HTTP 503');
  });

  it('warns when the offline classifier has published no status', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      partners: [row], nextCursor: null, classifier: { active: 'offline', offline: null },
    }));
    render(<TrustQueue />);

    expect((await screen.findByTestId('trust-queue-classifier-degraded')).textContent).toContain('No status');
  });

  it('names a keyed provider when one is configured', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      partners: [row], nextCursor: null, classifier: { active: 'ipinfo', offline: null },
    }));
    render(<TrustQueue />);

    expect((await screen.findByTestId('trust-queue-classifier')).textContent).toContain('ipinfo');
    expect(screen.queryByTestId('trust-queue-classifier-degraded')).toBeNull();
  });

  it('shows the blockers holding a probation partner and how its signup IP was classified', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      partners: [{
        ...row,
        signupIpClass: 'unknown',
        signupIpClassSource: 'offline',
        promotionBlockers: { blockers: ['card_not_settled', 'too_young'], evaluatedAt: '2026-11-11T00:00:00.000Z' },
      }],
      nextCursor: null,
      classifier: { active: 'offline', offline: null },
    }));
    render(<TrustQueue />);

    await adminRow('Acme MSP');
    const blockers = inTable().getByTestId('trust-queue-blockers-partner-1');
    expect(blockers.textContent).toContain('Card not settled');
    expect(blockers.textContent).toContain('Partner younger than 24 hours');
    expect(blockers.textContent).toContain('as of');
    expect(inTable().getByTestId('trust-queue-ip-source-partner-1').textContent).toContain('offline: nothing found');
  });

  it('says when a probation partner has not been evaluated yet', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);

    await adminRow('Acme MSP');
    expect(inTable().getByTestId('trust-queue-blockers-partner-1').textContent).toContain('Not evaluated yet');
  });
});

describe('billing fraud flag restore (billing#51)', () => {
  const restore = {
    partnerId: 'partner-1',
    restrictingFlagId: 'flag-row-1',
    previousTrustState: 'trusted',
    restrictedAt: '2026-11-18T10:00:00.000Z',
    flags: [
      { id: 'flag-row-1', kind: 'test_kind', stripeObjectId: 'obj_test_1', outcome: 'restricted', flaggedAt: null },
      { id: 'flag-row-2', kind: 'test_kind', stripeObjectId: 'obj_test_2', outcome: 'already_restricted', flaggedAt: null },
    ],
  };
  const restrictedRow = { ...row, trustState: 'restricted', trustReason: 'auto:test_reason', fraudFlagRestore: restore };
  const endpoint = '/admin/partners/partner-1/trust/fraud-flag-restore';

  it('restores with one confirmation, sending exactly the restriction\'s flag rows, and drops a row restored to trusted', async () => {
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse([restrictedRow]));
      if (url === endpoint && options.method === 'POST') {
        return Promise.resolve(jsonResponse({ success: true, trustState: 'trusted', restoredFlagIds: ['flag-row-1', 'flag-row-2'] }));
      }
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(inTable().getByTestId('trust-queue-fraud-restore-partner-1').textContent).toContain('trusted');

    press('Restore');
    fireEvent.click(await screen.findByTestId('trust-queue-restore-confirm'));

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
      expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual({ flagIds: ['flag-row-1', 'flag-row-2'] });
    });
    expect(showToast).toHaveBeenCalledWith({ message: 'Partner restored', type: 'success' });
    await waitFor(() => expect(isThere('Acme MSP')).toBe(false));
  });

  it('a partner who goes back to probation stays, and its reason says who restored it', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ success: true, trustState: 'probation' }) : queueResponse([restrictedRow])));
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    press('Restore');
    fireEvent.click(await screen.findByTestId('trust-queue-restore-confirm'));
    expect(await inTable().findByText('Restored by a platform administrator after a billing fraud flag')).toBeInTheDocument();
    expect(firstRow()).not.toHaveTextContent('auto:test_reason');
  });

  it('does nothing when the confirmation is declined', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse([restrictedRow]));
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    press('Restore');
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Restore Acme MSP?' })).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(fetchWithAuth.mock.calls.some(([url]) => url === endpoint)).toBe(false);
  });

  it('offers no Restore for a restriction that did not come from a billing fraud flag', async () => {
    const otherRestriction = { ...row, trustState: 'restricted', fraudFlagRestore: null };
    fetchWithAuth.mockResolvedValue(queueResponse([otherRestriction]));
    render(<TrustQueue />);
    await adminRow('Acme MSP');

    expect(adminRowAction(firstRow(), 'Restore')).toBeNull();
    expect(adminRowAction(firstRow(), 'Restrict')).not.toBeNull();
  });
});

describe('as a shared list', () => {
  const second = { ...row, id: 'partner-2', name: 'Beta IT', slug: 'beta-it' };
  const serve = (pages: Record<string, unknown>) => fetchWithAuth.mockImplementation((url: string, options?: RequestInit) =>
    Promise.resolve(options ? jsonResponse({ success: true }) : pages[url.split('cursor=')[1] ?? ''] as Response));

  it('says how many partners are loaded, and whether there are more', async () => {
    serve({ '': queueResponse([row], 'c2'), c2: queueResponse([second]) });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(screen.getByTestId('trust-queue-count')).toHaveTextContent('Partners loaded: 1. There are more.');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await adminRow('Beta IT');
    expect(screen.getByTestId('trust-queue-count')).toHaveTextContent('Partners in the queue: 2');
  });

  it('offers no sort and no search, which would look complete over a part', async () => {
    serve({ '': queueResponse([row], 'c2') });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    for (const head of inTable().getAllByRole('columnheader')) expect(within(head).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('a column can be hidden, all but the partner', async () => {
    serve({ '': queueResponse() });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    fireEvent.click(screen.getByTestId('trust-queue-columns-trigger'));
    fireEvent.click(within(screen.getByTestId('trust-queue-columns-option-plan')).getByRole('checkbox'));
    expect(inTable().queryByRole('columnheader', { name: 'Plan' })).toBeNull();
    expect(inTable().getByRole('columnheader', { name: 'Partner' })).toBeInTheDocument();
    expect(within(screen.getByTestId('trust-queue-columns-option-partner')).getByRole('checkbox')).toBeDisabled();
  });

  it('a phone gets a card for each partner, with the same facts, actions and evidence', async () => {
    serve({ '': queueResponse() });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    const phone = within(screen.getByTestId('trust-queue-cards'));
    const phoneCard = within(phone.getByTestId('trust-queue-cards-card-partner-1'));
    for (const fact of ['Acme MSP', 'professional', 'probation', 'New partner review', 'datacenter']) expect(phoneCard.getByText(fact)).toBeInTheDocument();
    fireEvent.click(phoneCard.getByTestId('trust-queue-expand-partner-1'));
    expect(phone.getByTestId('trust-queue-card-partner-1')).toHaveTextContent('ACME-LAPTOP');
    fireEvent.click(phoneCard.getByRole('button', { name: 'Approve Acme MSP' }));
    expect(await screen.findByRole('dialog', { name: 'Approve Acme MSP?' })).toBeInTheDocument();
  });

  it('only Approve stands beside the menu, and what harms the partner is marked in it', async () => {
    serve({ '': queueResponse() });
    render(<TrustQueue />);
    const first = within(await adminRow('Acme MSP'));
    expect(first.getAllByRole('button').map((control) => control.getAttribute('aria-label')))
      .toEqual(['Show evidence for Acme MSP', 'Approve Acme MSP', 'Actions for Acme MSP']);
    fireEvent.click(first.getByRole('button', { name: 'Actions for Acme MSP' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Restrict', 'Suspend']);
  });

  it('a partner who was restricted stays in place with the new state, and the evidence stays open', async () => {
    serve({ '': queueResponse([second, row]) });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    fireEvent.click(inTable().getByTestId('trust-queue-expand-partner-1'));
    fireEvent.click(adminRowAction(await adminRow('Acme MSP'), 'Restrict')!);
    fireEvent.change(await screen.findByTestId('trust-queue-action-reason'), { target: { value: 'needs a closer look' } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(inTable().getByTestId('trust-queue-row-partner-1')).toHaveTextContent(/restricted.*Restricted by a platform administrator/));
    expect(inTable().getByTestId('trust-queue-card-partner-1')).toBeInTheDocument();
    expect(inTable().getAllByTestId(/^trust-queue-row-/).map((tr) => tr.getAttribute('data-testid'))).toEqual(['trust-queue-row-partner-2', 'trust-queue-row-partner-1']);
    expect(fetchWithAuth.mock.calls.filter(([, options]) => !options)).toHaveLength(1);
  });

  it('a partner whose state never changed has no date for it, and does not say that a review was not requested', async () => {
    serve({ '': queueResponse([{ ...row, trustChangedAt: null, trustReviewRequestedAt: null } as never]) });
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(inTable().getAllByText('Not requested')).toHaveLength(1);
  });
});

describe('in the language of the person', () => {
  const restrictedByBilling = {
    ...row, trustState: 'restricted', signupIpClass: 'hosting', signupIpClassSource: 'offline-partial', trustChangedAt: null, trustReviewRequestedAt: null,
    fraudFlagRestore: { previousTrustState: 'trusted', restrictedAt: '2026-11-18T10:00:00Z', flags: [{ id: 'f1', kind: 'k', stripeObjectId: 'o1', outcome: 'restricted' }] },
  };
  const unknownCodes = {
    ...row, id: 'partner-2', name: 'Beta IT', trustState: 'on_watch', signupIpClass: 'satellite', signupIpClassSource: 'ipinfo', plan: 'bronze',
  };
  beforeEach(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('the page, its rows, the evidence and an action speak it', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ success: true }) : queueResponse([restrictedByBilling as never, {
        ...row, id: 'partner-3', name: 'Gamma IT', promotionBlockers: { blockers: ['too_young', 'new_rule'], evaluatedAt: '2026-11-11T00:00:00Z' },
      } as never], 'c2')));
    render(<TrustQueue />);
    await screen.findAllByText('Acme MSP');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Warteschlange für Partnervertrauen');
    fireEvent.click(inTable().getByTestId('trust-queue-expand-partner-1'));
    const page = document.body.textContent!;
    for (const english of [
      'Trust state', 'Signup IP', 'Promotion blockers', 'Review requested', 'restricted', 'Billing fraud flag', 'Not available', 'Held by restriction',
      'Tor list only', 'Partner younger', 'Not requested', 'Cardholder', 'Payment', 'No enrolled', 'Load more', 'Approve', 'as of',
    ]) expect(page).not.toContain(english);
    expect(page).toContain('new_rule');
    fireEvent.click(inTable().getByRole('button', { name: 'Acme MSP freigeben' }));
    await screen.findByRole('dialog');
  });

  it('a code that the page does not know stays visible as it is', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse([unknownCodes as never]));
    render(<TrustQueue />);
    await screen.findAllByText('Beta IT');
    for (const code of ['on_watch', 'satellite', 'ipinfo', 'bronze']) expect(inTable().getByText(code)).toBeInTheDocument();
  });

  it('a result is told in it', async () => {
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) =>
      Promise.resolve(options ? jsonResponse({ success: true, trustState: 'trusted' }) : queueResponse([restrictedByBilling as never])));
    render(<TrustQueue />);
    await screen.findAllByText('Acme MSP');
    fireEvent.click(screen.getAllByRole('button', { name: /^Aktionen für Acme MSP|Acme MSP$/ }).at(-1)!);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Wiederherstellen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Acme MSP wiederherstellen?' });
    expect(dialog).toHaveTextContent('vertrauenswürdig');
    fireEvent.click(screen.getByTestId('trust-queue-restore-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'Partner wiederhergestellt', type: 'success' }));
  });
});
