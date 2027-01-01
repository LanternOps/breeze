import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';
import AutopayListPage from './AutopayListPage';
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const id = '11111111-1111-4111-8111-111111111111';
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'POST'
    ? { requested: [], skipped: [{ orgId: id, reason: 'no_billing_contact' }] }
    : { data: [{ orgId: id, orgName: 'Example client', billingContact: null, status: 'not_requested', enrollment: null, method: null }], notRequestedCount: 1 }));
});
it('does not label all-skipped bulk failure as success and retains per-org reason', async () => {
  render(<AutopayListPage />);
  fireEvent.click(await screen.findByTestId('autopay-send-now'));
  fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
  expect(await screen.findByTestId('autopay-bulk-result')).toHaveTextContent('No billing contact email is available');
  expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type === 'success')).toBe(false);
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, i]) => i?.method === 'POST')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({ orgIds: [id] });
});
it('dismisses only the local prompt and never sends a request', async () => {
  render(<AutopayListPage />);
  fireEvent.click(await screen.findByTestId('autopay-dismiss'));
  expect(screen.queryByTestId('autopay-unasked')).toBeNull();
  expect(vi.mocked(fetchWithAuth).mock.calls.every(([, i]) => !i?.method)).toBe(true);
});

it('does not label partial bulk failure as success and shows both requested count and skipped client reason', async () => {
  const requestedId = '22222222-2222-4222-8222-222222222222';
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'POST'
    ? { requested: [requestedId], skipped: [{ orgId: id, reason: 'no_billing_contact' }] }
    : { data: [
      { orgId: id, orgName: 'Skipped client', billingContact: null, status: 'not_requested', enrollment: null, method: null },
      { orgId: requestedId, orgName: 'Requested client', billingContact: { email: 'billing@example.test' }, status: 'not_requested', enrollment: null, method: null },
    ], notRequestedCount: 2 }));
  render(<AutopayListPage />);
  fireEvent.click(await screen.findByTestId('autopay-send-now'));
  fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
  const result = await screen.findByTestId('autopay-bulk-result');
  expect(result).toHaveAttribute('role','alert');
  expect(result).toHaveTextContent('Request sent to 1 organization.');
  expect(result).toHaveTextContent('Skipped client: No billing contact email is available');
  expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type === 'success')).toBe(false);
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({ orgIds: [id, requestedId] });
});
it('links the client name to the org record billing tab (ui-flow W03)', async () => {
  render(<AutopayListPage />);
  const row = await screen.findByTestId(`autopay-row-${id}`);
  const link = within(row).getByTestId('org-record-link');
  expect(link).toHaveAttribute('href', `/organizations/${id}#billing`);
  expect(link).toHaveTextContent('Example client');
  expect(within(row).getByTestId(`autopay-client-${id}`)).toBeInTheDocument();
});
it('shows failed email delivery on the list and allows resending',async()=>{
 vi.mocked(fetchWithAuth).mockImplementation(async()=>Response.json({data:[{orgId:id,orgName:'Example',status:'requested',enrollment:{status:'requested'},method:null,requestNoticeStatus:'failed'}]}));
 render(<AutopayListPage/>);
 expect(await screen.findByTestId(`autopay-delivery-${id}`)).toHaveTextContent('Request email could not be delivered');
 expect(screen.getByTestId(`autopay-resend-${id}`)).toBeEnabled();
});

it.each(['processing','failed'])('shows the last %s charge and aged notice on the real list',async state=>{
 vi.mocked(fetchWithAuth).mockResolvedValue(Response.json({data:[{orgId:id,orgName:'Example',status:'active',enrollment:{status:'active'},method:null,
 lastCharge:{state,createdAt:'2026-10-01T00:00:00Z',principalAmount:'100.00',currency:'USD'},
 awaitingNotice:{count:1,oldestCreatedAt:'2026-09-30T00:00:00Z',reason:'delivery_failed',invoiceId:'inv-1'}}]}));
 render(<AutopayListPage/>);expect(await screen.findByTestId('autopay-last-charge')).toHaveTextContent(state==='processing'?'Processing':'Failed');
 expect(screen.getByTestId('autopay-notice-stuck')).toHaveAttribute('href','/billing/invoices/inv-1');
});

