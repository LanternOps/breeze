import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { fetchWithAuth, runAction, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  runAction: vi.fn(async ({ request }: { request: () => Promise<Response> }) => (await request()).json()),
  showToast: vi.fn(),
}));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../lib/runAction', () => ({
  runAction,
  handleActionError: vi.fn(),
  ActionError: class ActionError extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
vi.mock('../shared/Toast', () => ({ showToast }));

import { useAuthStore } from '../../stores/auth';
import SendingDomainsAdmin from './SendingDomainsAdmin';
import { adminRow, adminRowAction, isOff } from './adminListTestKit';
import { answer as jsonResponse, hold, sendingDomain } from './adminPagesTestServer';

const DOMAIN_ID = '22222222-2222-4222-8222-222222222222';
const PATH = '/admin/sending-domains';
const row = (over: Record<string, unknown> = {}) => sendingDomain({ id: DOMAIN_ID, ...over });
/** What the table says; the same row is also a card for a phone. */
const inTable = (part: string, id = DOMAIN_ID) => within(screen.getByTestId(`sending-domains-admin-table-row-${id}`)).getByTestId(`sending-domains-admin-${part}-${id}`);
const press = async (name: string, domain = 'mail.acme.test') => fireEvent.click(adminRowAction(await adminRow(domain), name)!);
const reads = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method !== 'POST').map(([url]) => String(url));

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', PATH);
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchWithAuth.mockResolvedValue(jsonResponse({ data: [row()] }));
});

