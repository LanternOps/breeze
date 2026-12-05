import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import TicketRequesterBlock from './TicketRequesterBlock';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchMock(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => toastMock(...a) }));

// These render nothing unless their own flags are on; not under test here.
vi.mock('../callerVerification/CallerVerificationEntry', () => ({ CallerVerificationEntry: () => null }));
vi.mock('../callerVerification/TicketVerificationBadge', () => ({ TicketVerificationBadge: () => null }));
vi.mock('../aiOperator/OffboardPersonLauncher', () => ({ default: () => null }));
vi.mock('../aiOperator/OnboardPersonLauncher', () => ({ default: () => null }));

const res = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function ticket(trust: unknown) {
  return {
    id: 'tk-1', orgId: 'org-1', submittedBy: null, submitterName: 'Pat', submitterEmail: 'pat@example.com',
    requesterContactId: 'contact-1', requesterContactTrust: trust,
  } as never;
}

function renderBlock(trust: unknown, onContactConfirmed = vi.fn()) {
  render(
    <TicketRequesterBlock
      ticket={ticket(trust)}
      merged={false}
      callerRevision={0}
      onCallerChanged={vi.fn()}
      onSave={vi.fn()}
      onContactConfirmed={onContactConfirmed}
    />,
  );
  return onContactConfirmed;
}

describe('TicketRequesterBlock requester contact trust', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    toastMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/tickets/requesters')) return res({ data: [] });
      if (String(url).endsWith('/confirm-requester')) return res({ data: { confirmed: ['contact-1'], alreadyConfirmed: [], notFound: [] } });
      return res({}, 404);
    });
  });

  it('the requester chip confirms through runAction and refetches the ticket', async () => {
    const onContactConfirmed = renderBlock({ createdVia: 'email', confirmed: false });
    expect(screen.getByTestId('ticket-requester-unconfirmed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('ticket-requester-confirm'));
    await waitFor(() => expect(onContactConfirmed).toHaveBeenCalledTimes(1));
    const call = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/confirm-requester'));
    expect(call?.[0]).toBe('/orgs/contacts/contact-1/confirm-requester');
    expect(call?.[1]).toMatchObject({ method: 'POST' });
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('a failed confirm toasts and does not refetch', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/tickets/requesters')) return res({ data: [] });
      return res({ error: 'nope' }, 500);
    });
    const onContactConfirmed = renderBlock({ createdVia: 'ai', confirmed: false });
    fireEvent.click(screen.getByTestId('ticket-requester-confirm'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(onContactConfirmed).not.toHaveBeenCalled();
  });

  it('shows nothing for a confirmed, trusted, or absent contact', () => {
    renderBlock({ createdVia: 'email', confirmed: true });
    expect(screen.queryByTestId('ticket-requester-unconfirmed')).toBeNull();
  });

  it('shows nothing for a staff-created contact or when trust is null', () => {
    renderBlock({ createdVia: 'staff', confirmed: false });
    expect(screen.queryByTestId('ticket-requester-confirm')).toBeNull();
  });

  it('shows nothing when the ticket has no trust payload', () => {
    renderBlock(null);
    expect(screen.queryByTestId('ticket-requester-confirm')).toBeNull();
  });
});
