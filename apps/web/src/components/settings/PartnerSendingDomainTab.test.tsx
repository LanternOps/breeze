import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SenderIdentityDto, SendingDomainDto, SendingDomainsCapabilityDto, SendingDomainsListResponse } from '@breeze/shared';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login' }));

const api = vi.hoisted(() => ({
  fetchSendingDomains: vi.fn(),
  createSendingDomain: vi.fn(),
  requestSendingDomainCheck: vi.fn(),
  removeSendingDomain: vi.fn(),
  upsertSenderIdentity: vi.fn(),
  deleteSenderIdentity: vi.fn(),
  sendSendingDomainTest: vi.fn(),
}));
vi.mock('../../lib/api/sendingDomains', () => api);

const trust = vi.hoisted(() => ({ dispatchTrustDenied: vi.fn(() => true) }));
vi.mock('../../lib/trustProbation', () => trust);

import { showToast } from '../shared/Toast';
import PartnerSendingDomainTab from './PartnerSendingDomainTab';

const showToastMock = vi.mocked(showToast);

const CAPABILITY: SendingDomainsCapabilityDto = {
  supported: true, provider: 'fake', verifiesByDns: true, eligible: true, maxDomains: 3,
};

function domain(over: Partial<SendingDomainDto> = {}): SendingDomainDto {
  return {
    id: 'd-1', domain: 'mail.acme.test', provider: 'fake', status: 'verified', statusReason: null,
    dnsRecords: [], verifiedAt: null, lastCheckedAt: null, lastTestAt: null, lastTestStatus: null,
    lastTestError: null, lastSendError: null, lastSendErrorAt: null, providerManaged: true,
    createdAt: new Date().toISOString(), statusChangedAt: new Date().toISOString(),
    ...over,
  };
}

function payload(over: Partial<SendingDomainsListResponse> = {}): SendingDomainsListResponse {
  return { capability: CAPABILITY, domains: [], identities: [], ...over };
}

const identity = (over: Partial<SenderIdentityDto> = {}): SenderIdentityDto => ({
  id: 'i-1', stream: 'support', sendingDomainId: 'd-1', domain: 'mail.acme.test', localPart: 'help', displayName: null, replyTo: null,
  fromAddress: 'help@mail.acme.test', updatedAt: '2027-01-01T00:00:00.000Z', ...over,
});

function primeTicketConfig() {
  fetchWithAuth.mockResolvedValue({
    ok: true, status: 200,
    json: async () => ({ data: { inbound: { domainConfigured: true, address: 'acme@tickets.example.com' } } }),
  } as unknown as Response);
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  for (const fn of Object.values(api)) (fn as ReturnType<typeof vi.fn>).mockReset();
  trust.dispatchTrustDenied.mockReturnValue(true);
  primeTicketConfig();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PartnerSendingDomainTab — load', () => {
  it('shows a loading state, then the empty state with the add form', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload() });
    render(<PartnerSendingDomainTab />);

    expect(screen.getByTestId('sending-domains-loading')).not.toBeNull();
    expect(await screen.findByTestId('sending-domains-add-form')).not.toBeNull();
    expect(screen.getByTestId('sending-domains-recommendation')).not.toBeNull();
  });

  it('offers a retry when the read fails', async () => {
    api.fetchSendingDomains.mockRejectedValueOnce(new Error('boom'));
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload() });
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    expect((await screen.findByTestId('sending-domains-error')).textContent)
      .toContain('We could not load your sending domains.');
    await user.click(screen.getByTestId('sending-domains-retry'));
    expect(await screen.findByTestId('sending-domains-add-form')).not.toBeNull();
  });

  it('renders nothing when the instance turns out to have no provider', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: false });
    const { container } = render(<PartnerSendingDomainTab />);
    await waitFor(() => expect(screen.queryByTestId('sending-domains-loading')).toBeNull());
    expect(container.querySelector('[data-testid="partner-sending-domains-tab"]')).toBeNull();
  });
});

