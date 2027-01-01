import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));

// Exercise the real runAction wrapper so these endpoint tests also verify
// operator-visible success feedback.
import TrustQueue from './TrustQueue';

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
  fetchWithAuth.mockReset();
  showToast.mockReset();
  vi.restoreAllMocks();
});

describe('TrustQueue', () => {
  it('renders queue rows with the operator summary fields', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());

    render(<TrustQueue />);

    expect(await screen.findByText('Acme MSP')).toBeTruthy();
    expect(screen.getByText('professional')).toBeTruthy();
    expect(screen.getByText('probation')).toBeTruthy();
    expect(screen.getByText('New partner review')).toBeTruthy();
    expect(screen.getByText('datacenter')).toBeTruthy();
    expect(screen.getByText('ASN 64500')).toBeTruthy();
    expect(fetchWithAuth).toHaveBeenCalledWith('/admin/trust/queue?limit=50&card=1');
  });

  it('expands the preloaded evidence card inline', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByTestId('trust-queue-expand-partner-1'));

    expect(screen.getByTestId('trust-queue-card-partner-1')).toBeTruthy();
    expect(screen.getAllByText('Alex Admin')).toHaveLength(2);
    expect(screen.getByText('ACME-LAPTOP')).toBeTruthy();
    expect(screen.getByText('Email domain')).toBeTruthy();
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
    vi.spyOn(window, 'prompt').mockReturnValue(expectedBody.reason);
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: label }));

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
      expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual(expectedBody);
    });
    expect(showToast).toHaveBeenCalledWith({ message: toast, type: 'success' });
  });

  it('prompts for reason and confirmEmail before suspending', async () => {
    const endpoint = '/admin/partners/partner-1/suspend-for-abuse';
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse());
      if (url === endpoint && options.method === 'POST') return Promise.resolve(jsonResponse({ success: true, status: 'suspended' }));
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    vi.spyOn(window, 'prompt')
      .mockReturnValueOnce('Confirmed abusive activity')
      .mockReturnValueOnce('operator@example.com');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
      expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual({
        reason: 'Confirmed abusive activity',
        confirmEmail: 'operator@example.com',
      });
    });
    expect(showToast).toHaveBeenCalledWith({ message: 'Partner suspended', type: 'success' });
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
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    expect(await screen.findByText('Beta IT')).toBeTruthy();
    expect(screen.getByText('Acme MSP')).toBeTruthy();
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
      vi.spyOn(window, 'prompt').mockReturnValue('known partner');
      render(<TrustQueue />);
      await screen.findByText('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    }

    it('reads on when the last loaded partner leaves the queue', async () => {
      serve({ '': () => queueResponse([row], 'c2'), c2: () => queueResponse([second]) });
      await approveOnlyRow();
      expect(await screen.findByText('Beta IT')).toBeInTheDocument();
      expect(screen.queryByTestId('trust-queue-empty')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    });

    it('reads past a page that comes back empty', async () => {
      serve({ '': () => queueResponse([], 'c2'), c2: () => queueResponse([], 'c3'), c3: () => queueResponse([third]) });
      render(<TrustQueue />);
      expect(await screen.findByText('Gamma IT')).toBeInTheDocument();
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
      expect(await screen.findByText('Beta IT')).toBeInTheDocument();
    });

    it.each([[500, {}], [403, { error: 'forbidden' }]])('a Load more that fails with %i keeps the rows', async (status, body) => {
      serve({ '': () => queueResponse([row], 'c2'), c2: () => jsonResponse(body, status) });
      render(<TrustQueue />);
      await screen.findByText('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      expect(await screen.findByTestId('trust-queue-more-error')).toBeInTheDocument();
      expect(screen.getByText('Acme MSP')).toBeInTheDocument();
    });

    it('reads a page once when the last row leaves while Load more is under way', async () => {
      let answer: (page: Response) => void = () => {};
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return Promise.resolve(jsonResponse({ success: true }));
        if (url === FIRST) return Promise.resolve(queueResponse([row], 'c2'));
        return new Promise<Response>((resolve) => { answer = resolve; });
      });
      vi.spyOn(window, 'prompt').mockReturnValue('known partner');
      render(<TrustQueue />);
      await screen.findByText('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(screen.queryByText('Acme MSP')).toBeNull());
      answer(queueResponse([second]));
      expect(await screen.findByText('Beta IT')).toBeInTheDocument();
      expect(reads()).toEqual([FIRST, `${FIRST}&cursor=c2`]);
    });

    it('Retry after a failed Load more reads the same page, not the first one', async () => {
      let fail = true;
      serve({ '': () => queueResponse([row], 'c2'), c2: () => (fail ? jsonResponse({}, 500) : queueResponse([second])) });
      render(<TrustQueue />);
      await screen.findByText('Acme MSP');
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      const retry = await screen.findByTestId('trust-queue-more-error-retry');
      fail = false;
      fireEvent.click(retry);
      expect(await screen.findByText('Beta IT')).toBeInTheDocument();
      expect(screen.getByText('Acme MSP')).toBeInTheDocument();
      expect(screen.queryByTestId('trust-queue-more-error')).toBeNull();
      expect(reads()).toEqual([FIRST, `${FIRST}&cursor=c2`, `${FIRST}&cursor=c2`]);
    });
  });

  it('shows the platform-admin message for a 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ error: 'platform admin access required' }, 403));

    render(<TrustQueue />);

    expect(await screen.findByText('Sign in as a platform admin')).toBeTruthy();
  });

  it('does not call promote when reason is too short (< 8 chars)', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    vi.spyOn(window, 'prompt').mockReturnValue('Short');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      const mutations = fetchWithAuth.mock.calls.filter(
        ([url]) => url === '/admin/partners/partner-1/trust/promote'
      );
      expect(mutations).toHaveLength(0);
    });
    expect(showToast).toHaveBeenCalledWith({
      message: 'Reason must be at least 8 characters',
      type: 'error',
    });
  });

  it('does not call restrict when reason is too short (< 8 chars)', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    vi.spyOn(window, 'prompt').mockReturnValue('Short');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Restrict' }));

    await waitFor(() => {
      const mutations = fetchWithAuth.mock.calls.filter(
        ([url]) => url === '/admin/partners/partner-1/trust/restrict'
      );
      expect(mutations).toHaveLength(0);
    });
    expect(showToast).toHaveBeenCalledWith({
      message: 'Reason must be at least 8 characters',
      type: 'error',
    });
  });

  it('does not call suspend when reason is too short (< 10 chars)', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    vi.spyOn(window, 'prompt')
      .mockReturnValueOnce('Short')
      .mockReturnValueOnce('operator@example.com');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));

    await waitFor(() => {
      const mutations = fetchWithAuth.mock.calls.filter(
        ([url]) => url === '/admin/partners/partner-1/suspend-for-abuse'
      );
      expect(mutations).toHaveLength(0);
    });
    expect(showToast).toHaveBeenCalledWith({
      message: 'Reason must be at least 10 characters',
      type: 'error',
    });
  });

  it('calls promote when reason is exactly 8 characters', async () => {
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse());
      if (
        url === '/admin/partners/partner-1/trust/promote' &&
        options.method === 'POST'
      )
        return Promise.resolve(jsonResponse({ success: true }));
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    vi.spyOn(window, 'prompt').mockReturnValue('12345678');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(
        ([url]) => url === '/admin/partners/partner-1/trust/promote'
      );
      expect(mutation).toBeTruthy();
    });
  });

  it('calls suspend when reason is exactly 10 characters', async () => {
    const endpoint = '/admin/partners/partner-1/suspend-for-abuse';
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse());
      if (url === endpoint && options.method === 'POST')
        return Promise.resolve(jsonResponse({ success: true }));
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    vi.spyOn(window, 'prompt')
      .mockReturnValueOnce('1234567890')
      .mockReturnValueOnce('operator@example.com');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
    });
  });

  it('shows platform admin message when action returns 401', async () => {
    fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
      if (!options) return Promise.resolve(queueResponse());
      if (
        url === '/admin/partners/partner-1/trust/promote' &&
        options.method === 'POST'
      )
        return Promise.resolve(jsonResponse({ error: 'Unauthorized' }, 401));
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    });
    vi.spyOn(window, 'prompt').mockReturnValue('Valid reason of sufficient length');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText('Sign in as a platform admin')).toBeTruthy();
  });
});

