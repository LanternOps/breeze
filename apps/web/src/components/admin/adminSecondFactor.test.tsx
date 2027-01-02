/**
 * The trust queue and the sending domains, when the server wants a second factor: the page stays,
 * and the window that is open says what is missing. Only another 403 ends the page.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import SendingDomainsAdmin from './SendingDomainsAdmin';
import TrustQueue from './TrustQueue';
import { adminRow, adminRowAction } from './adminListTestKit';
import { answer, sendingDomain } from './adminPagesTestServer';

const { fetchMock, showToast, navigateTo } = vi.hoisted(() => ({ fetchMock: vi.fn(), showToast: vi.fn(), navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/navigation')>()), navigateTo }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<typeof import('../shared/Toast')>()), showToast }));

const WORDS = 'This requires a session signed in with two-factor authentication. Sign in again with your second factor.';
const AGAIN = 'You will have to type the reason again after that.';
const UNCLEAR = 'There was no clear answer, so this may have happened all the same. Look at the status of mail.acme.test in the list before you try again.';
const CODES = ['MFA_REQUIRED', 'MFA_STEP_UP_REQUIRED'];
const factorNeeded = (code = 'MFA_REQUIRED') => answer({ error: 'MFA required', code }, 403);

const partner = {
  id: 'p1', name: 'Acme MSP', slug: 'acme', plan: 'pro', status: 'active', trustState: 'probation', trustReason: null, trustChangedAt: null,
  trustReviewRequestedAt: null, createdAt: '2026-08-30T12:00:00Z', signupIp: null, signupIpClass: 'unknown', signupIpAsn: null, deviceCount: 1,
};
const restricted = {
  ...partner, trustState: 'restricted',
  fraudFlagRestore: { previousTrustState: 'trusted', restrictedAt: '2026-11-18T10:00:00Z', flags: [{ id: 'f1', kind: 'k', stripeObjectId: 'o1', outcome: 'restricted' }] },
};
const queue = (partners: unknown[], nextCursor: string | null = null) => answer({ partners, nextCursor });

/** Reads get `read`, actions get `write`; both are asked anew each time. */
function server(read: (url: string) => Response | Promise<Response>, write: () => Response | Promise<Response> = () => factorNeeded()) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => (init?.method === 'POST' ? write() : read(String(url))));
}
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const press = async (text: string, name: string): Promise<void> => {
  fireEvent.click(adminRowAction(await adminRow(text), name)!);
};

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  navigateTo.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/admin/x');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