describe('PartnerSendingDomainTab — not eligible', () => {
  it('locks the card with the reason and hands verification to the trust banner', async () => {
    api.fetchSendingDomains.mockResolvedValue({
      supported: true,
      data: payload({ capability: { ...CAPABILITY, eligible: false, reason: 'probation_default_deny' } }),
    });
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    expect((await screen.findByTestId('sending-domains-locked-reason')).textContent)
      .toBe('Your account is still being verified. Custom sender addresses unlock once that finishes.');
    expect(screen.queryByTestId('sending-domains-add-form')).toBeNull();

    await user.click(screen.getByTestId('sending-domains-locked-trust'));
    expect(trust.dispatchTrustDenied).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'TRUST_PROBATION', capability: 'custom_sending_domain' }),
    );
  });

  it('explains a send-only provider key and offers no trust handoff', async () => {
    api.fetchSendingDomains.mockResolvedValue({
      supported: true,
      data: payload({ capability: { ...CAPABILITY, supported: false, eligible: false, reason: 'provider_key_send_only' } }),
    });
    render(<PartnerSendingDomainTab />);

    expect((await screen.findByTestId('sending-domains-locked-reason')).textContent)
      .toContain('cannot manage domains');
    expect(screen.queryByTestId('sending-domains-locked-trust')).toBeNull();
  });
});

describe('PartnerSendingDomainTab — static mode', () => {
  it('carries the static note and hides the DNS machinery', async () => {
    api.fetchSendingDomains.mockResolvedValue({
      supported: true,
      data: payload({
        capability: { ...CAPABILITY, provider: 'static', verifiesByDns: false },
        domains: [domain({ provider: 'static', status: 'pending' })],
      }),
    });
    render(<PartnerSendingDomainTab />);

    expect((await screen.findByTestId('sending-domains-static-note')).textContent)
      .toContain('set up outside Breeze');
    expect(screen.queryByTestId('sending-domains-records')).toBeNull();
    expect(screen.queryByTestId('sending-domain-d-1-check')).toBeNull();
  });
});

describe('PartnerSendingDomainTab — mutations', () => {
  it('adds a domain and re-reads', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload() });
    api.createSendingDomain.mockResolvedValue(domain({ status: 'provisioning' }));
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    await user.type(await screen.findByTestId('sending-domains-add-input'), 'mail.acme.test');
    await user.click(screen.getByTestId('sending-domains-add-submit'));

    await waitFor(() => expect(api.createSendingDomain).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'mail.acme.test', maxDomains: 3 }),
    ));
    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(2));
  });

  it('surfaces a mutation failure as a toast and stays usable', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload() });
    api.createSendingDomain.mockRejectedValue(new Error('network down'));
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    await user.type(await screen.findByTestId('sending-domains-add-input'), 'mail.acme.test');
    await user.click(screen.getByTestId('sending-domains-add-submit'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Could not add the domain.' }),
    ));
    expect((screen.getByTestId('sending-domains-add-submit') as HTMLButtonElement).disabled).toBe(false);
  });

  it('confirms before removing via the app confirm modal (not window.confirm), and says the provider domain is kept when Breeze did not create it', async () => {
    const windowConfirm = vi.spyOn(window, 'confirm');
    api.fetchSendingDomains.mockResolvedValue({
      supported: true, data: payload({ domains: [domain({ providerManaged: false })] }),
    });
    api.removeSendingDomain.mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    await user.click(await screen.findByTestId('sending-domain-d-1-remove'));

    // The app's own modal, not the native dialog.
    expect(windowConfirm).not.toHaveBeenCalled();
    const dialogMessage = await screen.findByText(/never deletes a domain it did not create/);
    expect(dialogMessage).toBeInTheDocument();
    expect(api.removeSendingDomain).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('sending-domains-remove-confirm'));

    expect(api.removeSendingDomain).toHaveBeenCalledWith(expect.objectContaining({ domainId: 'd-1' }));
    windowConfirm.mockRestore();
  });

  it('a removed domain takes the focus with it: it stays on the page, not on its body', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
    api.removeSendingDomain.mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);
    (await screen.findByTestId('sending-domain-d-1-remove')).focus();
    await user.keyboard('{Enter}');
    await screen.findByTestId('sending-domains-remove-confirm');
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [] }) });
    await user.click(screen.getByTestId('sending-domains-remove-confirm'));
    await waitFor(() => expect(screen.queryByTestId('sending-domain-d-1-remove')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('sending-domains-remove-confirm')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('partner-sending-domains-tab').contains(document.activeElement)).toBe(true));
  });

  it('does not remove when the confirmation modal is cancelled', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    await user.click(await screen.findByTestId('sending-domain-d-1-remove'));
    await screen.findByText(/goes back to the standard Breeze sender/);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(api.removeSendingDomain).not.toHaveBeenCalled();
  });

  it('saves an identity through the client', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
    api.upsertSenderIdentity.mockResolvedValue(identity());
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    await user.click(await screen.findByTestId('sending-identity-support-save'));

    await waitFor(() => expect(api.upsertSenderIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ stream: 'support', sendingDomainId: 'd-1', localPart: 'support' }),
    ));
  });

  it('sends a test from a verified domain', async () => {
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
    api.sendSendingDomainTest.mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);

    await user.click(await screen.findByTestId('sending-domain-d-1-test-submit'));

    await waitFor(() => expect(api.sendSendingDomainTest).toHaveBeenCalledWith(
      expect.objectContaining({ domainId: 'd-1' }),
    ));
  });
});

