import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatsIn } from '@/testUtils/formatsIn';
import { showToast } from '@/components/shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '@/stores/auth';
import { startChat as copy } from '@/locales/en/devices.json';
import { confirmLeave } from '@/lib/unsavedWork';
import StartChatDialog from './StartChatDialog';

const { carry, can } = vi.hoisted(() => ({ carry: vi.fn(), can: vi.fn() }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
// What a person finds as text instead of a link is in deviceLinks.readers.test.tsx.
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('@/stores/ticketSessionStore', () => ({ useTicketSessionStore: { getState: () => ({ carry }) } }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can }) }));
vi.mock('@/lib/featureFlags', () => ({ ENABLE_ENDPOINT_MESSAGING: true }));
vi.mock('@/components/endpointMessages/SendMessageDialog', () => ({
  default: ({ open, targets }: { open: boolean; targets: { deviceIds: string[] } }) =>
    open ? <div>Messaging {targets.deviceIds.join()}</div> : null,
}));

// A display name that differs from the hostname: the dialog says the name, the dock header the hostname.
const device = { id: 'd', name: 'Laptop', hostname: 'laptop-01', status: 'online', orgId: 'o', orgName: 'Example', siteId: 's', siteName: 'Office' };
const props = { open: true, device, onClose: vi.fn() };
const pat = { ref: 'a', displayName: 'Pat', openRequests: [], shared: true };
const sam = { ref: 'b', displayName: 'Sam', signedInNow: true, openRequests: [
  { ticketId: 't1', number: '12', subject: 'Printer' }, { ticketId: 't2', number: '13', subject: 'Display' },
] };
const accounts = (...recipients: unknown[]) => Response.json({ available: true, recipients });
const request = vi.mocked(fetchWithAuth);
const get = (id: string) => screen.getByTestId('start-chat-' + id);
const change = (id: string, value: string) => fireEvent.change(get(id), { target: { value } });
const send = () => fireEvent.click(get('send'));
const posts = () => request.mock.calls.filter(([, init]) => init?.method === 'POST')
  .map(([, init]) => JSON.parse(String(init?.body)));
async function compose(status = 'online') {
  const view = render(<StartChatDialog {...props} device={{ ...device, status }} />);
  await screen.findByTestId('start-chat-message');
  change('message', 'Hello\nPrivate');
  return view;
}
beforeEach(() => {
  vi.clearAllMocks();
  can.mockReturnValue(true);
  request.mockReset().mockImplementation(async () => accounts(pat));
});
afterEach(cleanup);

it('links the device hierarchy and selects the only account, including its shared notice', async () => {
  await compose();
  for (const [name, href] of [['Example', '/organizations/o'], ['Office', '/sites/s'], ['Laptop', '/devices/d']]) {
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
  }
  expect(get('recipient-a')).toBeChecked();
  expect(screen.getByText(copy.sharedAccount)).toBeVisible();
  expect(get('explain')).toHaveTextContent('Pat gets a notification on Laptop');
});

it('orders signed-in accounts first but waits for a choice and links each open request', async () => {
  request.mockResolvedValueOnce(accounts(pat, sam));
  await compose();
  expect(screen.getAllByRole('radio')[0]).toBe(get('recipient-b'));
  expect(screen.getByText(copy.signedInNow)).toBeVisible();
  expect(get('recipient-a')).not.toBeChecked();
  expect(get('recipient-b')).not.toBeChecked();
  expect(screen.queryByTestId('start-chat-explain')).toBeNull();
  expect(get('send')).toBeDisabled();
  fireEvent.click(get('recipient-b'));
  expect(screen.queryByText(copy.sharedAccount)).toBeNull();
  const links = screen.getAllByRole('link', { name: copy.openTicket });
  sam.openRequests.forEach(({ number, subject, ticketId }, i) => {
    expect(get('open-requests')).toHaveTextContent(number);
    expect(get('open-requests')).toHaveTextContent(subject);
    expect(links[i]).toHaveAttribute('href', '/tickets/' + ticketId);
  });
  expect(get('send')).toBeEnabled();
});

it('uses the offline explanation', async () => {
  await compose('offline');
  expect(get('explain')).toHaveTextContent('Laptop is offline. Pat will see this when it is next online.');
});