const activeRow = { orgId: id, orgName: 'Example client', billingContact: { email: 'billing@example.test' }, status: 'not_requested',
  enrollment: null, requestNoticeStatus: 'failed',
  method: { type: 'card', cardBrand: 'visa', cardFunding: 'credit', cardLast4: '4242', cardExpMonth: 12, cardExpYear: 2031, bankName: null, bankLast4: null, status: 'active' },
  lastCharge: { state: 'succeeded', createdAt: '2026-10-01T00:00:00Z', principalAmount: '100.00', currency: 'USD' },
  awaitingNotice: { count: 1, oldestCreatedAt: '2026-09-30T00:00:00Z', reason: 'delivery_failed', invoiceId: 'inv-1' } };
it('renders inside the dashboard layout without a second <main>', async () => {
  const { container } = render(<AutopayListPage />);
  await screen.findByTestId('autopay-list');
  expect(container.querySelector('main')).toBeNull();
  expect(screen.getByRole('heading', { level: 1, name: 'Automatic payment' })).toHaveAttribute('data-testid', 'autopay-heading');
});
it('stacks each client as a card at phone width with the same facts and actions as the table row', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'POST'
    ? { requested: [id], skipped: [] } : { data: [activeRow] }));
  render(<AutopayListPage />);
  const desktop = await screen.findByTestId('responsive-table-desktop');
  expect(within(desktop).getByTestId('autopay-table')).toBeInTheDocument();
  const card = within(screen.getByTestId('responsive-table-cards')).getByTestId(`autopay-card-${id}`);
  expect(card).toHaveTextContent('Example client');
  expect(card).toHaveTextContent('Not requested');
  expect(card).toHaveTextContent('Visa ••4242 12/2031');
  expect(card).toHaveTextContent('Payment received');
  expect(within(card).getByTestId(`autopay-card-notice-stuck-${id}`)).toHaveAttribute('href', '/billing/invoices/inv-1');
  expect(within(card).getByTestId(`autopay-card-delivery-${id}`)).toHaveTextContent('Request email could not be delivered');
  // Selecting on the card selects the same client the table row does.
  fireEvent.click(within(card).getByTestId(`autopay-card-select-${id}`));
  expect(screen.getByTestId(`autopay-select-${id}`)).toBeChecked();
  fireEvent.click(screen.getByTestId('autopay-bulk-send'));
  fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
  const call = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(JSON.parse(call[1]!.body as string)).toEqual({ orgIds: [id] });
});
it('uses the styled autopay buttons', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ data: [activeRow] }));
  render(<AutopayListPage />);
  expect(await screen.findByTestId('autopay-bulk-send')).toHaveClass('bg-primary');
  expect(screen.getByTestId('autopay-send-now')).toHaveClass('bg-primary');
  expect(screen.getByTestId('autopay-dismiss')).toHaveClass('border');
  expect(screen.getByTestId(`autopay-resend-${id}`)).toHaveClass('border');
  expect(screen.getByTestId(`autopay-card-resend-${id}`)).toHaveClass('border');
});

// FP-19: a needs-attention row says why in the Attention column; a returned or refunded last
// charge is not "Payment received".
it('names why a client needs attention, and a returned last charge as returned', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ data: [
    { orgId: id, orgName: 'Fail-Card', billingContact: null, status: 'needs_attention',
      enrollment: { status: 'active', generation: 1, effectiveFrom: null, needsAttentionReason: 'method_unusable' }, method: null,
      lastCharge: { state: 'returned', amount: '100.00', currency: 'USD', createdAt: '2026-10-05T00:00:00Z' } },
  ], notRequestedCount: 0 }));
  render(<AutopayListPage />);
  const row = await screen.findByTestId(`autopay-row-${id}`);
  expect(row).toHaveTextContent("The saved payment method can't be charged.");
  expect(row).toHaveTextContent('Returned');
  expect(row).not.toHaveTextContent('Payment received');
});