describe('PartnerSendingDomainTab — saved, and not read again', () => {
  const ok = { supported: true, data: payload({ domains: [domain()] }) };

  it('keeps what it shows and the focus, says so, and Retry reads it again', async () => {
    api.fetchSendingDomains.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom')).mockResolvedValue(ok);
    api.upsertSenderIdentity.mockResolvedValue(identity());
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);
    const save = await screen.findByTestId('sending-identity-support-save');
    await user.click(save);

    const notice = await screen.findByTestId('sending-domains-stale');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');
    expect(screen.queryByTestId('sending-domains-error')).toBeNull();
    expect(screen.getByTestId('sending-identity-support-save')).toBe(save);
    expect(save).toHaveFocus();

    await user.click(screen.getByTestId('sending-domains-stale-retry'));
    await waitFor(() => expect(screen.getByTestId('sending-domains-stale-retry')).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByTestId('sending-domains-stale-retry')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('sending-domains-stale')).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Custom sender addresses' })).toHaveFocus());
    expect(api.upsertSenderIdentity).toHaveBeenCalledTimes(1);
  });

  it('an older reading that fails late does not say that the newer one failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const pending = { supported: true, data: payload({ domains: [domain({ status: 'provisioning' })] }) };
    let failLate!: (err: Error) => void;
    api.fetchSendingDomains
      .mockResolvedValueOnce(pending)
      .mockReturnValueOnce(new Promise((_, reject) => { failLate = reject; }))
      .mockResolvedValue(ok);
    api.requestSendingDomainCheck.mockResolvedValue({});
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<PartnerSendingDomainTab />);
    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(2);
    await user.type(await screen.findByTestId('sending-domains-add-input'), 'mail.example.com');
    api.createSendingDomain.mockResolvedValue(domain({ id: 'd-2', domain: 'mail.example.com' }));
    await user.click(screen.getByTestId('sending-domains-add-submit'));
    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(3));
    await act(async () => { failLate(new Error('late')); });
    expect(screen.queryByTestId('sending-domains-stale')).toBeNull();
    expect(screen.queryByTestId('sending-domains-error')).toBeNull();
  });

  it('Retry after a first reading that failed keeps the focus in the tab', async () => {
    api.fetchSendingDomains.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(ok);
    const user = userEvent.setup();
    render(<PartnerSendingDomainTab />);
    (await screen.findByTestId('sending-domains-retry')).focus();
    await user.keyboard('{Enter}');
    await screen.findByTestId('sending-domains-add-form');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Custom sender addresses' })).toHaveFocus());
  });
});

