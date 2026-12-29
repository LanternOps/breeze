import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { fetchWithAuth, runAction, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  runAction: vi.fn(async ({ request }: { request: () => Promise<Response> }) => (await request()).json()),
  showToast: vi.fn(),
}));
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/runAction', () => ({
  runAction,
  handleActionError: vi.fn(),
  ActionError: class ActionError extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
vi.mock('../shared/Toast', () => ({ showToast }));

import SendingDomainsAdmin from './SendingDomainsAdmin';

const DOMAIN_ID = '22222222-2222-4222-8222-222222222222';

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(body) } as unknown as Response;
}

function row(over: Record<string, unknown> = {}) {
  return {
    id: DOMAIN_ID, partnerId: 'p1', partnerName: 'Acme MSP', domain: 'mail.acme.test',
    provider: 'resend', status: 'verified', statusReason: null, providerManaged: true,
    verifiedAt: '2026-09-01T00:00:00.000Z', createdAt: '2026-08-01T00:00:00.000Z',
    lastSendError: null, lastSendErrorAt: null,
    metrics: { windowDays: 7, messages: 1000, delivered: 900, bounced: 90, complained: 4, failed: 10, suppressed: 0, bounceRate: 0.09 },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchWithAuth.mockResolvedValue(jsonResponse({ data: [row()] }));
});

describe('SendingDomainsAdmin', () => {
  it('renders one row per domain with the partner, the status and the 7-day metrics', async () => {
    render(<SendingDomainsAdmin />);
    const rowEl = await screen.findByTestId(`sending-domains-admin-row-${DOMAIN_ID}`);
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

  const statusText = () => screen.getByTestId(`sending-domains-admin-status-${DOMAIN_ID}`).textContent;
  const toasted = () => (runAction.mock.lastCall![0] as unknown as { successMessage: string }).successMessage;

  it('asks before suspending, names the domain and the partner, and does nothing on Cancel', async () => {
    render(<SendingDomainsAdmin />);
    await screen.findByTestId(`sending-domains-admin-row-${DOMAIN_ID}`);
    fireEvent.click(screen.getByTestId(`sending-domains-admin-suspend-${DOMAIN_ID}`));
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
    await screen.findByTestId(`sending-domains-admin-row-${DOMAIN_ID}`);
    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true, status: 'suspended', statusReason: 'platform_suspended' }));
    fireEvent.click(screen.getByTestId(`sending-domains-admin-suspend-${DOMAIN_ID}`));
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
    await screen.findByTestId(`sending-domains-admin-row-${DOMAIN_ID}`);
    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true, status, statusReason: null }));
    fireEvent.click(screen.getByTestId(`sending-domains-admin-unsuspend-${DOMAIN_ID}`));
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
    fireEvent.click(await screen.findByTestId(`sending-domains-admin-unsuspend-${DOMAIN_ID}`));
    await waitFor(() => expect(statusText()).toBe('provisioning'));
  });

  // Force-release drops Breeze's claim on a name and cannot be undone.
  it('confirms before force-releasing, and does nothing when the operator cancels', async () => {
    render(<SendingDomainsAdmin />);
    await screen.findByTestId(`sending-domains-admin-row-${DOMAIN_ID}`);
    fireEvent.click(screen.getByTestId(`sending-domains-admin-force-release-${DOMAIN_ID}`));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('mail.acme.test');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(runAction).not.toHaveBeenCalled();

    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true }));
    fireEvent.click(screen.getByTestId(`sending-domains-admin-force-release-${DOMAIN_ID}`));
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenLastCalledWith(
      `/admin/sending-domains/${DOMAIN_ID}/force-release`,
      expect.objectContaining({ method: 'POST' }),
    ));
    await waitFor(() => expect(screen.queryByTestId(`sending-domains-admin-row-${DOMAIN_ID}`)).toBeNull());
    expect(toasted()).toBe('Force released mail.acme.test');
  });

  it('an action that ends does not close the confirmation of another domain', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    let answer: (response: Response) => void = () => {};
    fetchWithAuth.mockImplementation((_url: string, options?: RequestInit) => options?.method === 'POST'
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(jsonResponse({ data: [row({ status: 'suspended' }), row({ id: OTHER, domain: 'mail.beta.test' })] })));
    render(<SendingDomainsAdmin />);
    fireEvent.click(await screen.findByTestId(`sending-domains-admin-unsuspend-${DOMAIN_ID}`));
    fireEvent.click(screen.getByTestId(`sending-domains-admin-suspend-${OTHER}`));
    expect(await screen.findByRole('dialog')).toHaveTextContent('mail.beta.test');
    answer(jsonResponse({ success: true, status: 'pending', statusReason: null }));
    await waitFor(() => expect(statusText()).toBe('pending'));
    expect(screen.getByRole('dialog')).toHaveTextContent('mail.beta.test');
  });

  it('keeps the focus on the page: the status after Suspend, the heading after Force release', async () => {
    render(<SendingDomainsAdmin />);
    fireEvent.click(await screen.findByTestId(`sending-domains-admin-suspend-${DOMAIN_ID}`));
    fetchWithAuth.mockResolvedValue(jsonResponse({ success: true, status: 'suspended', statusReason: 'platform_suspended' }));
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    // Not on Unsuspend, which asks nothing: one more Enter would lift the suspension.
    await waitFor(() => expect(screen.getByTestId(`sending-domains-admin-status-${DOMAIN_ID}`)).toHaveFocus());

    fireEvent.click(screen.getByTestId(`sending-domains-admin-force-release-${DOMAIN_ID}`));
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
    await screen.findByTestId(`sending-domains-admin-row-${OTHER}`);
    return { OTHER, answers };
  }

  it('Escape and a click beside the dialog do not close it while the request runs', async () => {
    const { answers } = await renderTwoWaiting();
    fireEvent.click(screen.getByTestId(`sending-domains-admin-suspend-${DOMAIN_ID}`));
    fireEvent.click(await screen.findByTestId('sending-domains-admin-confirm'));
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(dialog.parentElement!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    answers[0]!(jsonResponse({ success: true, status: 'suspended', statusReason: null }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId(`sending-domains-admin-status-${DOMAIN_ID}`)).toHaveFocus());
  });

  it('a refused action can be closed again, and the focus returns to its button', async () => {
    const { answers } = await renderTwoWaiting();
    const button = screen.getByTestId(`sending-domains-admin-suspend-${DOMAIN_ID}`);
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
    const rowEl = await screen.findByTestId(`sending-domains-admin-row-${DOMAIN_ID}`);
    expect(within(rowEl).getByTestId(`sending-domains-admin-status-${DOMAIN_ID}`).textContent).toContain('abuse_auto');
  });
});