it('shows an explicit not-enabled empty state (no error, no retry, no toast) when autopay is off for the partner', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json(
    { error: 'Automatic payments are not enabled', code: 'autopay_not_enabled' }, { status: 404 }));
  render(<AutopayListPage />);
  const empty = await screen.findByTestId('autopay-not-enabled');
  expect(empty).toHaveTextContent("Automatic payments aren't enabled for your account");
  expect(screen.queryByTestId('autopay-list-error')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(showToast).not.toHaveBeenCalled();
});

it('still shows the generic error for other failures', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ error: 'boom' }, { status: 500 }));
  render(<AutopayListPage />);
  expect(await screen.findByTestId('autopay-list-error')).toBeInTheDocument();
});

describe('sending to every client that was never asked', () => {
  const other = '22222222-2222-4222-8222-222222222222';
  const rows = [
    { orgId: id, orgName: 'First client', billingContact: null, status: 'not_requested', enrollment: null, method: null },
    { orgId: other, orgName: 'Second client', billingContact: null, status: 'not_requested', enrollment: null, method: null },
    { orgId: '3', orgName: 'Asked client', billingContact: null, status: 'requested', enrollment: { status: 'requested' }, method: null },
  ];
  const posts = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, i]) => i?.method === 'POST');
  let listAnswer: () => Promise<Response>;
  let postAnswer: unknown;
  beforeEach(() => {
    listAnswer = async () => Response.json({ data: rows });
    postAnswer = { requested: [other], skipped: [{ orgId: id, reason: 'no_billing_contact' }] };
    vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => init?.method === 'POST'
      ? Response.json(postAnswer) : listAnswer());
  });

  it('asks first with the number and the names, and sends nothing on Cancel', async () => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId('autopay-send-now'));
    const dialog = await screen.findByTestId('autopay-send-now-dialog');
    expect(dialog).toHaveTextContent('2 organizations');
    expect(dialog).toHaveTextContent('First client');
    expect(dialog).toHaveTextContent('Second client');
    expect(dialog).not.toHaveTextContent('Asked client');
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('autopay-send-now-dialog')).toBeNull());
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ['a refusal', async () => Response.json({}, { status: 500 })],
    ['a lost connection', async () => { throw new Error('offline'); }],
    ['an answer without a list', async () => Response.json({})],
  ])('keeps the result and the names, and says that only the list is old, after %s', async (_name, failed) => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId('autopay-send-now'));
    listAnswer = failed as () => Promise<Response>;
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    const result = await screen.findByTestId('autopay-bulk-result');
    expect(result).toHaveTextContent('Request sent to 1 organization.');
    expect(result).toHaveTextContent('First client: No billing contact email is available');
    const stale = await screen.findByTestId('autopay-list-stale');
    expect(stale).toHaveTextContent('may be old');
    expect(screen.queryByTestId('autopay-list-error')).toBeNull();
    expect(screen.getByTestId(`autopay-row-${id}`)).toBeInTheDocument();
    // The old list must not offer the client that was just asked a second time.
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    const again = await screen.findByTestId('autopay-send-now-dialog');
    expect(again).toHaveTextContent('First client');
    expect(again).not.toHaveTextContent('Second client');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // The new list no longer holds the skipped client: its name stays.
    listAnswer = async () => Response.json({ data: [rows[2]] });
    fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('autopay-list-stale')).toBeNull());
    expect(screen.queryByTestId(`autopay-row-${id}`)).toBeNull();
    expect(screen.getByTestId('autopay-bulk-result')).toHaveTextContent('First client: No billing contact email is available');
  });

  it.each([
    ['answers', async () => Response.json({ data: rows.map(row => ({ ...row, status: 'requested' })) })],
    ['fails', async () => Response.json({}, { status: 500 })],
  ])('does not take the answer of a Retry from before a send for the list after it, when the read after the send %s', async (_name, after) => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId('autopay-send-now'));
    listAnswer = async () => Response.json({}, { status: 500 });
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    const stale = await screen.findByTestId('autopay-list-stale');
    let late!: (r: Response) => void;
    listAnswer = () => new Promise<Response>(resolve => { late = resolve; });
    fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(late).toBeTypeOf('function'));
    // The other client is asked while that Retry is still on its way.
    postAnswer = { requested: [id], skipped: [] };
    listAnswer = after as () => Promise<Response>;
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    await waitFor(() => expect(screen.queryByTestId('autopay-send-now')).toBeNull());
    await act(async () => late(Response.json({ data: rows })));
    expect(screen.queryByTestId('autopay-send-now')).toBeNull();
    if (_name === 'fails') expect(screen.getByTestId('autopay-list-stale')).toBeInTheDocument();
  });

  it('says that the action failed when the request itself failed, and keeps the list', async () => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId('autopay-send-now'));
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ error: 'x', code: 'refused' }, { status: 409 }));
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    await waitFor(() => expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type === 'error')).toBe(true));
    expect(screen.queryByTestId('autopay-bulk-result')).toBeNull();
    expect(screen.queryByTestId('autopay-send-unknown')).toBeNull();
    expect(screen.getByTestId(`autopay-row-${id}`)).toBeInTheDocument();
    expect(screen.getByTestId('autopay-send-now')).toBeEnabled();
  });

  const unanswered: Array<[string, () => Promise<Response>]> = [
    ['the connection was lost', async () => { throw new TypeError('Failed to fetch'); }],
    ['a gateway answered in place of the server', async () => new Response('<html>', { status: 502 })],
    ['the server broke off', async () => Response.json({}, { status: 500 })],
    ['the answer names nobody', async () => Response.json({})],
  ];
  const noAnswer = (send: () => Promise<Response>) => vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => init?.method === 'POST' ? send() : listAnswer());

  it.each(unanswered)('%s: says that it is not known, and shows the state of the list read after it', async (_what, send) => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId('autopay-send-now'));
    noAnswer(send);
    // The request did reach one of the two.
    listAnswer = async () => Response.json({ data: rows.map(row => row.orgId === other ? { ...row, status: 'requested' } : row) });
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    const notice = await screen.findByTestId('autopay-send-unknown');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent(/not known whether the request went out to First client, Second client/);
    expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type !== 'warning')).toBe(false);
    await waitFor(() => expect(screen.getByTestId('autopay-send-now')).toBeEnabled());
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    const again = await screen.findByTestId('autopay-send-now-dialog');
    expect(again).toHaveTextContent('First client');
    expect(again).not.toHaveTextContent('Second client');
    expect(posts()).toHaveLength(1);
  });

  it('no answer, and the list cannot be read either: nothing can be sent until it was read', async () => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId(`autopay-select-${id}`));
    fireEvent.click(screen.getByTestId('autopay-bulk-send'));
    noAnswer(unanswered[0]![1]);
    listAnswer = async () => Response.json({}, { status: 500 });
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    const stale = await screen.findByTestId('autopay-list-stale');
    expect(screen.getByTestId('autopay-send-unknown')).toBeInTheDocument();
    expect(screen.getByTestId('autopay-send-now')).toBeDisabled();
    expect(screen.getByTestId(`autopay-select-${id}`)).toBeDisabled();
    expect(screen.getByTestId(`autopay-select-${id}`)).not.toBeChecked();
    listAnswer = async () => Response.json({ data: rows });
    fireEvent.click(within(stale).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('autopay-send-now')).toBeEnabled());
    expect(screen.getByTestId(`autopay-select-${id}`)).toBeEnabled();
    // An answer to the next one takes the notice away.
    noAnswer(async () => Response.json(postAnswer));
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    await screen.findByTestId('autopay-bulk-result');
    expect(screen.queryByTestId('autopay-send-unknown')).toBeNull();
  });

  it('offers Retry when the list could not be read at first', async () => {
    listAnswer = async () => Response.json({}, { status: 500 });
    render(<AutopayListPage />);
    const error = await screen.findByTestId('autopay-list-error');
    listAnswer = async () => Response.json({ data: rows });
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId(`autopay-row-${id}`)).toBeInTheDocument();
  });
});