describe('SendingDomainsAdmin', () => {
  it('renders one row per domain with the partner, the status and the 7-day metrics', async () => {
    render(<SendingDomainsAdmin />);
    const rowEl = await adminRow('mail.acme.test');
    expect(within(rowEl).getByText('mail.acme.test')).toBeTruthy();
    expect(within(rowEl).getByText('Acme MSP')).toBeTruthy();
    expect(within(rowEl).getByTestId(`sending-domains-admin-bounce-rate-${DOMAIN_ID}`).textContent).toContain('9.00%');
    expect(within(rowEl).getByTestId(`sending-domains-admin-messages-${DOMAIN_ID}`).textContent).toContain('1,000');
    expect(within(rowEl).getByTestId(`sending-domains-admin-complaints-${DOMAIN_ID}`).textContent).toContain('4');
  });

  it('shows an unauthorized state instead of an empty table on 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({}, 403));
    render(<SendingDomainsAdmin />);
    expect(await screen.findByTestId('sending-domains-admin-requires-platform-admin')).toBeTruthy();
  });

  it('renders an explicit empty state', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ data: [] }));
    render(<SendingDomainsAdmin />);
    expect(await screen.findByTestId('sending-domains-admin-empty')).toBeTruthy();
  });

  const statusText = () => inTable('status').textContent;
  const toasted = () => (runAction.mock.lastCall![0] as unknown as { successMessage: string }).successMessage;

  it('asks before suspending, names the domain and the partner, and does nothing on Cancel', async () => {
    render(<SendingDomainsAdmin />);
    await adminRow('mail.acme.test');
    await press('Suspend');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('mail.acme.test');
    expect(dialog).toHaveTextContent('Acme MSP');
    expect(runAction).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(runAction).not.toHaveBeenCalled();
  });

  it('suspends once confirmed, and shows the state the server answers', async () => {
    render(<SendingDomainsAdmin />);
    await adminRow('mail.acme.test');
    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true, status: 'suspended', statusReason: 'platform_suspended' }));
    await press('Suspend');
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(runAction).toHaveBeenCalledTimes(1));
    expect(fetchWithAuth).toHaveBeenLastCalledWith(
      `/admin/sending-domains/${DOMAIN_ID}/suspend`,
      expect.objectContaining({ method: 'POST' }),
    );
    await waitFor(() => expect(statusText()).toBe('suspended (platform_suspended)'));
    expect(toasted()).toBe('Suspended mail.acme.test');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['provisioning', 'pending'])('unsuspends without asking and shows "%s" when the server answers that', async (status) => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ data: [row({ status: 'suspended', statusReason: 'abuse_auto' })] }));
    render(<SendingDomainsAdmin />);
    await adminRow('mail.acme.test');
    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true, status, statusReason: null }));
    await press('Unsuspend');
    await waitFor(() => expect(statusText()).toBe(status));
    expect(fetchWithAuth).toHaveBeenLastCalledWith(
      `/admin/sending-domains/${DOMAIN_ID}/unsuspend`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(toasted()).toBe('Unsuspended mail.acme.test');
  });

  it('reads the list again when the answer carries no status', async () => {
    let status = 'suspended';
    fetchWithAuth.mockImplementation(async (_url: string, options?: RequestInit) => {
      if (options?.method === 'POST') { status = 'provisioning'; return jsonResponse({ success: true }); }
      return jsonResponse({ data: [row({ status })] });
    });
    render(<SendingDomainsAdmin />);
    await press('Unsuspend');
    await waitFor(() => expect(statusText()).toBe('provisioning'));
  });

  // Force-release drops Breeze's claim on a name and cannot be undone.
  it('confirms before force-releasing, and does nothing when the operator cancels', async () => {
    render(<SendingDomainsAdmin />);
    await adminRow('mail.acme.test');
    await press('Force release');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('mail.acme.test');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(runAction).not.toHaveBeenCalled();

    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true }));
    await press('Force release');
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
      `/admin/sending-domains/${DOMAIN_ID}/force-release`,
      expect.objectContaining({ method: 'POST' }),
    ));
    await waitFor(() => expect(screen.queryByTestId(`sending-domains-admin-table-row-${DOMAIN_ID}`)).toBeNull());
    expect(toasted()).toBe('Force released mail.acme.test');
  });

  it('an action that ends does not close the confirmation of another domain', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    let answer: (response: Response) => void = () => {};
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) => options?.method === 'POST'
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(jsonResponse({ data: [row({ status: 'suspended' }), row({ id: OTHER, domain: 'mail.beta.test' })] })));
    render(<SendingDomainsAdmin />);
    await press('Unsuspend');
    await press('Suspend', 'mail.beta.test');
    expect(await screen.findByRole('dialog')).toHaveTextContent('mail.beta.test');
    answer(jsonResponse({ success: true, status: 'pending', statusReason: null }));
    await waitFor(() => expect(statusText()).toBe('pending'));
    expect(screen.getByRole('dialog')).toHaveTextContent('mail.beta.test');
  });

  it('keeps the focus on the page: the status after Suspend, the heading after Force release', async () => {
    render(<SendingDomainsAdmin />);
    await press('Suspend');
    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true, status: 'suspended', statusReason: 'platform_suspended' }));
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    // Not on Unsuspend, which asks nothing: one more Enter would lift the suspension.
    await waitFor(() => expect(inTable('status')).toHaveFocus());

    await press('Force release');
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  /** Two domains; every action waits until the test answers it. */
  async function renderTwoWaiting() {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    const answers: Array<(response: Response) => void> = [];
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) => options?.method === 'POST'
      ? new Promise<Response>((resolve) => { answers.push(resolve); })
      : Promise.resolve(jsonResponse({ data: [row(), row({ id: OTHER, domain: 'mail.beta.test' })] })));
    render(<SendingDomainsAdmin />);
    await adminRow('mail.beta.test');
    return { OTHER, answers };
  }

  it('Escape and a click beside the dialog do not close it while the request runs', async () => {
    const { answers } = await renderTwoWaiting();
    await press('Suspend');
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(dialog.parentElement!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    answers[0]!(jsonResponse({ success: true, status: 'suspended', statusReason: null }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(inTable('status')).toHaveFocus());
  });

  it('a refused action can be closed again, and the focus returns to its button', async () => {
    const { answers } = await renderTwoWaiting();
    const button = adminRowAction(await adminRow('mail.acme.test'), 'Suspend')!;
    button.focus();
    fireEvent.click(button);
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    answers[0]!({ ok: false, status: 500, json: async () => { throw new Error('refused'); } } as unknown as Response);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('shows the auto-suspension reason so the operator can tell it from a manual one', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ data: [row({ status: 'suspended', statusReason: 'abuse_auto' })] }));
    render(<SendingDomainsAdmin />);
    const rowEl = await adminRow('mail.acme.test');
    expect(within(rowEl).getByTestId(`sending-domains-admin-status-${DOMAIN_ID}`).textContent).toContain('abuse_auto');
  });
});

/** A server with `count` domains that pages, searches and orders. */
function serveMany(count: number) {
  const all = Array.from({ length: count }, (_, i) => sendingDomain({ id: `d${i + 1}`, domain: `d${i + 1}.example.test`, partnerName: i % 2 ? 'Beta IT' : 'Acme MSP' }));
  const gone = new Set<string>();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const [, id, action] = /domains\/([^/]+)\/(.+)$/.exec(url)!;
      if (action === 'force-release') gone.add(id!);
      return jsonResponse({ success: true, ...(action === 'suspend' ? { status: 'suspended', statusReason: 'platform_suspended' } : {}) });
    }
    const params = new URL(url, 'http://x').searchParams;
    const limit = Number(params.get('limit'));
    const offset = Number(params.get('offset'));
    const found = all.filter((d) => !gone.has(d.id) && `${d.domain} ${d.partnerName}`.toLowerCase().includes((params.get('search') ?? '').toLowerCase()));
    return jsonResponse({ data: found.slice(offset, offset + limit), total: found.length, limit, offset });
  });
}
const range = () => screen.getByTestId('sending-domains-admin-pager-range').textContent;