it('does not say signed in now next to the offline explanation', async () => {
  request.mockResolvedValueOnce(accounts(sam));
  await compose('offline');
  expect(get('explain')).toHaveTextContent('Laptop is offline. Sam will see this when it is next online.');
  expect(screen.queryByText(copy.signedInNow)).toBeNull();
});

const UNREACHABLE = 'This device can’t be reached right now, so nobody on it would see a request. Try again when it is back in service.';

it('says the device cannot be reached right now, not that nobody used Breeze Assist', async () => {
  request.mockResolvedValueOnce(Response.json({ available: false, reason: 'device_unreachable', recipients: [] }));
  render(<StartChatDialog {...props} />);
  expect(await screen.findByRole('alert')).toHaveTextContent(UNREACHABLE);
  expect(screen.queryByText(copy.noAccount)).toBeNull();
  expect(screen.queryByTestId('start-chat-message')).toBeNull();
});

// Menus no longer check ahead (#14316): the dialog is where every refusal is stated.
it.each(['requests_off', 'messaging_off', 'agent_unsupported', 'no_permission', 'rate_limited'] as const)(
  'states the %s refusal in text', async reason => {
    request.mockResolvedValueOnce(Response.json({ available: false, reason, recipients: [] }));
    render(<StartChatDialog {...props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.reasons[reason]);
  },
);

it('explains a refusal this build does not know instead of showing its code', async () => {
  request.mockResolvedValueOnce(Response.json({ available: false, reason: 'future_reason', recipients: [] }));
  render(<StartChatDialog {...props} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Start chat is not available on this device.');
});

it('shows the unreachable refusal when the device stops being reachable before Send', async () => {
  await compose();
  request.mockResolvedValueOnce(Response.json({ error: 'device_unreachable' }, { status: 409 }));
  send();
  expect(await screen.findByTestId('start-chat-refusal')).toHaveTextContent(UNREACHABLE);
  expect(get('message')).toHaveValue('Hello\nPrivate');
  expect(showToast).not.toHaveBeenCalled();
});

it('derives the subject until manually edited and enforces both limits', async () => {
  await compose();
  expect(get('subject')).toHaveValue('Hello');
  change('message', '  \n  ' + 'x'.repeat(121) + '\nnext');
  expect(get('subject')).toHaveValue('x'.repeat(120));
  change('subject', 'y'.repeat(121));
  expect(get('send')).toBeDisabled();
  change('subject', '');
  change('message', '   ');
  expect(get('send')).toBeDisabled();
  change('message', 'a'.repeat(10001));
  expect(get('subject')).toHaveValue('');
  expect(get('message')).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByText('10,001 / 10,000')).toBeVisible();
  expect(get('send')).toBeDisabled();
  change('message', 'a'.repeat(10000));
  expect(get('send')).toBeEnabled();
  expect(screen.queryByText('10,001 / 10,000')).toBeNull();
});

it('blocks duplicate sends, retains the nonce after a timeout and renews it on reopen', async () => {
  const { rerender } = await compose();
  let reject!: (reason: Error) => void;
  request.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  send();
  expect(get('send')).toBeDisabled();
  send();
  expect(posts()).toHaveLength(1);
  reject(new Error('timeout'));
  await waitFor(() => expect(get('send')).toBeEnabled());
  request.mockRejectedValueOnce(new Error('offline'));
  send();
  await waitFor(() => expect(get('send')).toBeEnabled());
  expect(posts()[1]).toEqual(posts()[0]);
  expect(posts()[0].clientNonce).toMatch(/^[a-f0-9-]{36}$/);
  rerender(<StartChatDialog {...props} open={false} />);
  rerender(<StartChatDialog {...props} />);
  await screen.findByTestId('start-chat-message');
  expect(get('message')).toHaveValue('');
  change('message', 'Hello');
  request.mockRejectedValueOnce(new Error('offline'));
  send();
  await waitFor(() => expect(get('send')).toBeEnabled());
  expect(posts()[2].clientNonce).not.toBe(posts()[0].clientNonce);
});

it('reloads changed accounts, preserving the draft, manual subject and nonce', async () => {
  await compose();
  change('subject', 'Custom');
  request.mockResolvedValueOnce(Response.json({ error: 'recipient_changed' }, { status: 409 }))
    .mockResolvedValueOnce(accounts(pat, sam));
  send();
  await screen.findByTestId('start-chat-recipient-b');
  expect(get('accounts-changed')).toHaveTextContent(copy.accountsChanged);
  expect(get('recipient-a')).not.toBeChecked();
  expect(get('message')).toHaveValue('Hello\nPrivate');
  change('message', 'Edited');
  expect(get('subject')).toHaveValue('Custom');
  fireEvent.click(get('recipient-b'));
  request.mockResolvedValueOnce(Response.json({ error: 'rate_limited' }, { status: 429 }));
  send();
  expect(await screen.findByTestId('start-chat-refusal')).toHaveTextContent(copy.reasons.rate_limited);
  expect(posts()[1]).toMatchObject({ recipientRef: 'b', clientNonce: posts()[0].clientNonce });
  expect(showToast).not.toHaveBeenCalled();
});

it.each([true, false])('opens the dock once, leaving any failed join to the dock (created=%s)', async created => {
  const original = location.href;
  history.replaceState(null, '', '/devices/d#overview');
  try {
    await compose();
    change('subject', created ? 'Custom' : '');
    request.mockResolvedValueOnce(Response.json({
      ticketId: 't', ticketNumber: '42', requestId: 'r', commentId: 'c', created,
    }, { status: created ? 201 : 200 }));
    send();
    await waitFor(() => expect(carry).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(carry).toHaveBeenCalledWith({
      ticketId: 't', number: '42', orgId: 'o', deviceId: 'd', deviceHostname: 'laptop-01',
      osAccount: 'Pat', subject: created ? 'Custom' : 'Hello',
    }, { open: true, joinLive: true });
    expect(location.pathname + location.hash).toBe('/devices/d#overview');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '42 created',
      action: { label: copy.openTicket, onClick: expect.any(Function) } });
    vi.mocked(showToast).mock.calls[0][0].action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/tickets/t');
  } finally {
    history.replaceState(null, '', original);
  }
});