describe('says what a row is about and why a control is off', () => {
  const attention = { ...activeRow, status: 'needs_attention', awaitingNotice: null, requestNoticeStatus: null,
    enrollment: { status: 'active', generation: 1, effectiveFrom: null, needsAttentionReason: 'method_unusable' },
    lastCharge: { ...activeRow.lastCharge, state: 'failed', invoice: { id: 'inv-9', number: 'INV-0042' } } };
  beforeEach(() => { vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ data: [attention] })); });
  it('gives the reason on the phone card as on the wide table', async () => {
    render(<AutopayListPage />);
    expect(await screen.findByTestId(`autopay-card-attention-${id}`)).toHaveTextContent("The saved payment method can't be charged.");
  });
  it('names the amount and the invoice of the last charge and opens the invoice', async () => {
    render(<AutopayListPage />);
    for (const part of [await screen.findByTestId('autopay-last-charge'), screen.getByTestId(`autopay-card-${id}`)]) {
      expect(part).toHaveTextContent('Failed');
      expect(part).toHaveTextContent('$100.00');
      expect(within(part).getByRole('link', { name: 'INV-0042' })).toHaveAttribute('href', '/billing/invoices/inv-9');
    }
  });
  it('says why the box of an active organization is off', async () => {
    render(<AutopayListPage />);
    const box = await screen.findByTestId(`autopay-select-${id}`);
    expect(box).toBeDisabled();
    expect(box).toHaveAccessibleDescription('Automatic payments are already active or paused.');
    expect(screen.getByTestId(`autopay-card-select-why-${id}`)).toHaveTextContent('Automatic payments are already active or paused.');
  });
  it('says why "Send request" is off, until an organization is selected', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ data: [{ ...activeRow, requestNoticeStatus: null }] }));
    render(<AutopayListPage />);
    const send = await screen.findByTestId('autopay-bulk-send');
    expect(send).toBeDisabled();
    expect(send).toHaveAccessibleDescription('Select at least one organization.');
    fireEvent.click(screen.getByTestId(`autopay-select-${id}`));
    expect(send).toBeEnabled();
    expect(send).toHaveAccessibleDescription('');
  });
  it('says "organization", never "client"', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ data: [{ ...attention, orgName: 'Acme', status: 'not_requested', enrollment: null }] }));
    const { container } = render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId('autopay-send-now'));
    expect(container).toHaveTextContent('1 organization not yet asked');
    expect(document.body.textContent).not.toMatch(/client/i);
  });
});