describe("the evidence card's sending domains (W06)", () => {
  it("shows the partner's sending domains inside the expanded evidence card", async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');
    fireEvent.click(screen.getByTestId('trust-queue-expand-partner-1'));
    const cardEl = await screen.findByTestId('trust-queue-card-partner-1');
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

    const blockers = await screen.findByTestId('trust-queue-blockers-partner-1');
    expect(blockers.textContent).toContain('Card not settled');
    expect(blockers.textContent).toContain('Partner younger than 24 hours');
    expect(blockers.textContent).toContain('as of');
    expect(screen.getByTestId('trust-queue-ip-source-partner-1').textContent).toContain('offline: nothing found');
  });

  it('says when a probation partner has not been evaluated yet', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse());
    render(<TrustQueue />);

    expect((await screen.findByTestId('trust-queue-blockers-partner-1')).textContent).toContain('Not evaluated yet');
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
    const prompt = vi.spyOn(window, 'prompt');
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');
    expect(screen.getByTestId('trust-queue-fraud-restore-partner-1').textContent).toContain('trusted');

    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    fireEvent.click(await screen.findByTestId('trust-queue-restore-confirm'));

    await waitFor(() => {
      const mutation = fetchWithAuth.mock.calls.find(([url]) => url === endpoint);
      expect(mutation).toBeTruthy();
      expect(JSON.parse((mutation![1] as RequestInit).body as string)).toEqual({ flagIds: ['flag-row-1', 'flag-row-2'] });
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith({ message: 'Partner restored', type: 'success' });
    await waitFor(() => expect(screen.queryByText('Acme MSP')).toBeNull());
  });

  it('does nothing when the confirmation is declined', async () => {
    fetchWithAuth.mockResolvedValue(queueResponse([restrictedRow]));
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Restore Acme MSP?' })).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(fetchWithAuth.mock.calls.some(([url]) => url === endpoint)).toBe(false);
  });

  it('offers no Restore for a restriction that did not come from a billing fraud flag', async () => {
    const otherRestriction = { ...row, trustState: 'restricted', fraudFlagRestore: null };
    fetchWithAuth.mockResolvedValue(queueResponse([otherRestriction]));
    render(<TrustQueue />);
    await screen.findByText('Acme MSP');

    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });
});
