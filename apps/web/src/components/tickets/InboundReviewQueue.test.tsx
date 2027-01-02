import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const auth = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => {
  const state = () => ({ user: { id: 'u-1', permissions: auth.permissions } });
  return {
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state()) : state()), { getState: state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login' }));
// pass-through runAction so the request fn (and thus fetchWithAuth) runs
vi.mock('../../lib/runAction', () => ({
  runAction: async (o: { request: () => Promise<Response> }) => {
    const r = await o.request();
    return r.json().catch(() => null);
  },
  handleActionError: vi.fn(),
}));

import InboundReviewQueue from './InboundReviewQueue';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body, blob: async () => new Blob() } as unknown as Response;
}

const ROW = {
  id: 'r-1',
  fromAddress: 'jane@x.com',
  toAddress: 'acme@tickets.example.com',
  subject: 'printer',
  parseStatus: 'quarantined' as const,
  error: null,
  ticketId: null,
  createdAt: new Date().toISOString(),
};

function routeFetch(rows: unknown[]) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url.startsWith('/ticket-config/email-inbound?'))
      return Promise.resolve(jsonRes({ data: rows, pagination: { page: 1, limit: 50, total: rows.length } }));
    if (url === '/orgs/organizations?page=1&limit=100')
      return Promise.resolve(jsonRes({ data: [{ id: 'o-1', name: 'Acme Org' }] }));
    if (url.includes('/convert')) return Promise.resolve(jsonRes({ data: { id: 'r-1', parseStatus: 'created' } }));
    if (url.includes('/dismiss')) return Promise.resolve(jsonRes({ data: { id: 'r-1', parseStatus: 'ignored' } }));
    return Promise.resolve(jsonRes({ data: [] }));
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  vi.mocked(showToast).mockClear();
  vi.mocked(navigateTo).mockClear();
  auth.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'email_review' }];
});

