import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

// Mock fetchWithAuth — InvoicesPage calls it directly (no listInvoices wrapper).
const fetchWithAuth = vi.fn();

interface MockAuthState {
  user: { permissions: { resource: string; action: string }[] };
  tokens: { accessToken: string } | null;
}

// Mutable so a test can hand the page an access token whose claims decide
// whether the partner-only QuickBooks bulk push is offered. `null` reproduces a
// cold load, where the scope is *unresolved* rather than denied (#4010).
let authTokens: MockAuthState['tokens'] = null;
const authState = (): MockAuthState => ({
  user: { permissions: [{ resource: '*', action: '*' }] },
  tokens: authTokens,
});

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((selector: (s: MockAuthState) => unknown) => selector(authState()), {
    getState: () => authState(),
  }),
}));

/** Unsigned JWT whose payload carries just the scope claim (decode is base64url only). */
const tokenForScope = (scope: 'partner' | 'organization' | 'system') =>
  `h.${btoa(JSON.stringify({ scope })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.s`;

// Mock showToast to suppress UI side-effects.
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

// Mock navigateTo to prevent navigation side-effects.
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// Grant all permissions so all bulk actions appear. Mutable so a single test
// can drop `invoices:write` and prove the QuickBooks bulk push is gated on it.
let canFn: (resource: string, action: string) => boolean = () => true;
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (r: string, a: string) => canFn(r, a) }),
}));

import { useOrgStore } from '../../stores/orgStore';
import { InvoicesPage } from './InvoicesPage';

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const I1 = '11111111-1111-1111-1111-111111111111';
const I2 = '22222222-2222-2222-2222-222222222222';

const INVOICES = [
  { id: I1, orgId: 'o1', status: 'draft', total: '10.00', balance: '10.00', currencyCode: 'USD', issueDate: null, dueDate: null },
  { id: I2, orgId: 'o1', status: 'draft', total: '20.00', balance: '20.00', currencyCode: 'USD', issueDate: null, dueDate: null },
];

const ALL_CAPS = { connect: true, mapping: true, customerImport: true, invoicePush: true, paymentPull: true, paymentPush: true };
/** GET /accounting/providers — the bulk push is offered only for an active
 *  connection whose provider can push invoices (Xero W01). QuickBooks
 *  connected by default; a test swaps this to model other partners. */
const QBO_CONNECTED = {
  data: [
    { id: 'quickbooks', displayName: 'QuickBooks', configured: true, capabilities: ALL_CAPS },
    { id: 'xero', displayName: 'Xero', configured: false, capabilities: { ...ALL_CAPS, invoicePush: false } },
  ],
  activeConnection: { provider: 'quickbooks', status: 'connected' },
};
let providersBody: unknown = QBO_CONNECTED;

/** GET /invoices/bulk-time-changes, read when the issue question opens. */
let hoursAnswer: () => Promise<Response>;

function wireDefault() {
  fetchWithAuth.mockImplementation((url: string) => {
    if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
    if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
    if (String(url).startsWith('/invoices/bulk-time-changes')) return hoursAnswer();
    if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: INVOICES }));
    return Promise.resolve(json({}, 404));
  });
}

/** Waits until the page has READ the GET /accounting/providers body (its
 *  `json()` resolved) and React has committed whatever that answer drives, so
 *  a following absence assertion is about the answer, not a pending fetch. */
async function settleProvidersResponse() {
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/accounting/providers'));
  const idx = fetchWithAuth.mock.calls.findIndex((c) => c[0] === '/accounting/providers');
  const res = (await fetchWithAuth.mock.results[idx]!.value) as Response;
  await waitFor(() => expect(res.json).toHaveBeenCalled());
  await act(async () => {
    await (res.json as () => Promise<unknown>)();
  });
}

/** Wires the push-bulk route to `body`, leaving the list/org fetches intact. */
function wirePushBulk(body: unknown) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (String(url).includes('/accounting/quickbooks/invoices/push-bulk')) return Promise.resolve(json(body));
    if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
    if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
    if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: INVOICES }));
    return Promise.resolve(json({}, 404));
  });
}