describe('PartnerSendingDomainTab — polling', () => {
  it('re-reads every 2 seconds while a domain is provisioning', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchSendingDomains.mockResolvedValue({
      supported: true, data: payload({ domains: [domain({ status: 'provisioning' })] }),
    });
    render(<PartnerSendingDomainTab />);

    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(2);
  });

  it('re-reads every 15 seconds while a domain waits for DNS', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchSendingDomains.mockResolvedValue({
      supported: true, data: payload({ domains: [domain({ status: 'pending' })] }),
    });
    render(<PartnerSendingDomainTab />);

    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(14_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(2);
  });

  it('never polls once everything has settled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
    render(<PartnerSendingDomainTab />);

    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1);
  });

  it('stops polling on unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchSendingDomains.mockResolvedValue({
      supported: true, data: payload({ domains: [domain({ status: 'provisioning' })] }),
    });
    const { unmount } = render(<PartnerSendingDomainTab />);

    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1);
  });

  it('stops polling while the browser tab is hidden and resumes when it comes back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchSendingDomains.mockResolvedValue({
      supported: true, data: payload({ domains: [domain({ status: 'provisioning' })] }),
    });
    render(<PartnerSendingDomainTab />);
    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(2);
  });

  it('after a failed read it goes on by itself, and the notice goes when a read succeeds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const pending = { supported: true, data: payload({ domains: [domain({ status: 'pending' })] }) };
    api.fetchSendingDomains.mockResolvedValueOnce(pending)
      .mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom')).mockResolvedValue(pending);
    render(<PartnerSendingDomainTab />);
    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByTestId('sending-domains-stale')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(4);
    expect(screen.queryByTestId('sending-domains-stale')).toBeNull();
  });
});