describe('InboundReviewQueue', () => {
  it('renders quarantined/failed rows', async () => {
    routeFetch([ROW]);
    render(<InboundReviewQueue />);
    expect(await screen.findByTestId('inbound-review-queue')).toBeTruthy();
    expect(screen.getByTestId('inbound-row-r-1')).toBeTruthy();
  });

  // jsdom lays nothing out: that nothing leaves the card was measured in a browser at 360 to 1280 px.
  it('on a phone the two actions of a row go under each other, and a long word of the email breaks', async () => {
    routeFetch([ROW]);
    render(<InboundReviewQueue />);
    const actions = (await screen.findByTestId('inbound-dismiss-r-1')).closest('td')!;
    expect(actions).toHaveClass('sm:whitespace-nowrap');
    expect(actions).not.toHaveClass('whitespace-nowrap');
    expect(screen.getByText('printer').closest('td')).toHaveClass('[overflow-wrap:anywhere]');
    fireEvent.click(screen.getByTestId('inbound-convert-r-1'));
    expect(screen.getByTestId('inbound-convert-form-r-1')).toHaveClass('flex-wrap');
    expect(screen.getByTestId('inbound-convert-org-r-1')).toHaveClass('w-40', 'sm:w-56');
  });

  it('draws both actions of a row as buttons, high enough for a finger', async () => {
    routeFetch([ROW]);
    render(<InboundReviewQueue />);
    await screen.findByTestId('inbound-dismiss-r-1');
    for (const action of ['convert', 'dismiss']) {
      expect(screen.getByTestId(`inbound-${action}-r-1`)).toHaveClass('border', 'pointer-coarse:min-h-11');
      expect(screen.getByTestId(`inbound-${action}-r-1`)).not.toHaveClass('text-muted-foreground');
    }
  });

  it('reports the pending total via onTotalChange', async () => {
    routeFetch([ROW]);
    const onTotalChange = vi.fn();
    render(<InboundReviewQueue onTotalChange={onTotalChange} />);
    await screen.findByTestId('inbound-row-r-1');
    expect(onTotalChange).toHaveBeenCalledWith(1);
  });

  it('shows the empty state when there is nothing to review', async () => {
    routeFetch([]);
    render(<InboundReviewQueue />);
    expect(await screen.findByTestId('inbound-review-empty')).toBeTruthy();
  });

  it('Convert opens the org picker and POSTs convert with the chosen orgId', async () => {
    routeFetch([ROW]);
    render(<InboundReviewQueue />);
    await screen.findByTestId('inbound-row-r-1');
    fireEvent.click(screen.getByTestId('inbound-convert-r-1'));
    fireEvent.change(screen.getByTestId('inbound-convert-org-r-1'), { target: { value: 'o-1' } });
    fireEvent.click(screen.getByTestId('inbound-convert-submit-r-1'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/ticket-config/email-inbound/r-1/convert',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const body = JSON.parse(
      (fetchWithAuth.mock.calls.find((c) => String(c[0]).includes('/convert'))![1] as { body: string }).body,
    );
    expect(body.orgId).toBe('o-1');
  });

  const dismissals = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).includes('/dismiss'));

  it('Dismiss asks first, naming the email, and Cancel sends nothing (F13)', async () => {
    routeFetch([{ ...ROW, parseStatus: 'failed', error: 'boom' }]);
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-dismiss-r-1'));
    const dialog = await screen.findByTestId('inbound-dismiss-dialog');
    expect(dialog).toHaveTextContent('printer');
    expect(dialog).toHaveTextContent('jane@x.com');
    expect(dismissals()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('inbound-dismiss-dialog')).toBeNull());
    expect(dismissals()).toHaveLength(0);
  });

  const UNVERIFIED = 'unverified sender (SPF/DKIM/DMARC)';
  const CHECK_FAILED = 'The sender check failed (DMARC). The address may be forged.';
  const OTHER_DOMAIN = 'The sender check was for another domain than the one in the sender address.';
  const NOT_VERIFIED = 'The sender could not be verified (SPF, DKIM, DMARC).';
  const COULD_NOT = 'The email could not be processed.';
  const FILES = ' Its attachments are still in the mailbox.';
  const DO = ' Convert it to a ticket or dismiss it.';
  // What apps/api stores: services/inboundEmail/{inboundEmailService,intakeRun}.ts, ticketMailbox/normalizeGraphMessage.ts.
  it.each([
    ['quarantined', null, 'No customer could be determined for this sender.'],
    ['quarantined', UNVERIFIED, NOT_VERIFIED],
    ['quarantined', `${UNVERIFIED}: no-mailgun-authserv`, NOT_VERIFIED],
    ['quarantined', `${UNVERIFIED}: trusted ARC sealer mx.example.com: no usable verdict`, NOT_VERIFIED],
    ['quarantined', `${UNVERIFIED}: verdict is not for the From domain`, OTHER_DOMAIN],
    ['quarantined', `${UNVERIFIED}: Exchange Online stamp: DMARC verdict is not for the From domain`, OTHER_DOMAIN],
    ['quarantined', `${UNVERIFIED}: queued before the From-domain check`, 'It arrived before the sender address was checked, so the sender is not verified.'],
    ['quarantined', `${UNVERIFIED}: Exchange Online stamp: dmarc=fail`, CHECK_FAILED],
    ['quarantined', 'something new', COULD_NOT],
    ['failed', `Not processed within 72 hours.${DO}`, 'It was not processed within 72 hours.'],
    ['failed', `Processing did not finish after several attempts.${DO}${FILES}`, `Processing did not finish after several attempts.${FILES}`],
    ['failed', `Its mailbox was disconnected or connected again before this email was processed.${DO}`, 'Its mailbox was disconnected or connected again before this email was processed.'],
    ['failed', 'insert into "tickets" violates constraint', COULD_NOT],
    ['failed', null, COULD_NOT],
  ])('a %s email stored with %j says why it is held', async (parseStatus, error, words) => {
    routeFetch([{ ...ROW, parseStatus, error }]);
    render(<InboundReviewQueue />);
    expect((await screen.findByTestId('inbound-reason-r-1')).textContent).toBe(words);
    if (words === COULD_NOT && error) expect(screen.queryByText(error, { exact: false })).toBeNull();
  });

  it('confirming PATCHes the dismiss route of that email, once', async () => {
    routeFetch([ROW, { ...ROW, id: 'r-2', subject: 'other' }]);
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-dismiss-r-2'));
    const confirm = await screen.findByTestId('inbound-dismiss-confirm');
    act(() => { confirm.click(); confirm.click(); });
    await waitFor(() => expect(screen.queryByTestId('inbound-dismiss-dialog')).toBeNull());
    expect(dismissals()).toEqual([['/ticket-config/email-inbound/r-2/dismiss', expect.objectContaining({ method: 'PATCH' })]]);
  });

  it('renders the admin-only notice when the queue fetch 403s', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.startsWith('/ticket-config/email-inbound?')) return Promise.resolve(jsonRes({ error: 'admin' }, false, 403));
      if (url === '/orgs/organizations?page=1&limit=100') return Promise.resolve(jsonRes({ data: [] }));
      return Promise.resolve(jsonRes({ data: [] }));
    });
    render(<InboundReviewQueue />);
    expect(await screen.findByTestId('inbound-review-forbidden')).toBeTruthy();
  });

  it('Escape during the request does not close the question, so no other one can be lost', async () => {
    let answer!: () => void;
    routeFetch([ROW]);
    const impl = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => (url.includes('/dismiss')
      ? new Promise((r) => { answer = () => r(jsonRes({ data: {} })); })
      : impl(url)));
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-dismiss-r-1'));
    fireEvent.click(await screen.findByTestId('inbound-dismiss-confirm'));
    fireEvent.keyDown(screen.getByTestId('inbound-dismiss-dialog'), { key: 'Escape' });
    expect(screen.getByTestId('inbound-dismiss-dialog')).toBeInTheDocument();
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.queryByTestId('inbound-dismiss-dialog')).toBeNull());
  });

  const failures: Array<[string, () => Promise<Response>]> = [
    ['a 500', () => Promise.resolve(jsonRes({ error: 'x' }, false, 500))],
    ['no network', () => Promise.reject(new Error('offline'))],
  ];
  const reads = (part: string) => fetchWithAuth.mock.calls.filter(([u]) => String(u).includes(part)).length;
  /** The answers of `routeFetch`, with the urls that hold `part` answered by `answer` instead. */
  const failFor = (part: string, answer: () => Promise<Response>) => {
    routeFetch([ROW]);
    const impl = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => (url.includes(part) ? answer() : impl(url)));
  };

  it.each(failures)('F18: %s for the organizations is said in the form, and Retry fills the choice', async (_name, answer) => {
    failFor('/orgs/organizations', answer);
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-convert-r-1'));
    expect(await screen.findByText(/The organizations could not be loaded/)).toBeInTheDocument();
    // No choice that looks as if there were no organizations.
    expect(screen.queryByTestId('inbound-convert-org-r-1')).toBeNull();
    const queueReads = reads('email-inbound?');
    routeFetch([ROW]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.change(await screen.findByTestId('inbound-convert-org-r-1'), { target: { value: 'o-1' } });
    expect(screen.getByTestId('inbound-convert-submit-r-1')).toBeEnabled();
    expect(reads('email-inbound?')).toBe(queueReads);
  });

  it('F18: a refusal for the organizations offers no Retry', async () => {
    failFor('/orgs/organizations', () => Promise.resolve(jsonRes({ error: 'no' }, false, 403)));
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-convert-r-1'));
    expect(await screen.findByText(/You don't have permission to view this/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each(failures)('F17: %s for the queue is a failure, not an empty queue; Retry reads the queue only', async (_name, answer) => {
    failFor('email-inbound?', answer);
    render(<InboundReviewQueue />);
    expect(await screen.findByTestId('inbound-review-error')).toHaveTextContent('Review queue failed to load.');
    expect(screen.queryByTestId('inbound-review-empty')).toBeNull();
    const orgReads = reads('/orgs/organizations');
    routeFetch([ROW]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('inbound-row-r-1')).toBeInTheDocument();
    expect(reads('/orgs/organizations')).toBe(orgReads);
  });

  it('F17: a page that could not be read says so, and Retry reads that page', async () => {
    const page = (total: number) => jsonRes({ data: [ROW], pagination: { total } });
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.includes('page=2&limit=50')) return Promise.reject(new Error('offline'));
      if (url.includes('email-inbound?')) return Promise.resolve(page(60));
      return Promise.resolve(jsonRes({ data: [] }));
    });
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-pager-next'));
    expect(await screen.findByTestId('inbound-review-error')).toBeInTheDocument();
    expect(screen.queryByTestId('inbound-row-r-1')).toBeNull();
    fetchWithAuth.mockClear();
    fetchWithAuth.mockImplementation(() => Promise.resolve(page(60)));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('inbound-row-r-1');
    expect(fetchWithAuth.mock.calls.map(([u]) => u)).toEqual(['/ticket-config/email-inbound?page=2&limit=50']);
  });

  it('F17: a refusal offers no Retry', async () => {
    failFor('email-inbound?', () => Promise.resolve(jsonRes({ error: 'admin' }, false, 403)));
    render(<InboundReviewQueue />);
    expect(await screen.findByTestId('inbound-review-forbidden')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('F17: an answer without a list is a failure, not an empty queue', async () => {
    failFor('email-inbound?', () => Promise.resolve(jsonRes({ pagination: { total: 0 } })));
    render(<InboundReviewQueue />);
    expect(await screen.findByTestId('inbound-review-error')).toBeInTheDocument();
    expect(screen.queryByTestId('inbound-review-empty')).toBeNull();
  });
});

describe('the pages of the review queue (S8)', () => {
  /** A queue on the server: pages of 50, and an email that is handled leaves it. */
  const serve = (count: number) => {
    let waiting = Array.from({ length: count }, (_, i) => ({ ...ROW, id: `r-${i + 1}`, subject: `Mail ${i + 1}` }));
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('email-inbound?')) {
        const page = Number(new URLSearchParams(url.split('?')[1]).get('page'));
        return jsonRes({ data: waiting.slice((page - 1) * 50, page * 50), pagination: { page, limit: 50, total: waiting.length } });
      }
      const handled = /email-inbound\/([^/]+)\/(convert|dismiss)$/.exec(url);
      if (handled) {
        waiting = waiting.filter((row) => row.id !== handled[1]);
        return jsonRes({ data: { id: handled[1], parseStatus: 'created', ticketId: 'tk-9' } });
      }
      return jsonRes({ data: [{ id: 'o-1', name: 'Acme Org' }] });
    });
  };
  const toLastPage = async () => {
    fireEvent.click(await screen.findByTestId('inbound-pager-last'));
    await screen.findByTestId('inbound-row-r-51');
  };
  const convert = async (id: string) => {
    fireEvent.click(await screen.findByTestId(`inbound-convert-${id}`));
    fireEvent.change(await screen.findByTestId(`inbound-convert-org-${id}`), { target: { value: 'o-1' } });
    fireEvent.click(screen.getByTestId(`inbound-convert-submit-${id}`));
  };
  const dismiss = async (id: string) => {
    fireEvent.click(await screen.findByTestId(`inbound-dismiss-${id}`));
    fireEvent.click(await screen.findByTestId('inbound-dismiss-confirm'));
  };

  it.each([['Dismiss', dismiss], ['Create ticket', convert]])(
    'after %s on the last email of page 2 the emails of page 1 are shown, never "Nothing to review"', async (_name, handle) => {
      serve(51);
      render(<InboundReviewQueue />);
      await toLastPage();
      await handle('r-51');
      expect(await screen.findByTestId('inbound-row-r-50')).toBeInTheDocument();
      expect(screen.queryByTestId('inbound-review-empty')).toBeNull();
      expect(screen.queryByTestId('inbound-row-r-51')).toBeNull();
    });

  it('with two pages left it steps to the last of them, and the pager says so', async () => {
    serve(101);
    render(<InboundReviewQueue />);
    fireEvent.click(await screen.findByTestId('inbound-pager-last'));
    await dismiss('r-101');
    expect(await screen.findByTestId('inbound-row-r-100')).toBeInTheDocument();
    expect(screen.getByTestId('inbound-pager-page-2')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('inbound-pager-range')).toHaveTextContent('100');
  });

  it('says that there is nothing to review once the last email of all is handled', async () => {
    serve(1);
    render(<InboundReviewQueue />);
    await dismiss('r-1');
    expect(await screen.findByTestId('inbound-review-empty')).toHaveTextContent('Nothing to review.');
    expect(screen.queryByTestId('inbound-pager-next')).toBeNull();
  });

  it('a page turned while an email is handled stays the page that is shown', async () => {
    serve(120);
    const impl = fetchWithAuth.getMockImplementation()!;
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    fetchWithAuth.mockImplementation(async (url: string) => { if (url.includes('/convert')) await held; return impl(url); });
    render(<InboundReviewQueue />);
    await convert('r-1');
    fireEvent.click(screen.getByTestId('inbound-pager-next'));
    await screen.findByTestId('inbound-row-r-51');
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.queryByTestId('inbound-row-r-51')).toBeNull());
    expect(screen.getByTestId('inbound-row-r-52')).toBeInTheDocument();
    expect(screen.queryByTestId('inbound-row-r-2')).toBeNull();
  });

  const created = () => vi.mocked(showToast).mock.calls.map(([toast]) => toast).filter((toast) => toast.type === 'success');

  it('says that the ticket was created and opens it from the message', async () => {
    serve(1);
    render(<InboundReviewQueue />);
    await convert('r-1');
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ message: 'Ticket created from email', action: { label: 'Open ticket' } });
    created()[0]!.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/tickets/tk-9');
  });

  it('offers no way to the ticket to a person who may not read tickets', async () => {
    auth.permissions = [{ resource: 'tickets', action: 'email_review' }];
    serve(1);
    render(<InboundReviewQueue />);
    await convert('r-1');
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]!.action).toBeUndefined();
  });
});
