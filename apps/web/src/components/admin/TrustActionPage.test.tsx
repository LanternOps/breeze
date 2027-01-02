import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));

// Exercise the real runAction wrapper; the submit assertion and the AST guard
// together prevent this high-impact mutation from becoming a bare fetch.
import TrustActionPage from './TrustActionPage';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

const CODE = 'Six-digit code from your authenticator app';

const preview = {
  valid: true as const,
  action: 'approve' as const,
  partner: {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme-msp',
    plan: 'professional',
    trustState: 'probation',
  },
  card: {
    partner: {
      id: 'partner-1',
      name: 'Acme MSP',
      slug: 'acme-msp',
      plan: 'professional',
      status: 'active',
      trustState: 'probation',
    },
    signup: { ip: '203.0.113.10', ipClass: 'hosting', asn: 64500 },
    emailDomain: { domain: 'acme.example', ageDays: null, hasMx: true },
    identity: {
      userName: 'Alex Admin',
      userEmail: 'alex@acme.example',
      cardholderName: 'Alice Buyer',
      namesMatch: false,
    },
    billing: { distinctPaymentMethods: 3, failedAttempts: 2, region: 'US-CO' },
    devices: [{
      hostname: 'ACME-LAPTOP',
      enrollmentIpClass: 'residential',
      isVirtual: false,
      enrollmentIp: '198.51.100.2',
    }],
    denials24h: 4,
    sendingDomains: [
      { domain: 'mail.acme.example', status: 'verified', verifiedAt: '2026-09-01T00:00:00.000Z' },
    ],
    matchedSuspendedAxes: ['email_domain' as const, 'billing_card_fingerprint' as const],
  },
};