describe('a question before every request', () => {
  const asked = { orgId: id, orgName: 'Asked before', billingContact: null, status: 'requested', enrollment: { status: 'requested' }, method: null, requestNoticeStatus: 'failed' };
  const fresh = { orgId: '22222222-2222-4222-8222-222222222222', orgName: 'Never asked', billingContact: null, status: 'not_requested', enrollment: null, method: null };
  const posts = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, i]) => i?.method === 'POST');
  beforeEach(() => { vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'POST' ? { requested: [id], skipped: [] } : { data: [asked, fresh] })); });

  it('names the ticked organizations, and says whose earlier link stops working', async () => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId(`autopay-select-${asked.orgId}`));
    fireEvent.click(screen.getByTestId(`autopay-select-${fresh.orgId}`));
    fireEvent.click(screen.getByTestId('autopay-bulk-send'));
    const dialog = await screen.findByTestId('autopay-send-now-dialog');
    expect(posts()).toHaveLength(0);
    const [first, second] = within(dialog).getAllByRole('listitem');
    expect(first).toHaveTextContent('Asked before');
    expect(first).toHaveTextContent('Any link sent earlier stops working.');
    expect(second).toHaveTextContent('Never asked');
    expect(second).not.toHaveTextContent('link');
    expect(screen.getByTestId('autopay-send-now-confirm')).toHaveTextContent('Send request');
    fireEvent.click(screen.getByTestId('autopay-send-now-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1]!.body as string)).toEqual({ orgIds: [asked.orgId, fresh.orgId] });
  });

  it('asks before a request is sent again, and sends nothing on Cancel', async () => {
    render(<AutopayListPage />);
    fireEvent.click(await screen.findByTestId(`autopay-resend-${id}`));
    const dialog = await screen.findByTestId('autopay-send-now-dialog');
    expect(dialog).toHaveTextContent('Asked before');
    expect(dialog).toHaveTextContent('Any link sent earlier stops working.');
    expect(screen.getByTestId('autopay-send-now-confirm')).toHaveTextContent('Resend request');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('autopay-send-now-dialog')).toBeNull());
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`autopay-resend-${id}`));
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1]!.body as string)).toEqual({ orgIds: [id] });
  });
});