describe('the trust queue without the second factor', () => {
  const fill = async (action: string) => {
    await press('Acme MSP', action);
    fireEvent.change(await screen.findByTestId('trust-queue-action-reason'), { target: { value: 'A reason that is long enough' } });
    if (action === 'Suspend') fireEvent.change(screen.getByTestId('trust-queue-action-email'), { target: { value: 'operator@example.com' } });
    fireEvent.click(screen.getByTestId('trust-queue-action-confirm'));
  };

  it.each(['Approve', 'Restrict', 'Suspend'].flatMap((action) => CODES.map((code) => [action, code])))(
    '%s refused with %s says so in the window, and keeps the queue and what was typed',
    async (action, code) => {
      server(() => queue([partner]), () => factorNeeded(code));
      render(<TrustQueue />);
      await fill(action!);
      const dialog = screen.getByRole('dialog');
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(WORDS);
      expect(screen.queryByTestId('trust-queue-requires-platform-admin')).toBeNull();
      await adminRow('Acme MSP');
      expect(screen.getByTestId('trust-queue-action-reason')).toHaveValue('A reason that is long enough');
      expect(showToast).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['Restore', (): Promise<void> => press('Acme MSP', 'Restore'), 'restore'],
    ['the override', (): Promise<void> => fill('Approve'), 'override'],
  ] as const)('%s refused for it says so in the window; another 403 ends the page, and a toast says why', async (_what, open, kind) => {
    let refusal = () => factorNeeded();
    server(() => queue([restricted]), () => refusal());
    render(<TrustQueue />);
    await open();
    fireEvent.click(await screen.findByTestId(`trust-queue-${kind}-confirm`));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(WORDS);
    expect(showToast).not.toHaveBeenCalled();
    await adminRow('Acme MSP');

    refusal = () => answer({ error: 'platform admin access required' }, 403);
    fireEvent.click(screen.getByTestId(`trust-queue-${kind}-confirm`));
    expect(await screen.findByTestId('trust-queue-requires-platform-admin')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(showToast.mock.calls).toEqual([[{ message: 'platform admin access required', type: 'error' }]]);
  });

  it.each([
    ['Restrict', 'action', true], ['Suspend', 'action', true], ['the override', 'override', true], ['Restore', 'restore', false],
  ] as const)('%s offers to sign in again, and says that a typed reason is lost by it', async (what, kind, typed) => {
    server(() => queue([kind === 'action' ? partner : restricted]));
    render(<TrustQueue />);
    if (kind === 'restore') await press('Acme MSP', 'Restore');
    else await fill(what === 'the override' ? 'Approve' : what);
    if (kind !== 'action') fireEvent.click(await screen.findByTestId(`trust-queue-${kind}-confirm`));
    const alert = await within(screen.getByRole('dialog')).findByRole('alert');
    if (typed) expect(alert).toHaveTextContent(AGAIN);
    else expect(alert).not.toHaveTextContent(AGAIN);
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(within(alert).getByRole('button', { name: 'Sign in again' }));
    expect(navigateTo.mock.calls).toEqual([['/login?next=%2Fadmin%2Fx']]);
  });

  it('offers no sign-in, and says nothing of the reason, for an account without a password or another refusal', async () => {
    useAuthStore.setState({ user: { id: 'u1', hasPassword: false } as never });
    let refusal = () => factorNeeded();
    server(() => queue([partner]), () => refusal());
    render(<TrustQueue />);
    await fill('Restrict');
    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByRole('alert')).toHaveTextContent(WORDS);
    expect(dialog.getByRole('alert')).not.toHaveTextContent(AGAIN);
    expect(dialog.queryByRole('button', { name: 'Sign in again' })).toBeNull();

    useAuthStore.setState({ user: { id: 'u1' } as never });
    refusal = () => answer({ error: 'not now' }, 409);
    fireEvent.click(screen.getByTestId('trust-queue-action-confirm'));
    await waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(/^not now$/));
  });

  it('after signing in again elsewhere, the same window sends the same words', async () => {
    let ok = false;
    server(() => queue([partner]), () => (ok ? answer({ success: true }) : factorNeeded()));
    render(<TrustQueue />);
    await fill('Restrict');
    await within(screen.getByRole('dialog')).findByRole('alert');
    ok = true;
    fireEvent.click(screen.getByTestId('trust-queue-action-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes()[1]![1].body).toBe(writes()[0]![1].body);
  });

  it('Load more refused for it keeps the rows and the open window, and can be tried again', async () => {
    let ok = false;
    server((url) => {
      if (!url.includes('cursor=')) return queue([partner], 'c2');
      return ok ? queue([{ ...partner, id: 'p2', name: 'Beta IT' }]) : factorNeeded();
    });
    render(<TrustQueue />);
    await press('Acme MSP', 'Restrict');
    fireEvent.change(await screen.findByTestId('trust-queue-action-reason'), { target: { value: 'half a' } });
    fireEvent.click(screen.getByText('Load more'));
    expect(await screen.findByTestId('trust-queue-more-error')).toHaveTextContent(WORDS);
    expect(screen.queryByTestId('trust-queue-requires-platform-admin')).toBeNull();
    expect(screen.getByTestId('trust-queue-action-reason')).toHaveValue('half a');
    ok = true;
    fireEvent.click(screen.getByTestId('trust-queue-more-error-retry'));
    await adminRow('Beta IT');
  });

  it('a first read refused for it names it, and is no lost access', async () => {
    let ok = false;
    server(() => (ok ? queue([partner]) : factorNeeded()));
    render(<TrustQueue />);
    expect(await screen.findByTestId('trust-queue-error')).toHaveTextContent(WORDS);
    ok = true;
    fireEvent.click(screen.getByTestId('trust-queue-error-retry'));
    await adminRow('Acme MSP');
  });
});

describe('the sending domains without the second factor', () => {
  const domains = (over: Record<string, unknown> = {}) => answer({ data: [sendingDomain(over)], total: 1 });
  const confirm = async () => fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));

  it.each(['Suspend', 'Force release'].flatMap((action) => CODES.map((code) => [action, code])))(
    '%s refused with %s says so in the window, and the list stays',
    async (action, code) => {
      let ok = false;
      server(() => domains(), () => (ok ? answer({ success: true, status: 'suspended' }) : factorNeeded(code)));
      render(<SendingDomainsAdmin />);
      await press('mail.acme.test', action!);
      await confirm();
      expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(WORDS);
      expect(screen.queryByTestId('sending-domains-admin-requires-platform-admin')).toBeNull();
      await adminRow('mail.acme.test');
      expect(showToast).not.toHaveBeenCalled();

      ok = true;
      await confirm();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it('"Sign in again" in the window goes to the sign-in page, which brings the person back to this page of the list', async () => {
    window.history.replaceState(null, '', '/admin/sending-domains#page=1&size=50');
    server(() => domains());
    render(<SendingDomainsAdmin />);
    await press('mail.acme.test', 'Suspend');
    await confirm();
    fireEvent.click(await within(screen.getByRole('dialog')).findByRole('button', { name: 'Sign in again' }));
    expect(navigateTo.mock.calls).toEqual([[`/login?next=${encodeURIComponent(window.location.pathname + window.location.hash)}`]]);
    expect(window.location.hash).toContain('size=50');
  });

  it.each([
    ['409', () => answer({ error: 'The domain is being removed.' }, 409), 'The domain is being removed.'],
    ['404 with a code', () => answer({ error: 'not_found', message: 'Sending domain not found.' }, 404), 'This domain is no longer here. It may have been released already.'],
    ['500', () => answer({ error: 'Internal Server Error' }, 500), UNCLEAR],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), UNCLEAR],
  ] as const)('Suspend refused with %s says why in the window, which stays and can be sent again', async (_what, refuse, words) => {
    let ok = false;
    server(() => domains(), () => (ok ? answer({ success: true, status: 'suspended' }) : refuse()));
    render(<SendingDomainsAdmin />);
    await press('mail.acme.test', 'Suspend');
    await confirm();
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words);
    expect(within(dialog).queryByRole('button', { name: 'Sign in again' })).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
    // The row may not be as it is shown: it is read again, under the window that keeps the focus.
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST')).toHaveLength(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);

    ok = true;
    await confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes()).toHaveLength(2);
  });

  it('the refusal is not there when the next question opens', async () => {
    server(() => domains());
    render(<SendingDomainsAdmin />);
    await press('mail.acme.test', 'Suspend');
    await confirm();
    await within(screen.getByRole('dialog')).findByRole('alert');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await press('mail.acme.test', 'Force release');
    expect(within(await screen.findByRole('dialog')).queryByRole('alert')).toBeNull();
  });

  it.each(['Suspend', 'Force release'])('the window of %s opens on Cancel: Enter sends nothing', async (action) => {
    server(() => domains());
    render(<SendingDomainsAdmin />);
    await press('mail.acme.test', action);
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' })).toHaveFocus());
  });

  it('what stands in the window is told in a toast when the page ends under it', async () => {
    let release: (response: Response) => void = () => {};
    let allowed = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return url.endsWith('/unsuspend') ? new Promise<Response>((resolve) => { release = resolve; }) : factorNeeded();
      return allowed
        ? answer({ data: [sendingDomain({ id: 'd1', domain: 'one.test', status: 'suspended' }), sendingDomain({ id: 'd2', domain: 'two.test' })], total: 2 })
        : answer({ error: 'No' }, 403);
    });
    render(<SendingDomainsAdmin />);
    await press('one.test', 'Unsuspend');
    await press('two.test', 'Suspend');
    await confirm();
    await within(screen.getByRole('dialog')).findByRole('alert');
    showToast.mockReset();
    allowed = false;
    await act(async () => release(answer({ success: true, status: 'pending' })));
    expect(await screen.findByTestId('sending-domains-admin-requires-platform-admin')).toBeInTheDocument();
    expect(showToast.mock.calls.filter(([toast]) => toast.type === 'error')).toEqual([[{ message: WORDS, type: 'error' }]]);
  });

  it('Unsuspend, which has no window, says it in a toast', async () => {
    server(() => domains({ status: 'suspended' }));
    render(<SendingDomainsAdmin />);
    await press('mail.acme.test', 'Unsuspend');
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = showToast.mock.calls[0]![0];
    expect(toast).toEqual({ type: 'warning', message: WORDS, duration: 10_000, action: { label: 'Sign in again', onClick: expect.any(Function) } });
    toast.action.onClick();
    expect(navigateTo.mock.calls).toEqual([[`/login?next=${encodeURIComponent(window.location.pathname + window.location.hash)}`]]);
    expect(screen.queryByTestId('sending-domains-admin-requires-platform-admin')).toBeNull();
    await adminRow('mail.acme.test');
  });

  it('says it in a toast when the page is gone', async () => {
    let refuse: (response: Response) => void = () => {};
    server(() => domains(), () => new Promise<Response>((resolve) => { refuse = resolve; }));
    const { unmount } = render(<SendingDomainsAdmin />);
    await press('mail.acme.test', 'Suspend');
    await confirm();
    await waitFor(() => expect(writes()).toHaveLength(1));
    unmount();
    await act(async () => refuse(factorNeeded()));
    await waitFor(() => expect(showToast.mock.calls).toEqual([[{ message: WORDS, type: 'error' }]]));
  });

  it('another 403 ends the page, and a toast says why', async () => {
    server(() => domains(), () => answer({ error: 'platform admin access required' }, 403));
    render(<SendingDomainsAdmin />);
    await press('mail.acme.test', 'Suspend');
    await confirm();
    expect(await screen.findByTestId('sending-domains-admin-requires-platform-admin')).toBeInTheDocument();
    expect(showToast.mock.calls).toEqual([[{ message: 'platform admin access required', type: 'error' }]]);
  });

  it('a page of the list refused for it names it, and can be tried again', async () => {
    let ok = true;
    server((url) => (ok ? answer({ data: [sendingDomain({ id: url.includes('offset=50') ? 'd51' : 'd1', domain: url.includes('offset=50') ? 'd51.test' : 'd1.test' })], total: 60 }) : factorNeeded()));
    render(<SendingDomainsAdmin />);
    await adminRow('d1.test');
    ok = false;
    fireEvent.click(screen.getByTestId('sending-domains-admin-pager-next'));
    expect(await screen.findByTestId('sending-domains-admin-state-error')).toHaveTextContent(WORDS);
    expect(screen.queryByTestId('sending-domains-admin-requires-platform-admin')).toBeNull();
    ok = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await adminRow('d51.test');
  });
});