describe('the pages of the sending domains', () => {
  it('say how many there are, and reach those after the 200th', async () => {
    serveMany(230);
    render(<SendingDomainsAdmin />);
    await adminRow('d1.example.test');
    expect(range()).toBe('1–50 of 230');
    fireEvent.click(screen.getByTestId('sending-domains-admin-pager-last'));
    await adminRow('d230.example.test');
    expect(reads()).toEqual([`${PATH}?limit=50&offset=0`, `${PATH}?limit=50&offset=200`]);
  });

  it('search by domain and partner on the server, from the first page', async () => {
    serveMany(230);
    window.history.replaceState(null, '', `${PATH}#page=2&size=50`);
    render(<SendingDomainsAdmin />);
    await adminRow('d51.example.test');
    const box = screen.getByRole('textbox', { name: 'Search by domain or partner' });
    fireEvent.change(box, { target: { value: 'beta' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(range()).toBe('1–50 of 115'));
    expect(reads().at(-1)).toBe(`${PATH}?limit=50&offset=0&search=beta`);
    expect(window.location.hash).toContain('q=beta');
  });

  it('order by partner, domain and status on the server, and not by the numbers of the partner', async () => {
    serveMany(3);
    render(<SendingDomainsAdmin />);
    await adminRow('d1.example.test');
    for (const key of ['partner', 'domain', 'status']) {
      fireEvent.click(screen.getByTestId(`sending-domains-admin-table-sort-${key}`));
      await waitFor(() => expect(reads().at(-1)).toBe(`${PATH}?limit=50&offset=0&sort=${key}&order=asc`));
      await waitFor(() => expect(screen.getByTestId('sending-domains-admin-pager-range')).toBeInTheDocument());
    }
    for (const key of ['messages', 'bounceRate', 'complaints']) {
      expect(screen.getByTestId(`sending-domains-admin-table-sort-disabled-${key}`)).toHaveTextContent('cannot be sorted');
    }
  });

  it('a search that finds nothing says so, not that there is no domain', async () => {
    serveMany(3);
    window.history.replaceState(null, '', `${PATH}#q=nothing`);
    render(<SendingDomainsAdmin />);
    expect(await screen.findByTestId('sending-domains-admin-state-no-match')).toHaveTextContent('sending domains');
    expect(screen.queryByTestId('sending-domains-admin-empty')).toBeNull();
  });
});

describe('a sending domain after an action', () => {
  it('shows its new state on the page that is open, with the same order', async () => {
    serveMany(60);
    window.history.replaceState(null, '', `${PATH}#page=2&size=50&sort=domain.asc`);
    render(<SendingDomainsAdmin />);
    await press('Suspend', 'd55.example.test');
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(inTable('status', 'd55').textContent).toBe('suspended (platform_suspended)'));
    expect(range()).toBe('51–60 of 60');
    expect(window.location.hash).toContain('sort=domain.asc');
    expect(reads()).toHaveLength(1);
  });

  it('leaves the list at once when released, and the number of all follows', async () => {
    serveMany(60);
    render(<SendingDomainsAdmin />);
    await press('Force release', 'd3.example.test');
    const waiting = hold(fetchWithAuth, `${PATH}?`);
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(screen.queryByText('d3.example.test')).toBeNull();
    await adminRow('d4.example.test');
    await act(async () => waiting[0]!.answer({ data: [sendingDomain({ id: 'd4', domain: 'd4.example.test' })], total: 59 }));
    expect(range()).toBe('1–50 of 59');
  });

  it('an answer from before the action does not bring the old state back', async () => {
    serveMany(2);
    render(<SendingDomainsAdmin />);
    await press('Force release', 'd2.example.test');
    const waiting = hold(fetchWithAuth, `${PATH}?`);
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    await press('Suspend', 'd1.example.test');
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(inTable('status', 'd1').textContent).toBe('suspended (platform_suspended)'));
    await act(async () => waiting[0]!.answer({ data: [sendingDomain({ id: 'd1', domain: 'd1.example.test' })], total: 1 }));
    expect(inTable('status', 'd1').textContent).toBe('suspended (platform_suspended)');
  });

  it('offers nothing more for the domain while its action runs', async () => {
    serveMany(1);
    render(<SendingDomainsAdmin />);
    await press('Suspend', 'd1.example.test');
    fetchWithAuth.mockImplementation(() => new Promise<Response>(() => {}));
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(isOff(screen.getAllByRole('button', { name: 'Suspend', hidden: true })[0]!)).toBe(true));
  });
});

describe('a sending domain on a phone', () => {
  it('is a card with every fact and the same actions', async () => {
    render(<SendingDomainsAdmin />);
    await adminRow('mail.acme.test');
    const card = screen.getByTestId(`sending-domains-admin-cards-card-${DOMAIN_ID}`);
    for (const text of ['mail.acme.test', 'Acme MSP', 'verified', '1,000', '9.00%']) expect(card).toHaveTextContent(text);
    expect(within(card).getByRole('button', { name: 'Suspend' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Actions for mail.acme.test' })).toBeInTheDocument();
  });
});