describe('another organization in view', () => {
  it('keeps only the rows of the organization in view, whatever the server answers', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => Response.json(init?.method === 'POST'
      ? { requested: ['org-a'], skipped: [] } : { data: [row('org-x', 'Other'), row('org-a', 'Acme')] }));
    render(<AutopayListPage />);
    expect(await screen.findByTestId('autopay-row-org-a')).toBeInTheDocument();
    expect(screen.queryByTestId('autopay-row-org-x')).toBeNull();
    expect(screen.getByTestId('autopay-unasked')).toHaveTextContent('1 organization');
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    fireEvent.click(await screen.findByTestId('autopay-send-now-confirm'));
    await screen.findByTestId('autopay-bulk-result');
    const call = vi.mocked(fetchWithAuth).mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(call[1]!.body as string)).toEqual({ orgIds: ['org-a'] });
  });

  const row = (orgId: string, orgName: string) => ({ orgId, orgName, billingContact: null, status: 'not_requested', enrollment: null, method: null });
  beforeEach(() => { useOrgStore.setState({ currentOrgId: 'org-a', error: null }); });
  afterEach(() => { act(() => useOrgStore.setState({ currentOrgId: null, error: null })); });

  it('reads the list again; the question and the late answer of the former are gone', async () => {
    const late: Array<(r: Response) => void> = [];
    vi.mocked(fetchWithAuth).mockImplementation(() => new Promise<Response>((resolve) => { late.push(resolve); }));
    render(<AutopayListPage />);
    await waitFor(() => expect(late).toHaveLength(1));
    await act(async () => late[0]!(Response.json({ data: [row('org-a', 'Acme'), row('org-x', 'Other')] })));
    fireEvent.click(screen.getByTestId('autopay-select-org-a'));
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    expect(await screen.findByTestId('autopay-send-now-dialog')).toHaveTextContent('Acme');

    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
    await waitFor(() => expect(late).toHaveLength(2));
    expect(screen.queryByTestId('autopay-send-now-dialog')).toBeNull();
    expect(screen.queryByTestId('autopay-row-org-a')).toBeNull();
    act(() => useOrgStore.setState({ currentOrgId: 'org-c' }));
    await waitFor(() => expect(late).toHaveLength(3));
    await act(async () => late[2]!(Response.json({ data: [row('org-c', 'Cobalt')] })));
    await act(async () => late[1]!(Response.json({ data: [row('org-b', 'Birch')] })));
    expect(screen.getByTestId('autopay-row-org-c')).toBeInTheDocument();
    expect(screen.queryByTestId('autopay-row-org-b')).toBeNull();
    // "Send now" asks only for what the list of this organization holds.
    fireEvent.click(screen.getByTestId('autopay-send-now'));
    expect(within(await screen.findByTestId('autopay-send-now-dialog')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Cobalt']);
  });
});