it('loads, shows a retryable error and recovers', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 500 }));
  render(<StartChatDialog {...props} />);
  expect(get('state')).toHaveAttribute('data-state', 'loading');
  await screen.findByText(copy.loadFailed);
  expect(get('state')).toHaveAttribute('data-state', 'error');
  fireEvent.click(screen.getByRole('button', { name: copy.retry }));
  expect(await screen.findByTestId('start-chat-recipient-a')).toBeChecked();
});

it.each([403, 404, 200])('shows no permission without a form (%i)', async status => {
  request.mockResolvedValueOnce(Response.json({ available: false, reason: 'no_permission', recipients: [] }, { status }));
  render(<StartChatDialog {...props} />);
  await screen.findByText(copy.reasons.no_permission);
  expect(get('state')).toHaveAttribute('data-state', 'no-permission');
  expect(screen.queryByTestId('start-chat-message')).toBeNull();
  expect(screen.queryByTestId('start-chat-create-ticket')).toBeNull();
});

it.each([true, false])('offers ticket creation and checks messaging permission (%s)', async allowed => {
  can.mockReturnValue(allowed);
  request.mockResolvedValueOnce(Response.json({ available: false, reason: 'no_recipient', recipients: [] }));
  const { rerender } = render(<StartChatDialog {...props} />);
  await screen.findByText(copy.noAccount);
  expect(get('state')).toHaveAttribute('data-state', 'empty');
  expect(get('create-ticket')).toHaveAttribute('href', '/tickets/new#orgId=o&deviceId=d');
  expect(can).toHaveBeenCalledWith('endpoint_messages', 'send');
  if (!allowed) return expect(screen.queryByTestId('start-chat-send-message')).toBeNull();
  fireEvent.click(get('send-message'));
  expect(props.onClose).toHaveBeenCalledOnce();
  rerender(<StartChatDialog {...props} open={false} />);
  expect(screen.getByText('Messaging d')).toBeVisible();
});

const success = () => Response.json({ ticketId: 'old', ticketNumber: '42', requestId: 'r', commentId: 'c', created: true });

function expectLateSuccess() {
  expect(props.onClose).not.toHaveBeenCalled();
  expect(showToast).toHaveBeenCalledOnce();
  expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '42 created' }));
  expect(carry).toHaveBeenCalledOnce();
  expect(carry).toHaveBeenCalledWith(expect.objectContaining({
    ticketId: 'old', deviceId: 'd', number: '42', subject: 'Hello',
  }), { open: true, joinLive: true });
}

it('reports late success after unmount', async () => {
  const { unmount } = await compose();
  let resolve!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  send();
  unmount();
  await act(async () => { resolve(success()); });
  expectLateSuccess();
});