describe('PartnerSendingDomainTab — saved, and still being read', () => {
  const second = domain({ id: 'd-2', domain: 'news.example.com' });
  /** The first reading is answered; the test answers the others. */
  function open(data: SendingDomainsListResponse) {
    const ends: Array<(data: SendingDomainsListResponse) => Promise<void>> = [];
    api.fetchSendingDomains.mockResolvedValueOnce({ supported: true, data });
    api.fetchSendingDomains.mockImplementation(() => new Promise((resolve) => {
      ends.push((next) => act(async () => { resolve({ supported: true, data: next }); }));
    }));
    render(<PartnerSendingDomainTab />);
    return { user: userEvent.setup(), ends };
  }

  it('a removal: the question is gone with the answer, its row says so, and the other controls are free', async () => {
    const { user, ends } = open(payload({ domains: [domain(), second] }));
    let answer!: () => void;
    api.removeSendingDomain.mockImplementation(() => new Promise<void>((resolve) => { answer = resolve; }));
    await user.click(await screen.findByTestId('sending-domain-d-1-remove'));
    const confirm = await screen.findByTestId('sending-domains-remove-confirm');
    await user.click(confirm);
    await user.click(confirm);
    // Until the answer the question stays.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.removeSendingDomain).toHaveBeenCalledTimes(1);
    expect(ends).toHaveLength(1);
    expect(screen.queryByTestId('sending-domain-d-1-remove')).toBeNull();
    expect(screen.getByTestId('sending-domain-d-2-remove')).toBeEnabled();
    expect(screen.getByTestId('sending-domains-add-input')).toBeEnabled();
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('a refused removal keeps the question and the row', async () => {
    const { user, ends } = open(payload({ domains: [domain()] }));
    api.removeSendingDomain.mockRejectedValue(new Error('down'));
    await user.click(await screen.findByTestId('sending-domain-d-1-remove'));
    await user.click(await screen.findByTestId('sending-domains-remove-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('sending-domains-remove-confirm')).toHaveAttribute('aria-disabled', 'false'));
    expect(ends).toHaveLength(0);
  });

  it('a new domain is in the list and the form is empty', async () => {
    const { user, ends } = open(payload({ domains: [domain()] }));
    api.createSendingDomain.mockResolvedValue(domain({ id: 'd-2', domain: 'news.example.com', status: 'provisioning' }));
    await user.type(await screen.findByTestId('sending-domains-add-input'), 'news.example.com');
    await user.click(screen.getByTestId('sending-domains-add-submit'));
    expect(await screen.findByTestId('sending-domain-row-d-2')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('sending-domains-add-input')).toBeEnabled());
    expect(screen.getByTestId('sending-domains-add-input')).toHaveValue('');
    expect(ends).toHaveLength(1);
  });

  it('a saved sender takes the answer, and the reading leaves alone what is typed after it', async () => {
    const { user, ends } = open(payload({ domains: [domain()] }));
    api.upsertSenderIdentity.mockResolvedValue(identity());
    const name = await screen.findByTestId('sending-identity-support-localpart');
    await user.clear(name);
    await user.type(name, 'Help');
    await user.click(screen.getByTestId('sending-identity-support-save'));
    await waitFor(() => expect(name).toHaveValue('help'));
    await waitFor(() => expect(name).toBeEnabled());
    await user.type(name, 'desk');
    await ends[0]!(payload({ domains: [domain()], identities: [identity()] }));
    expect(name).toHaveValue('helpdesk');
  });

  it('a sender that was cleared is the standard one at once', async () => {
    const { user, ends } = open(payload({ domains: [domain()], identities: [identity()] }));
    api.deleteSenderIdentity.mockResolvedValue(undefined);
    await user.click(await screen.findByTestId('sending-identity-support-clear'));
    await waitFor(() => expect(screen.queryByTestId('sending-identity-support-clear')).toBeNull());
    expect(ends).toHaveLength(1);
    expect(screen.getByTestId('sending-identity-support-save')).toHaveFocus();
  });

  it('a test message is not sent twice', async () => {
    const { user, ends } = open(payload({ domains: [domain()] }));
    api.sendSendingDomainTest.mockResolvedValue(undefined);
    const send = await screen.findByTestId('sending-domain-d-1-test-submit');
    await user.click(send);
    await waitFor(() => expect(screen.getByTestId('sending-domains-add-input')).toBeEnabled());
    expect(ends).toHaveLength(1);
    expect(send).toHaveAttribute('aria-disabled', 'true');
    await user.click(send);
    expect(api.sendSendingDomainTest).toHaveBeenCalledTimes(1);
  });

  it('a test message whose result is not stored yet stays pending, is asked for again, and then shows the result', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const before = domain({ lastTestAt: '2027-01-01T00:00:00.000Z', lastTestStatus: 'failed', lastTestError: 'refused' });
    const { ends } = open(payload({ domains: [before] }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    api.sendSendingDomainTest.mockResolvedValue(undefined);
    const send = await screen.findByTestId('sending-domain-d-1-test-submit');
    await user.click(send);
    await waitFor(() => expect(ends).toHaveLength(1));
    // The server only queued it: its answer still has the former result.
    await ends[0]!(payload({ domains: [before] }));
    expect(send).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('sending-domain-d-1-test-result')).not.toHaveTextContent('refused');
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(ends).toHaveLength(2);
    await ends[1]!(payload({ domains: [domain({ lastTestAt: '2027-01-01T00:01:00.000Z', lastTestStatus: 'sent' })] }));
    expect(send).not.toHaveAttribute('aria-disabled');
  });

  it('a test message without any result is not waited for without an end', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ends } = open(payload({ domains: [domain()] }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    api.sendSendingDomainTest.mockResolvedValue(undefined);
    const send = await screen.findByTestId('sending-domain-d-1-test-submit');
    await user.click(send);
    for (let n = 0; n < 10 && send.getAttribute('aria-disabled') === 'true'; n += 1) {
      await waitFor(() => expect(ends).toHaveLength(n + 1));
      await ends[n]!(payload({ domains: [domain()] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    }
    expect(send).not.toHaveAttribute('aria-disabled');
  });

  it('a check shows the answer, and an older reading does not replace a newer one', async () => {
    const pending = domain({ status: 'pending' });
    const { user, ends } = open(payload({ domains: [pending, second] }));
    api.requestSendingDomainCheck.mockResolvedValue(domain({ status: 'pending', lastCheckedAt: '2027-01-01T00:00:00.000Z' }));
    const check = await screen.findByTestId('sending-domain-d-1-check');
    await user.click(check);
    await waitFor(() => expect(check).toBeEnabled());
    await user.click(check);
    await waitFor(() => expect(ends).toHaveLength(2));
    await ends[1]!(payload({ domains: [domain({ status: 'verified' }), second] }));
    await ends[0]!(payload({ domains: [pending, second] }));
    expect(screen.getByTestId('sending-domain-d-1-test-submit')).toBeInTheDocument();
  });
});