describe('InvoicesPage bulk actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canFn = () => true;
    authTokens = null;
    providersBody = QBO_CONNECTED;
    hoursAnswer = async () => json({ data: [] });
    wireDefault();
  });

  describe('Issue for a selection', () => {
    const posts = () => fetchWithAuth.mock.calls.filter((c) => String(c[0]).includes('/bulk-issue'));
    const answer = (issue: () => Promise<Response>) => fetchWithAuth.mockImplementation((url: string) => {
      if (String(url).includes('/bulk-issue')) return issue();
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices/bulk-time-changes')) return hoursAnswer();
      return Promise.resolve(json({ data: INVOICES }));
    });
    const open = async () => {
      render(<InvoicesPage />);
      await screen.findByTestId(`invoices-table-row-${I1}`);
      fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
      fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));
      fireEvent.click(screen.getByTestId('invoices-bulk-action-issue'));
      return screen.findByTestId('invoices-bulk-issue-question');
    };
    const confirmButton = () => screen.getByTestId('invoices-bulk-issue-confirm');
    const ask = async () => {
      const question = await open();
      await waitFor(() => expect(confirmButton()).not.toHaveAttribute('aria-disabled', 'true'));
      return question;
    };
    const click = (id: string) => fireEvent.click(screen.getByTestId(id));
    const sent = () => JSON.parse(posts().at(-1)![1].body);
    const issued = (over: object = {}) => async () => json({ data: { total: 1, succeeded: 1, skipped: 0, failed: 0, skippedReasons: {}, leftOutForHours: [], notIssued: [], ...over } });
    const line = (lineId: string) => ({
      lineId, timeEntryId: `t-${lineId}`, description: `Work ${lineId}`, workDate: null,
      lineQuantity: '2.00', lineTotal: '200.00', entryQuantity: '1.50', entryTotal: '150.00',
    });
    const shownHours = (lineId: string) => ({ lineId, lineQuantity: '2.00', lineTotal: '200.00', entryQuantity: '1.50', entryTotal: '150.00' });
    const corrected = (...drafts: Array<[string, string[]]>) => {
      hoursAnswer = async () => json({ data: drafts.map(([invoiceId, lines]) => ({ invoiceId, lines: lines.map(line) })) });
    };

    it('reads the corrected hours of the ticked invoices once, and waits for them before it can issue', async () => {
      let late!: (r: Response) => void;
      hoursAnswer = () => new Promise((resolve) => { late = resolve; });
      await open();
      const reads = fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/invoices/bulk-time-changes'));
      expect(reads).toHaveLength(1);
      expect(new URLSearchParams(reads[0]!.split('?')[1]).get('ids')!.split(',').sort()).toEqual([I1, I2]);
      expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
      await act(async () => late(json({ data: [] })));
      expect(confirmButton()).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.queryByTestId('invoices-bulk-issue-hours')).toBeNull();
    });

    it('names the draft with corrected hours, leaves it out unless someone answers, and issues the other', async () => {
      corrected([I1, ['a']]);
      const question = await ask();
      const draft = screen.getByTestId(`invoices-bulk-issue-hours-${I1}`);
      expect(draft).toHaveTextContent('Work a');
      expect(draft).toHaveTextContent('On the invoice: 2 h ($200.00)');
      expect(draft).toHaveTextContent('On the timesheet or part now: 1.5 h ($150.00)');
      expect(screen.queryByTestId(`invoices-bulk-issue-hours-${I2}`)).toBeNull();
      expect(screen.getByTestId(`invoices-bulk-issue-leaveOut-${I1}`)).toBeChecked();
      expect(question).toHaveTextContent('1 draft is left out and not issued.');
      answer(issued());
      fireEvent.click(confirmButton());
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(sent()).toEqual({ ids: [I2] });
      // It was not issued, so it stays ticked.
      await waitFor(() => expect(screen.getByTestId(`invoices-table-select-${I2}`)).not.toBeChecked());
      expect(screen.getByTestId(`invoices-table-select-${I1}`)).toBeChecked();
    });

    it('cannot issue when every ticked draft is left out', async () => {
      corrected([I1, ['a']], [I2, ['b']]);
      await open();
      await screen.findByTestId('invoices-bulk-issue-hours');
      expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
      click(`invoices-bulk-issue-keep-${I2}`);
      expect(confirmButton()).not.toHaveAttribute('aria-disabled', 'true');
    });

    it('sends the answer of each draft with the hours and amounts that were shown', async () => {
      corrected([I1, ['a', 'b']], [I2, ['c']]);
      await open();
      await screen.findByTestId('invoices-bulk-issue-hours');
      click(`invoices-bulk-issue-take-${I1}`);
      click('invoices-bulk-issue-line-b');
      click(`invoices-bulk-issue-keep-${I2}`);
      answer(issued({ succeeded: 2 }));
      fireEvent.click(confirmButton());
      await waitFor(() => expect(posts()).toHaveLength(1));
      const body = sent();
      expect(body.ids.sort()).toEqual([I1, I2]);
      expect(body.timeChanges).toEqual([
        { invoiceId: I1, take: [shownHours('a')], keep: [shownHours('b')] },
        { invoiceId: I2, take: [], keep: [shownHours('c')] },
      ]);
    });

    it('answers for all drafts at once', async () => {
      corrected([I1, ['a']], [I2, ['c']]);
      await open();
      await screen.findByTestId('invoices-bulk-issue-hours');
      click('invoices-bulk-issue-all-take');
      answer(issued({ succeeded: 2 }));
      fireEvent.click(confirmButton());
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(sent().timeChanges.map((c: { take: unknown[] }) => c.take)).toEqual([[shownHours('a')], [shownHours('c')]]);
    });

    it('does not offer the timesheet hours to someone who may not change invoices', async () => {
      canFn = (r, a) => `${r}:${a}` !== 'invoices:write';
      corrected([I1, ['a']]);
      await ask();
      expect(screen.getByTestId(`invoices-bulk-issue-keep-${I1}`)).toBeInTheDocument();
      expect(screen.queryByTestId(`invoices-bulk-issue-take-${I1}`)).toBeNull();
    });

    it.each([
      ['a refusal', async () => json({ error: 'x' }, 500)],
      ['a lost connection', async () => { throw new TypeError('offline'); }],
      ['an answer without a list', async () => json({})],
    ])('says that the hours could not be checked after %s, and cannot issue until Retry could', async (_what, failed) => {
      hoursAnswer = failed as () => Promise<Response>;
      await open();
      const notice = await screen.findByTestId('invoices-bulk-issue-hours-failed');
      expect(notice).toHaveTextContent('Could not check whether time or parts changed');
      expect(notice).not.toHaveTextContent(/can issue now/i);
      expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(confirmButton());
      expect(posts()).toHaveLength(0);
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
      corrected([I1, ['a']]);
      click('invoices-bulk-issue-hours-retry');
      expect(await screen.findByTestId(`invoices-bulk-issue-hours-${I1}`)).toBeInTheDocument();
      expect(screen.queryByTestId('invoices-bulk-issue-hours-failed')).toBeNull();
      expect(confirmButton()).not.toHaveAttribute('aria-disabled', 'true');
    });

    it('asks again for the drafts that the server left out, by name', async () => {
      await ask();
      answer(issued({ total: 2, skipped: 1, leftOutForHours: [I1], notIssued: [I1] }));
      corrected([I1, ['a']]);
      fireEvent.click(confirmButton());
      expect(await screen.findByTestId(`invoices-bulk-issue-hours-${I1}`)).toBeInTheDocument();
      expect(screen.getByTestId('invoices-bulk-issue-question')).toHaveTextContent('1 invoice is selected');
      await waitFor(() => expect(screen.getByTestId(`invoices-table-select-${I2}`)).not.toBeChecked());
      expect(screen.getByTestId(`invoices-table-select-${I1}`)).toBeChecked();
    });

    it('names the invoices that were refused, and keeps exactly those ticked', async () => {
      await ask();
      answer(issued({ total: 2, skipped: 1, skippedReasons: { NO_VISIBLE_LINES: 1 }, notIssued: [I2] }));
      fireEvent.click(confirmButton());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringMatching(/not issued: .*22222222/i),
      })));
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('11111111') }));
      await waitFor(() => expect(screen.getByTestId(`invoices-table-select-${I1}`)).not.toBeChecked());
      expect(screen.getByTestId(`invoices-table-select-${I2}`)).toBeChecked();
      expect(screen.queryByTestId('invoices-bulk-issue-question')).toBeNull();
    });

    it('says which drafts took the timesheet hours over but could not be issued', async () => {
      corrected([I1, ['a']]);
      await open();
      await screen.findByTestId('invoices-bulk-issue-hours');
      click(`invoices-bulk-issue-take-${I1}`);
      answer(issued({ total: 2, skipped: 1, hoursTakenNotIssued: [I1], notIssued: [I1] }));
      fireEvent.click(confirmButton());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringMatching(/were updated, but could not be issued.*11111111/i),
      })));
      // Named once, and still ticked.
      expect(showToast.mock.calls.filter(([toast]) => String(toast.message).includes('11111111'))).toHaveLength(1);
      await waitFor(() => expect(screen.getByTestId(`invoices-table-select-${I2}`)).not.toBeChecked());
      expect(screen.getByTestId(`invoices-table-select-${I1}`)).toBeChecked();
    });

    it('names the invoices also when another organization came into view before the answer', async () => {
      await ask();
      let late!: (r: Response) => void;
      answer(() => new Promise((resolve) => { late = resolve; }));
      fireEvent.click(confirmButton());
      await waitFor(() => expect(posts()).toHaveLength(1));
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      const reply = await issued({ total: 2, leftOutForHours: [I1], notIssued: [I1, I2] })();
      await act(async () => late(reply));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/not issued: .*22222222/i) })));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/left out and not issued.*11111111/i) }));
      expect(screen.queryByTestId('invoices-bulk-issue-question')).toBeNull();
      act(() => useOrgStore.setState({ currentOrgId: null }));
      expect(screen.queryByTestId('invoices-bulk-issue-question')).toBeNull();
    });

    it('asks first and says what becomes of the invoices', async () => {
      const question = await ask();
      expect(question).toHaveTextContent('2');
      expect(question).toHaveTextContent(/automatic payment .* notice/i);
      expect(question).toHaveTextContent(/cannot be issued, are skipped/i);
      expect(question).toHaveTextContent(/invoice number/i);
      expect(question).toHaveTextContent(/no longer be edited/i);
      expect(question).toHaveTextContent(/skipped/i);
      expect(posts()).toHaveLength(0);
    });

    it('sends the invoices that were asked about, once', async () => {
      await ask();
      answer(async () => json({ data: { total: 2, succeeded: 2, skipped: 0, failed: 0, skippedReasons: {} } }));
      const confirm = screen.getByTestId('invoices-bulk-issue-confirm');
      act(() => { confirm.click(); confirm.click(); });
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
      expect(posts()).toHaveLength(1);
      expect(JSON.parse(posts()[0]![1].body).ids.sort()).toEqual([I1, I2].sort());
    });

    it('sends the invoices that the question named, also when the selection changed behind it', async () => {
      await ask();
      answer(async () => json({ data: { total: 2, succeeded: 2, skipped: 0, failed: 0, skippedReasons: {} } }));
      fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));
      expect(screen.getByTestId(`invoices-table-select-${I2}`)).not.toBeChecked();
      fireEvent.click(screen.getByTestId('invoices-bulk-issue-confirm'));
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(JSON.parse(posts()[0]![1].body).ids.sort()).toEqual([I1, I2].sort());
    });

    it('says that the result is not known when no answer came, and reads the list again', async () => {
      await ask();
      answer(() => Promise.reject(new TypeError('Failed to fetch')));
      const lists = () => fetchWithAuth.mock.calls.filter((c) => /^\/invoices(\?|$)/.test(String(c[0]))).length;
      const before = lists();
      fireEvent.click(screen.getByTestId('invoices-bulk-issue-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
      await waitFor(() => expect(lists()).toBeGreaterThan(before));
      await waitFor(() => expect(screen.queryByTestId('invoices-bulk-action-issue')).toBeNull());
      expect(posts()).toHaveLength(1);
    });
  });

  describe('deleting the draft of a contract', () => {
    let contractAnswer: () => Promise<Response>;
    const deletes = () => fetchWithAuth.mock.calls.filter((c) => String(c[0]).includes('/bulk-delete'));
    const ask = async () => {
      const before = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (
        String(url).startsWith('/invoices/drafts/of-contracts') ? contractAnswer() : before(url, init)));
      render(<InvoicesPage />);
      fireEvent.click(await screen.findByTestId(`invoices-table-select-${I1}`));
      fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));
      fireEvent.click(screen.getByTestId('invoices-bulk-action-delete'));
      return screen.findByTestId('invoices-bulk-delete-confirm');
    };
    const note = () => screen.getByTestId('invoices-bulk-delete-contract');

    it('says what happens to a billing period if the draft billed one, and deletes only then', async () => {
      let answer!: (r: Response) => void;
      contractAnswer = () => new Promise((resolve) => { answer = resolve; });
      const confirm = await ask();
      fireEvent.click(confirm);
      expect(deletes()).toEqual([]);
      await act(async () => { answer(json({ data: [I2] })); });
      // A contract's line can be on a draft that billed no period: nothing is claimed of it.
      expect(note()).toHaveTextContent(/If one of them billed the contract's period, deleting it does not release that period: it stays billed and no new invoice is made/);
      fireEvent.click(confirm);
      await waitFor(() => expect(deletes()).toHaveLength(1));
    });

    it('names each draft with its organization and its amount: a draft has no number', async () => {
      contractAnswer = () => Promise.resolve(json({ data: [I1, I2] }));
      await ask();
      await waitFor(() => expect(note()).toHaveTextContent('Draft invoice 11111111 (Acme Ltd · $10.00), Draft invoice 22222222 (Acme Ltd · $20.00).'));
    });

    it('says nothing about contracts when none of the drafts bills one', async () => {
      contractAnswer = () => Promise.resolve(json({ data: [] }));
      const confirm = await ask();
      await waitFor(() => expect(confirm).not.toHaveAttribute('aria-disabled', 'true'));
      expect(note()).toBeEmptyDOMElement();
    });

    it.each([['an older API', () => Promise.resolve(json({ error: 'x' }, 404))], ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))]])(
      'says that it could not be checked after %s, and still deletes', async (_name, answer) => {
        contractAnswer = answer;
        const confirm = await ask();
        await waitFor(() => expect(note()).toHaveTextContent(/could not be checked whether one of these drafts bills a contract/));
        fireEvent.click(confirm);
        await waitFor(() => expect(deletes()).toHaveLength(1));
      });
  });

  describe('deleting a draft that replaced the invoice of a quote', () => {
    const I3 = '33333333-3333-3333-3333-333333333333';
    const I4 = '44444444-4444-4444-4444-444444444444';
    const note = () => screen.getByTestId('invoices-bulk-delete-contract');
    const reads = () => fetchWithAuth.mock.calls.map((c) => String(c[0])).filter((url) => /^\/invoices\/\d{8}-/.test(url));
    const of = (id: string, source?: unknown) => () => Promise.resolve(json({ data: { invoice: { id }, lines: [], source } }));
    /** I1 replaced nothing; I4 is issued already, so it is not deleted. */
    const ask = async (details: Record<string, () => Promise<Response>>, contracts: () => Promise<Response> = () => Promise.resolve(json({ data: [] }))) => {
      const rows = [
        INVOICES[0]!,
        { ...INVOICES[1]!, replacesInvoiceId: 'void-2' },
        { ...INVOICES[1]!, id: I3, replacesInvoiceId: 'void-3' },
        { ...INVOICES[1]!, id: I4, status: 'sent', invoiceNumber: 'INV-4', replacesInvoiceId: 'void-4' },
      ];
      const before = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
        const detail = details[String(url).replace('/invoices/', '')];
        if (detail) return detail();
        if (String(url).startsWith('/invoices/drafts/of-contracts')) return contracts();
        return /^\/invoices(\?|$)/.test(String(url)) ? Promise.resolve(json({ data: rows })) : before(url, init);
      });
      render(<InvoicesPage />);
      for (const id of [I1, I2, I3, I4]) fireEvent.click(await screen.findByTestId(`invoices-table-select-${id}`));
      fireEvent.click(screen.getByTestId('invoices-bulk-action-delete'));
      return screen.findByTestId('invoices-bulk-delete-confirm');
    };

    it('says that the lines of the quote cannot be billed again, with the drafts it is true for', async () => {
      const confirm = await ask({ [I2]: of(I2, { fromQuote: true }), [I3]: of(I3, { fromQuote: false }) });
      await waitFor(() => expect(confirm).not.toHaveAttribute('aria-disabled', 'true'));
      expect(note()).toHaveTextContent(/replaced the invoice of an accepted quote: Draft invoice 22222222 \(Acme Ltd · \$20\.00\)\. .*the lines of the quote cannot be billed again with "Reissue as a new draft"/);
      expect(note()).not.toHaveTextContent(/33333333|could not be checked/);
      // Only a draft that replaced an invoice is asked about.
      expect(reads().sort()).toEqual([`/invoices/${I2}`, `/invoices/${I3}`]);
    });

    it('waits for the answer before it deletes', async () => {
      let answer!: () => void;
      const confirm = await ask({ [I2]: () => new Promise((resolve) => { answer = () => void of(I2, { fromQuote: true })().then(resolve); }), [I3]: of(I3, { fromQuote: false }) });
      await waitFor(() => expect(reads()).toHaveLength(2));
      fireEvent.click(confirm);
      expect(fetchWithAuth.mock.calls.filter((c) => String(c[0]).includes('/bulk-delete'))).toEqual([]);
      await act(async () => { answer(); });
      await waitFor(() => expect(confirm).not.toHaveAttribute('aria-disabled', 'true'));
    });

    it('says nothing about quotes when none of the drafts came from one', async () => {
      const confirm = await ask({ [I2]: of(I2, { fromQuote: false }), [I3]: of(I3, { fromQuote: false }) });
      await waitFor(() => expect(confirm).not.toHaveAttribute('aria-disabled', 'true'));
      expect(reads()).toHaveLength(2);
      expect(note()).toBeEmptyDOMElement();
    });

    it.each([
      ['a refused read', () => Promise.resolve(json({ error: 'x' }, 500))],
      ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['an older API', of(I3)],
    ])('says that it could not be checked after %s, names the draft it knows, and still deletes', async (_name, unread) => {
      const confirm = await ask({ [I2]: of(I2, { fromQuote: true }), [I3]: unread });
      await waitFor(() => expect(note()).toHaveTextContent(/could not be checked whether one of these drafts replaced the invoice of an accepted quote/));
      expect(note()).toHaveTextContent(/accepted quote: Draft invoice 22222222 \(Acme Ltd · \$20\.00\)\./);
      expect(note()).not.toHaveTextContent(/bills a contract/);
      fireEvent.click(confirm);
      await waitFor(() => expect(fetchWithAuth.mock.calls.some((c) => String(c[0]).includes('/bulk-delete'))).toBe(true));
    });
  });

  it('selects rows and posts ids to /invoices/bulk-delete', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));

    // Wire bulk-delete response and subsequent refetch.
    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url).includes('/bulk-delete'))
        return Promise.resolve(json({ data: { total: 2, succeeded: 2, skipped: 0, failed: 0, skippedReasons: {} } }));
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({}, 404));
    });

    fireEvent.click(screen.getByTestId('invoices-bulk-action-delete'));

    // Confirm dialog must appear before the request is sent.
    const confirmBtn = await screen.findByTestId('invoices-bulk-delete-confirm');
    // It reads first whether one of the drafts bills a contract.
    await waitFor(() => expect(confirmBtn).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) => String(c[0]).includes('/invoices/bulk-delete'));
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string).ids).toEqual([I1, I2]);
    });
  });

  it('opens void dialog, fills reason, and posts to /invoices/bulk-void', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    fireEvent.click(screen.getByTestId('invoices-bulk-action-void'));

    // Void dialog should appear.
    await screen.findByTestId('invoices-bulk-void-dialog');

    // What is not released: the period of a contract, and the lines of a quote.
    expect(screen.getByTestId('invoices-bulk-void-dialog')).toHaveTextContent('billing period of a contract stays billed');
    expect(screen.getByTestId('invoices-bulk-void-dialog')).toHaveTextContent('The lines of a quote are not released');

    // Submit is disabled while reason is empty.
    expect(screen.getByTestId('invoices-bulk-void-submit')).toBeDisabled();

    // Fill in reason.
    fireEvent.change(screen.getByTestId('invoices-bulk-void-reason'), {
      target: { value: 'duplicate' },
    });

    // Wire bulk-void response and subsequent refetch.
    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url).includes('/bulk-void'))
        return Promise.resolve(json({ data: { total: 1, succeeded: 1, skipped: 0, failed: 0, skippedReasons: {} } }));
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({}, 404));
    });

    fireEvent.click(screen.getByTestId('invoices-bulk-void-submit'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) => String(c[0]).includes('/invoices/bulk-void'));
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body.ids).toEqual([I1]);
      expect(body.reason).toBe('duplicate');
    });
  });

  it('asks before a typed reason for voiding is lost, stays while it runs, and asks nothing afterwards', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
    const open = () => fireEvent.click(screen.getByTestId('invoices-bulk-action-void'));
    const escape = () => fireEvent.keyDown(screen.getByTestId('invoices-bulk-void-dialog').closest('[role="dialog"]')!, { key: 'Escape' });
    const asks = () => screen.queryByTestId('settings-discard-dialog') !== null;
    open();
    escape();
    expect(asks()).toBe(false);
    expect(screen.queryByTestId('invoices-bulk-void-dialog')).toBeNull();

    open();
    fireEvent.change(screen.getByTestId('invoices-bulk-void-reason'), { target: { value: 'duplicate' } });
    escape();
    expect(asks()).toBe(true);
    fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
    await waitFor(() => expect(asks()).toBe(false));
    expect(screen.getByTestId('invoices-bulk-void-reason')).toHaveValue('duplicate');

    let answer!: (r: Response) => void;
    const before = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => String(url).includes('/bulk-void')
      ? new Promise<Response>((r) => { answer = r; }) : before(url));
    fireEvent.click(screen.getByTestId('invoices-bulk-void-submit'));
    await act(async () => {});
    fireEvent.click(screen.getByTestId('invoices-bulk-void-submit'));
    escape();
    expect(asks()).toBe(false);
    expect(screen.getByTestId('invoices-bulk-void-dialog')).toBeInTheDocument();
    expect(fetchWithAuth.mock.calls.filter((c) => String(c[0]).includes('/bulk-void'))).toHaveLength(1);
    await act(async () => answer(json({ data: { total: 1, succeeded: 1, skipped: 0, failed: 0, skippedReasons: {} } })));
    await waitFor(() => expect(screen.queryByTestId('invoices-bulk-void-dialog')).toBeNull());
    expect(asks()).toBe(false);
  });

  it('keeps void dialog open and preserves reason when the server refuses bulk-void', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
    fireEvent.click(screen.getByTestId('invoices-bulk-action-void'));

    await screen.findByTestId('invoices-bulk-void-dialog');

    const textarea = screen.getByTestId('invoices-bulk-void-reason');
    fireEvent.change(textarea, { target: { value: 'client requested' } });
    expect(screen.getByTestId('invoices-bulk-void-submit')).not.toBeDisabled();

    // A refusal that names its code: nothing was voided. (A bare 500 is a result not known.)
    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url).includes('/bulk-void'))
        return Promise.resolve(json({ error: 'Billing is turned off', code: 'BILLING_DISABLED' }, 409));
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: INVOICES }));
      return Promise.resolve(json({}, 404));
    });

    fireEvent.click(screen.getByTestId('invoices-bulk-void-submit'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    // Dialog must remain open and reason must be preserved.
    await waitFor(() => {
      expect(screen.getByTestId('invoices-bulk-void-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('invoices-bulk-void-reason')).toHaveValue('client requested');
    });

    // Clearing the reason re-disables the submit button.
    fireEvent.change(screen.getByTestId('invoices-bulk-void-reason'), { target: { value: '' } });
    expect(screen.getByTestId('invoices-bulk-void-submit')).toBeDisabled();
  });

  it('closes the void question when the result is not known, so that it is not sent a second time', async () => {
    render(<InvoicesPage />);
    fireEvent.click(await screen.findByTestId(`invoices-table-select-${I1}`));
    fireEvent.click(screen.getByTestId('invoices-bulk-action-void'));
    fireEvent.change(await screen.findByTestId('invoices-bulk-void-reason'), { target: { value: 'client requested' } });
    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url).includes('/bulk-void')) return Promise.reject(new TypeError('Failed to fetch'));
      return Promise.resolve(json({ data: String(url).startsWith('/invoices') ? INVOICES : [] }));
    });
    fireEvent.click(screen.getByTestId('invoices-bulk-void-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
    await waitFor(() => expect(screen.queryByTestId('invoices-bulk-void-dialog')).toBeNull());
    expect(fetchWithAuth.mock.calls.filter((c) => String(c[0]).includes('/bulk-void'))).toHaveLength(1);
  });

  it('the question says Issued for an invoice that was issued and not sent, as the list does', async () => {
    fetchWithAuth.mockImplementation((url: string) => Promise.resolve(json({
      data: String(url).startsWith('/invoices?') ? [{ ...INVOICES[0], status: 'sent', sentAt: null }, { ...INVOICES[1], status: 'sent', sentAt: '2026-01-06T12:00:00Z' }] : [],
    })));
    render(<InvoicesPage />);
    for (const id of [I1, I2]) fireEvent.click(await screen.findByTestId(`invoices-table-select-${id}`));
    fireEvent.click(screen.getByTestId('invoices-bulk-action-void'));
    const records = (await screen.findByTestId('invoices-bulk-review')).querySelectorAll('li');
    expect(records[0]).toHaveTextContent('Issued');
    expect(records[0]).not.toHaveTextContent('Sent');
    expect(records[1]).toHaveTextContent('Sent');
  });

  it('bulk "Push to QuickBooks" posts the selected ids and reports enqueued/skipped', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    // Hidden until something is selected (the bar only renders with a count).
    expect(screen.queryByTestId('invoices-bulk-action-quickbooks')).toBeNull();

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));

    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url).includes('/accounting/quickbooks/invoices/push-bulk'))
        return Promise.resolve(json({ enqueued: 1, skipped: 1 }));
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: INVOICES }));
      return Promise.resolve(json({}, 404));
    });

    fireEvent.click(await screen.findByTestId('invoices-bulk-action-quickbooks'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) =>
        String(c[0]).includes('/accounting/quickbooks/invoices/push-bulk'));
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string).invoiceIds).toEqual([I1, I2]);
    });

    // The route answers a bare `{ enqueued, skipped }` (no `data` envelope) —
    // both counts must reach the operator, not just the happy half.
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('1 skipped') }),
      ));

    // Selection clears so the bar collapses, same as every other bulk action.
    await waitFor(() => expect(screen.queryByTestId('invoices-bulk-action-quickbooks')).toBeNull());
  });

  it('hides the QuickBooks bulk push without invoices:write', async () => {
    canFn = (resource, action) => !(resource === 'invoices' && action === 'write');
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    expect(screen.queryByTestId('invoices-bulk-action-quickbooks')).toBeNull();
    // Control: a non-write action is still offered, so the assertion above is
    // about the permission, not about the bar failing to render at all.
    expect(screen.getByTestId('invoices-bulk-action-issue')).toBeInTheDocument();
  });

  it('surfaces enqueued, skipped AND failed when some enqueues fail', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));

    // `failed` counts invoices whose enqueue threw (Redis outage). Reporting
    // them as queued would promise a push that will never happen.
    wirePushBulk({ enqueued: 3, skipped: 1, failed: 2 });

    fireEvent.click(await screen.findByTestId('invoices-bulk-action-quickbooks'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringMatching(/3 queued for QuickBooks.*\b1 skipped\b.*\b2 failed\b/),
        }),
      ));
    // A failure count must never be lost behind the skipped-only wording.
    expect(showToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: '3 queued for QuickBooks, 1 skipped' }),
    );
  });

  it('keeps the skipped-only warning when nothing failed to queue', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I2}`));

    wirePushBulk({ enqueued: 1, skipped: 2, failed: 0 });

    fireEvent.click(await screen.findByTestId('invoices-bulk-action-quickbooks'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        type: 'warning',
        message: '1 queued for QuickBooks, 2 skipped',
      }));
  });

  it('treats an absent failed count as zero rather than rendering undefined', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    // Older/unexpected body shape: no `failed` key at all.
    wirePushBulk({ enqueued: 1, skipped: 0 });

    fireEvent.click(await screen.findByTestId('invoices-bulk-action-quickbooks'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '1 queued for QuickBooks' }));
  });

  it('hides the QuickBooks bulk push for an organization-scoped session', async () => {
    // The API gates push-bulk on partner scope, so an org token can only 403.
    authTokens = { accessToken: tokenForScope('organization') };
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    expect(screen.queryByTestId('invoices-bulk-action-quickbooks')).toBeNull();
    // Control: the other `invoices:write` action is still offered, so this is
    // about the scope, not about the bar failing to render at all.
    expect(screen.getByTestId('invoices-bulk-action-delete')).toBeInTheDocument();
  });

  it('offers the QuickBooks bulk push for a partner-scoped session', async () => {
    authTokens = { accessToken: tokenForScope('partner') };
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    expect(await screen.findByTestId('invoices-bulk-action-quickbooks')).toBeInTheDocument();
  });

  it('does not hide the QuickBooks bulk push while the scope is unresolved', async () => {
    // No access token yet (cold load / rate-limited refresh): unknown is not
    // denied — fall through to the server rather than hiding the action.
    authTokens = null;
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    expect(await screen.findByTestId('invoices-bulk-action-quickbooks')).toBeInTheDocument();
  });

  // Xero W01 (plan preamble item 10): with no invoice-push-capable connection
  // the action used to enqueue jobs the worker then dropped. It is now hidden.
  it.each([
    ['no connection', { ...QBO_CONNECTED, activeConnection: null }],
    ['a connection whose provider cannot push invoices', {
      data: [{ id: 'xero', displayName: 'Xero', configured: true, capabilities: { ...ALL_CAPS, invoicePush: false } }],
      activeConnection: { provider: 'xero', status: 'connected' },
    }],
  ])('hides the bulk push with %s', async (_label, body) => {
    providersBody = body;
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);
    await settleProvidersResponse();

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    expect(screen.queryByTestId('invoices-bulk-action-quickbooks')).toBeNull();
    expect(screen.queryByTestId('invoices-bulk-action-xero')).toBeNull();
    // Control: the bar itself rendered.
    expect(screen.getByTestId('invoices-bulk-action-issue')).toBeInTheDocument();
  });

  // Control for the case above: the SAME settle, with a push-capable
  // connection, is enough for the action to be present synchronously — so an
  // absence after that settle is the provider answer, not a race.
  it('offers the bulk push after the same settle when a push-capable connection exists', async () => {
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);
    await settleProvidersResponse();

    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    expect(screen.getByTestId('invoices-bulk-action-quickbooks')).toBeInTheDocument();
  });

  it('pushes to the active provider\'s bulk route', async () => {
    providersBody = {
      data: [{ id: 'xero', displayName: 'Xero', configured: true, capabilities: ALL_CAPS }],
      activeConnection: { provider: 'xero', status: 'connected' },
    };
    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/accounting/xero/invoices/push-bulk')) return Promise.resolve(json({ enqueued: 1, skipped: 0 }));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: INVOICES }));
      return Promise.resolve(json({}, 404));
    });
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    fireEvent.click(await screen.findByTestId('invoices-bulk-action-xero'));

    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
      '/accounting/xero/invoices/push-bulk',
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  // Ruling R6 (Xero W01c): a throttled bulk push surfaces the server's own
  // "rate limiting" text through runAction, not the generic bulk failure copy.
  it('surfaces a 429 rate_limited bulk push with the server text, not the generic fallback', async () => {
    const serverText = 'QuickBooks is rate limiting requests. Try again in a minute.';
    render(<InvoicesPage />);
    await screen.findByTestId(`invoices-table-row-${I1}`);
    fireEvent.click(screen.getByTestId(`invoices-table-select-${I1}`));

    fetchWithAuth.mockImplementation((url: string) => {
      if (String(url) === '/accounting/providers') return Promise.resolve(json(providersBody));
      if (String(url).includes('/accounting/quickbooks/invoices/push-bulk'))
        return Promise.resolve(json({ error: serverText, code: 'rate_limited' }, 429));
      if (String(url).includes('/orgs/organizations')) return Promise.resolve(json({ data: [{ id: 'o1', name: 'Acme Ltd' }] }));
      if (String(url).startsWith('/invoices')) return Promise.resolve(json({ data: INVOICES }));
      return Promise.resolve(json({}, 404));
    });
    fireEvent.click(await screen.findByTestId('invoices-bulk-action-quickbooks'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: serverText }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});