it.each(['toast', 'carry'])('avoids a false send failure when %s throws', async step => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await compose();
    const fail = () => { throw new Error('UI failure'); };
    if (step === 'toast') vi.mocked(showToast).mockImplementationOnce(fail);
    else carry.mockImplementationOnce(fail);
    request.mockResolvedValueOnce(success());
    send();
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(carry).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});

it('keeps the nonce_conflict warning during a failed refresh', async () => {
  await compose();
  let resolve!: (response: Response) => void;
  request.mockResolvedValueOnce(Response.json({ error: 'nonce_conflict' }, { status: 409 }))
    .mockReturnValueOnce(new Promise(done => { resolve = done; }));
  send();
  expect(await screen.findByTestId('start-chat-state')).toHaveAttribute('data-state', 'loading');
  expect(get('maybe-sent')).toHaveTextContent(copy.maybeSent);
  await act(async () => { resolve(new Response(null, { status: 500 })); });
  expect(get('state')).toHaveAttribute('data-state', 'error');
  expect(get('maybe-sent')).toHaveTextContent(copy.maybeSent);
});

it('recovers from nonce_conflict with refreshed requests and a new nonce', async () => {
  await compose();
  change('subject', 'Custom');
  request.mockResolvedValueOnce(Response.json({ error: 'nonce_conflict' }, { status: 409 }))
    .mockResolvedValueOnce(accounts({ ...pat, openRequests: sam.openRequests }));
  send();
  const notice = await screen.findByTestId('start-chat-maybe-sent');
  expect(notice).toHaveAttribute('role', 'status');
  expect(notice).toHaveTextContent(copy.maybeSent);
  expect(await screen.findByTestId('start-chat-open-requests')).toHaveTextContent('Printer');
  expect(request.mock.calls[2][0]).toBe('/devices/d/assist-recipients');
  expect(showToast).toHaveBeenCalledOnce();
  expect(get('message')).toHaveValue('Hello\nPrivate');
  expect(get('subject')).toHaveValue('Custom');
  request.mockResolvedValueOnce(success());
  send();
  await waitFor(() => expect(carry).toHaveBeenCalledOnce());
  expect(posts()[1].clientNonce).toMatch(/^[a-f0-9-]{36}$/);
  expect(posts()[1].clientNonce).not.toBe(posts()[0].clientNonce);
});

it('reports late success without closing or changing another device’s draft', async () => {
  const { rerender } = await compose();
  let resolve!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  send();
  rerender(<StartChatDialog {...props} device={{ ...device, id: 'other' }} />);
  await screen.findByTestId('start-chat-message');
  change('message', 'Other draft');
  await act(async () => { resolve(success()); });
  expectLateSuccess();
  expect(get('message')).toHaveValue('Other draft');
});

it('preselects a single replacement account without replacing the draft', async () => {
  await compose();
  request.mockResolvedValueOnce(Response.json({ error: 'recipient_changed' }, { status: 409 }))
    .mockResolvedValueOnce(accounts(sam));
  send();
  expect(await screen.findByTestId('start-chat-recipient-b')).toBeChecked();
  expect(get('message')).toHaveValue('Hello\nPrivate');
  expect(get('send')).toBeEnabled();
});

it('writes how long a message is, and may be, in the language of the person', async () => {
  formatsIn('de-DE');
  await compose();
  change('message', 'a'.repeat(10001));
  expect(screen.getByText('10.001 / 10.000')).toBeVisible();
});

it.each(['message', 'subject'])('asks once before a typed %s is dropped, and holds the page', async (field) => {
  const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<StartChatDialog {...props} />);
  await screen.findByTestId('start-chat-message');
  change(field, 'Hello');
  expect(confirmLeave()).toBe(false);
  expect(leave).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Cancel'));
  expect(props.onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('settings-discard-confirm'));
  expect(props.onClose).toHaveBeenCalledTimes(1);
  leave.mockRestore();
});

it('closes at once when only the account was chosen', async () => {
  request.mockResolvedValueOnce(accounts(pat, sam));
  render(<StartChatDialog {...props} />);
  await screen.findByTestId('start-chat-message');
  fireEvent.click(get('recipient-b'));
  fireEvent.click(screen.getByText('Cancel'));
  expect(props.onClose).toHaveBeenCalledTimes(1);
});