describe('in German', () => {
  beforeEach(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('both pages show the state of a domain in the same words', async () => {
    const said = 'mail.acme.test (verifiziert), old.acme.test (on_ice)';
    server(() => queue([{
      ...partner, trustReason: 'auto:tor_signup',
      card: {
        partner: { ...partner }, signup: { ip: null, ipClass: 'unknown', asn: null }, emailDomain: { domain: null, ageDays: null, hasMx: null },
        identity: { userName: null, userEmail: null, cardholderName: null, namesMatch: null },
        billing: { distinctPaymentMethods: 0, failedAttempts: 0, region: null }, devices: [], denials24h: 0, matchedSuspendedAxes: [],
        sendingDomains: [
          { domain: 'mail.acme.test', status: 'verified', verifiedAt: null },
          { domain: 'old.acme.test', status: 'on_ice', verifiedAt: null },
        ],
      },
    }, { ...partner, id: 'p2', name: 'Beta IT', trustReason: 'auto:new_rule' }, { ...partner, id: 'p3', name: 'Gamma IT', trustReason: 'tor_signup' }]));
    const { unmount } = render(<TrustQueue />);
    const row = await adminRow('Acme MSP');
    expect(row).toHaveTextContent('Registrierung über Tor');
    // A code that is not known, and words that a person typed, stay as they are.
    expect(await adminRow('Beta IT')).toHaveTextContent('auto:new_rule');
    expect(await adminRow('Gamma IT')).toHaveTextContent('tor_signup');
    fireEvent.click(within(row).getByTestId('trust-queue-expand-p1'));
    expect(screen.getAllByTestId('trust-queue-sending-domains-p1')[0]).toHaveTextContent(said);
    unmount();

    server(() => answer({ data: [
      sendingDomain(),
      sendingDomain({ id: 'd2', domain: 'two.test', status: 'suspended', statusReason: 'platform_suspended' }),
      sendingDomain({ id: 'd3', domain: 'three.test', status: 'on_ice', statusReason: 'new_rule' }),
    ], total: 3 }));
    render(<SendingDomainsAdmin />);
    const status = (id: string) => screen.getAllByTestId(`sending-domains-admin-status-${id}`)[0]!.textContent;
    await adminRow('two.test');
    expect([status('d1'), status('d2'), status('d3')]).toEqual(['verifiziert', 'gesperrt (von einem Administrator)', 'on_ice (new_rule)']);
  });

  it('the window of each action, its fields and the classifier speak it', async () => {
    server(() => answer({
      partners: [partner, { ...restricted, id: 'p2', name: 'Beta IT' }], nextCursor: null,
      classifier: {
        active: 'offline',
        offline: {
          tor: { source: 'download', entries: 1200, updatedAt: '2026-11-11T00:00:00.000Z', lastError: null },
          hosting: { source: 'snapshot', entries: 700, updatedAt: '2026-11-11T00:00:00.000Z', lastError: 'HTTP 503' },
          asn: { source: 'unavailable', entries: 0, updatedAt: null, lastError: null },
          current: false, reportedAt: '2026-11-11T00:05:00.000Z',
        },
      },
    }));
    render(<TrustQueue />);
    const first = async (name: string) => within(await adminRow(name));
    const banner = await screen.findByTestId('trust-queue-classifier');
    expect(banner).toHaveTextContent('1.200');
    expect(banner).toHaveTextContent('11.11.2026');
    expect(banner).toHaveTextContent('HTTP 503');
    for (const english of ['classification', 'baseline', 'exit list', 'snapshot', 'downloaded', 'refresh failed', 'unavailable', 'addresses', 'database']) {
      expect(banner).not.toHaveTextContent(new RegExp(english, 'i'));
    }

    const windowOf = async (name: string, action: string) => {
      const row = await first(name);
      const button = row.queryByRole('button', { name: `${name} ${action}` });
      if (button) fireEvent.click(button);
      else {
        fireEvent.click(row.getAllByRole('button').at(-1)!);
        fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${action}$`, 'i') }));
      }
      const dialog = await screen.findByRole('dialog');
      const text = `${dialog.getAttribute('aria-label') ?? ''} ${dialog.textContent}`;
      fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      return text;
    };
    const texts = [
      await windowOf('Acme MSP', 'freigeben'), await windowOf('Beta IT', 'freigeben'),
      await windowOf('Acme MSP', 'einschränken'), await windowOf('Acme MSP', 'sperren'),
    ];
    for (const text of texts) {
      expect(text).toContain('Grund');
      for (const english of ['Approve', 'Restrict', 'Suspend', 'Reason', 'At least', 'Your own', 'becomes', 'is restricted', 'is suspended', 'stays in', 'Continue']) {
        expect(text).not.toContain(english);
      }
    }
    expect(texts[0]).toContain('Acme MSP freigeben?');
    expect(texts[1]).toContain('Weiter');
    expect(texts[2]).toContain('Acme MSP einschränken?');
    expect(texts[3]).toContain('Acme MSP sperren?');
  });
});