beforeEach(() => {
  window.history.replaceState({}, '', '/admin/trust/act?token=signed-token');
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('TrustActionPage', () => {
  it('renders the requested action and evidence-card summary', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse(preview));

    render(<TrustActionPage />);

    expect(await screen.findByRole('heading', { name: 'Approve Acme MSP?' })).toBeTruthy();
    expect(screen.getByText('Acme MSP (acme-msp)')).toBeTruthy();
    expect(screen.getByText('professional')).toBeTruthy();
    expect(screen.getByText('probation')).toBeTruthy();
    expect(screen.getByText('hosting')).toBeTruthy();
    expect(screen.getByText('64500')).toBeTruthy();
    expect(screen.getByText('Alex Admin')).toBeTruthy();
    expect(screen.getByText('Alice Buyer')).toBeTruthy();
    expect(screen.getByText('ACME-LAPTOP')).toBeTruthy();
    expect(screen.getByText('residential')).toBeTruthy();
    expect(screen.getByText('Email domain, Billing card fingerprint')).toBeTruthy();
    expect(fetchWithAuth).toHaveBeenCalledWith('/admin/trust/act/preview?token=signed-token');
    // An older card without the source field still renders.
    expect(screen.getByTestId('trust-action-ip-source').textContent).toBe('no source recorded');
  });

  it('shows which classifier produced the signup IP class (#11698)', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({
      ...preview,
      card: { ...preview.card, signup: { ip: '203.0.113.10', ipClass: 'unknown', asn: 64501, source: 'offline' } },
    }));

    render(<TrustActionPage />);

    expect((await screen.findByTestId('trust-action-ip-source')).textContent).toBe('offline: nothing found');
  });

  it('submits the TOTP through runAction and shows the resulting trust state', async () => {
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/admin/trust/act/preview?token=signed-token') {
        return Promise.resolve(jsonResponse(preview));
      }
      if (url === '/admin/trust/act' && options?.method === 'POST') {
        return Promise.resolve(jsonResponse({ success: true, partnerId: 'partner-1', trustState: 'trusted' }));
      }
      throw new Error(`Unexpected request: ${options?.method ?? 'GET'} ${url}`);
    });
    render(<TrustActionPage />);
    await screen.findByRole('heading', { name: 'Approve Acme MSP?' });

    fireEvent.change(screen.getByLabelText(CODE), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    const success = await screen.findByTestId('trust-action-success');
    expect(success.textContent).toContain('trusted');
    const mutation = fetchWithAuth.mock.calls.find(([url]) => url === '/admin/trust/act');
    expect(mutation).toBeTruthy();
    expect(mutation![1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual({
      token: 'signed-token',
      totp: '123456',
    });
    // The heading says it, and has the focus: a toast would say it twice.
    expect(screen.getByRole('heading', { name: 'Partner approved' })).toHaveFocus();
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', 'This link has expired'],
    ['used', 'This link was already used'],
    ['operator_mismatch', 'This link was issued to a different operator'],
    ['bad_signature', 'This link is not valid'],
  ] as const)('shows plain copy for an invalid %s token', async (reason, copy) => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ valid: false, reason }));

    render(<TrustActionPage />);

    expect(await screen.findByText(copy)).toBeTruthy();
    expect(screen.queryByLabelText(CODE)).toBeNull();
  });

  it('asks the operator to sign in when preview returns 401', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, 401));

    render(<TrustActionPage />);

    expect(await screen.findByText('Sign in as a platform admin')).toBeTruthy();
    expect(screen.queryByText('Access denied')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Partner trust action');
  });

  it('labels a suspend action and accepts the suspension success body', async () => {
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(jsonResponse({ ...preview, action: 'suspend' }));
      return Promise.resolve(jsonResponse({ partnerId: 'partner-1', status: 'suspended' }));
    });
    render(<TrustActionPage />);
    await screen.findByRole('heading', { name: 'Suspend Acme MSP?' });

    fireEvent.change(screen.getByLabelText(CODE), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));

    await waitFor(() => expect(screen.getByTestId('trust-action-success').textContent).toContain('Partner suspended'));
    // That is the state of the account; the trust state did not change.
    expect(screen.getByTestId('trust-action-success')).not.toHaveTextContent('Trust state');
  });

  const WHAT_SUSPENDING_DOES = /Acme MSP is suspended at once\. Its users are signed out and disabled, its API keys are revoked, and its billing subscription, if it has one, is canceled\. An uninstall is queued for its devices \(1\)\./;

  it('says above the code what a suspension does, to whom and to how many devices, and asks with a red button', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ ...preview, action: 'suspend' }));
    render(<TrustActionPage />);

    const consequence = await screen.findByText(WHAT_SUSPENDING_DOES);
    const code = screen.getByLabelText(CODE);
    expect(consequence.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(code).toHaveAccessibleDescription(WHAT_SUSPENDING_DOES);
    expect(screen.getByRole('button', { name: 'Suspend' })).toHaveClass('bg-destructive', 'text-destructive-foreground');
  });

  it('says what an approval does, without the look of a warning', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse(preview));
    render(<TrustActionPage />);

    expect(await screen.findByRole('button', { name: 'Approve' })).toHaveClass('bg-primary');
    expect(screen.getByTestId('trust-action-consequence')).toHaveTextContent('Acme MSP becomes trusted and leaves the queue.');
    expect(screen.getByTestId('trust-action-consequence')).not.toHaveClass('bg-destructive/10');
  });

  it.each([
    ['the server fails', () => Promise.resolve(jsonResponse({}, 500))],
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('offers Retry when %s, and shows the action once it can be read', async (_how, failure) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockImplementationOnce(failure).mockResolvedValue(jsonResponse(preview));
    render(<TrustActionPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load this trust action');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Approve Acme MSP?' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/admin/trust/act/preview?token=signed-token');
  });

  /** The page with its question open, and a server that answers the action so. */
  const confirmWith = async (action: 'approve' | 'suspend', outcome: () => Response | Promise<Response>) => {
    fetchWithAuth.mockImplementation(async (_url: string, options?: RequestInit) => (options ? outcome() : jsonResponse({ ...preview, action })));
    render(<TrustActionPage />);
    fireEvent.change(await screen.findByTestId('trust-action-totp'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('trust-action-confirm'));
  };
  const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST');

  it('a suspension that was not finished everywhere says what was done and what was not, as the trust queue does', async () => {
    await confirmWith('suspend', () => jsonResponse({
      error: 'partial_suspend', status: 'suspended', billingCancelFailed: true,
    }, 500));
    const done = await screen.findByTestId('trust-action-success');
    expect(done).toHaveTextContent('Partner suspended');
    expect(done).toHaveTextContent('Acme MSP is suspended, but not every sign-in could be ended. Suspend it again to end the rest.');
    expect(done).toHaveTextContent('Its subscription could not be canceled and may still be charged. Cancel it in Stripe.');
    // The link is used up: the queue is where it can be suspended again.
    expect(screen.getByRole('link', { name: 'Open the partner trust queue' })).toHaveAttribute('href', '/admin/trust-queue');
    expect(screen.queryByTestId('trust-action-confirm')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Partner suspended' })).toHaveFocus();
  });

  it('a suspension that worked also says what is left to do', async () => {
    await confirmWith('suspend', () => jsonResponse({ status: 'suspended', billingCheckoutsCloseFailed: true, remoteSessionTeardownFailures: 2 }));
    const done = await screen.findByTestId('trust-action-success');
    expect(done).toHaveTextContent('Its open checkouts could not be closed. Close them in Stripe.');
    expect(done).toHaveTextContent('The remote sessions of 2 users could not be ended.');
    expect(done).not.toHaveTextContent('not every sign-in');
  });

  it.each([
    ['a refusal', () => jsonResponse({ error: 'Invalid or expired trust action' }, 403), /^Not accepted\. The code may be wrong or used already, there may have been too many tries, or this link is no longer valid\. Wait a few minutes/],
    ['a failure of the server', () => jsonResponse({ error: 'Internal Server Error' }, 500), /may have happened all the same/],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), /may have happened all the same/],
    ['another refusal', () => jsonResponse({ error: 'partner not found' }, 404), /^partner not found/],
  ])('after %s the page stays, says why beside the code, and can send another one', async (_what, outcome, words) => {
    await confirmWith('approve', outcome);
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(showToast).not.toHaveBeenCalled();
    const code = screen.getByTestId('trust-action-totp');
    expect(code).toHaveValue('123456');
    await waitFor(() => expect(code).toHaveFocus());
    fireEvent.change(code, { target: { value: '654321' } });
    fireEvent.click(screen.getByTestId('trust-action-confirm'));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(JSON.parse(writes()[1]![1].body)).toEqual({ token: 'signed-token', totp: '654321' });
  });

  it.each([
    ['worked with something left', () => jsonResponse({ status: 'suspended', billingCancelFailed: true }), [['success', /^Partner suspended$/], ['warning', /Cancel it in Stripe/]]],
    ['was not finished', () => jsonResponse({ error: 'partial_suspend', billingCancelFailed: true }, 500), [['error', /not every sign-in/], ['warning', /Cancel it in Stripe/]]],
    ['was refused', () => jsonResponse({ error: 'Invalid or expired trust action' }, 403), [['error', /^Not accepted/]]],
    ['had no answer', () => Promise.reject(new TypeError('Failed to fetch')), [['error', /may have happened all the same/]]],
  ] as const)('when the page is gone, toasts say that a suspension %s', async (_what, outcome, toasts) => {
    let release: () => void = () => {};
    const gone = new Promise<void>((resolve) => { release = resolve; });
    await confirmWith('suspend', () => gone.then(outcome));
    cleanup();
    await act(async () => { release(); });
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(toasts.length));
    toasts.forEach(([type, message], i) => expect(showToast.mock.calls[i]![0]).toMatchObject({ type, message: expect.stringMatching(message) }));
  });

  it('a second press while it is being sent sends nothing', async () => {
    let answerIt: (response: Response) => void = () => {};
    await confirmWith('approve', () => new Promise<Response>((resolve) => { answerIt = resolve; }));
    fireEvent.click(screen.getByTestId('trust-action-confirm'));
    fireEvent.submit(screen.getByTestId('trust-action-totp').closest('form')!);
    expect(writes()).toHaveLength(1);
    await act(async () => answerIt(jsonResponse({ trustState: 'trusted' })));
    expect(await screen.findByTestId('trust-action-success')).toHaveTextContent('Trust state: trusted');
  });

  it('never shows, writes or logs the token of the link', async () => {
    const logged = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    await confirmWith('approve', () => Promise.reject(new TypeError('Failed to fetch')));
    await screen.findByRole('alert');
    expect(document.documentElement.outerHTML).not.toContain('signed-token');
    expect(JSON.stringify([...logged.flatMap((spy) => spy.mock.calls), ...showToast.mock.calls])).not.toContain('signed-token');
    logged.forEach((spy) => spy.mockRestore());
  });

  describe('in German', () => {
    beforeEach(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
    afterEach(async () => { await i18n.changeLanguage('en'); });

    it('the page speaks it, and shows no state as a code', async () => {
      fetchWithAuth.mockResolvedValue(jsonResponse({
        ...preview, action: 'suspend',
        card: { ...preview.card, signup: { ip: null, ipClass: 'unknown', asn: null, source: 'offline' }, sendingDomains: [{ domain: 'mail.acme.example', status: 'at_risk', verifiedAt: null }] },
      }));
      const { container } = render(<TrustActionPage />);
      await screen.findByRole('heading', { name: 'Acme MSP sperren?' });
      expect(screen.getByTestId('trust-action-ip-source')).toHaveTextContent('offline: nichts gefunden');
      expect(screen.getByTestId('trust-action-sending-domains')).not.toHaveTextContent('at_risk');
      for (const english of ['probation', 'Partner summary', 'Identity', 'Review', 'Trust state', 'Signup', 'Devices', 'Six-digit', 'Suspend', 'Not available', 'Names match', 'email_domain', 'Email domain', 'residential']) {
        expect(container).not.toHaveTextContent(english);
      }
    });

    it.each(['expired', 'used', 'operator_mismatch', 'bad_signature'])('so does a link that is %s', async (reason) => {
      fetchWithAuth.mockResolvedValue(jsonResponse({ valid: false, reason }));
      render(<TrustActionPage />);
      expect(await screen.findByText(/^Dieser Link/)).toBeInTheDocument();
    });
  });
});
