import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const { fetchWithAuth, fetchAllOrganizationsFrom, grantedActions, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  fetchAllOrganizationsFrom: vi.fn(),
  grantedActions: new Set<string>(['ticket_mailbox:read', 'ticket_mailbox:admin']),
  showToast: vi.fn(),
}));
const account = vi.hoisted(() => ({ canManagePartnerWide: true }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: any[]) => fetchWithAuth(...a),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: account }),
}));
vi.mock('../../lib/fetchAllOrganizations', () => ({
  fetchAllOrganizationsFrom: (...a: any[]) => fetchAllOrganizationsFrom(...a),
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({
    can: (resource: string, action: string) => grantedActions.has(`${resource}:${action}`),
  }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login', useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }) }));
vi.mock('../shared/Toast', () => ({ showToast }));

vi.mock('../../lib/runAction', () => {
  class ActionError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return {
    ActionError,
    handleActionError: vi.fn(),
    runAction: async (opts: any) => {
      const res = await opts.request();
      const data = await res.json().catch(() => null);
      if (res.status === 401) {
        opts.onUnauthorized?.();
        throw new ActionError('Unauthorized', 401);
      }
      // Faithful to the real runAction: a non-OK response (and an HTTP-200
      // {success:false} body) is a FAILURE, not a silent success. Tests must not
      // be able to pass a handler that ignores a failed request.
      if (!res.ok || (data && typeof data === 'object' && data.success === false)) {
        // The real runAction shows an error toast for a non-401 failure before
        // throwing; mirror that so a test can assert feedback is surfaced.
        showToast({ type: 'error', message: opts.errorFallback ?? 'failed' });
        throw new ActionError(opts.errorFallback ?? 'failed', res.status ?? 0);
      }
      return opts.parseSuccess ? opts.parseSuccess(data) : data;
    },
  };
});

import GmailMailboxCard from './GmailMailboxCard';
import { PageWithGuard, asksBeforeLeaving } from './unsavedFormsFixture';
import { orgScopeChanged } from '../../lib/orgScopeStamp';

function jsonRes(body: any, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

const GROW = { id: 'g1', provider: 'gmail', orgId: 'org-1', mailboxAddress: 'help@client.example', displayName: 'Help', status: 'connected', lastPolledAt: null, lastMessageAt: null };

describe('GmailMailboxCard', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    fetchAllOrganizationsFrom.mockReset();
    showToast.mockReset();
    account.canManagePartnerWide = true;
    fetchAllOrganizationsFrom.mockResolvedValue([{ id: 'org-1', name: 'Acme' }]);
    grantedActions.clear();
    grantedActions.add('ticket_mailbox:read');
    grantedActions.add('ticket_mailbox:admin');
  });

  it('hides the surface and does not fetch without read permission', () => {
    grantedActions.clear();
    render(<GmailMailboxCard />);
    expect(screen.queryByTestId('gmail-mailbox-card')).not.toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('without access to all organizations every change is off, with the reason', async () => {
    account.canManagePartnerWide = false;
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, status: 'reauth_required' }] }));
    render(<GmailMailboxCard />);
    await screen.findByText('help@client.example');
    const controls = [
      ...['gmail-handling-edit', 'gmail-reconnect', 'gmail-disconnect', 'gmail-org', 'gmail-connect'].map((id) => screen.getByTestId(id)),
      ...screen.getAllByRole('textbox'),
    ];
    expect(controls).toHaveLength(7);
    for (const control of controls) {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(
        'Connecting, changing or disconnecting a mailbox requires full partner org access.');
    }
  });

  it('gives no reason to a person who can change the mailbox', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW] }));
    render(<GmailMailboxCard />);
    expect(await screen.findByTestId('gmail-disconnect')).toBeEnabled();
    expect(screen.getByTestId('gmail-handling-edit')).toBeEnabled();
    expect(screen.queryByTestId('gmail-partner-wide-needed')).not.toBeInTheDocument();
  });

  it('shows a load error (not a false empty state) when the connections list fetch fails', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'unavailable' }, false, 503));
    render(<GmailMailboxCard />);
    expect(await screen.findByTestId('gmail-load-error')).toBeInTheDocument();
    // It must NOT claim the mailbox is simply not connected.
    expect(screen.queryByText(/No Gmail mailbox connected/i)).not.toBeInTheDocument();
  });

  it('lists gmail rows and filters out m365 rows', async () => {
    fetchWithAuth.mockResolvedValueOnce(
      jsonRes({
        connections: [
          GROW,
          { id: 'm1', provider: 'm365', orgId: null, mailboxAddress: 'support@a.com', displayName: 'Support', status: 'connected', lastPolledAt: null, lastMessageAt: null },
        ],
      }),
    );
    render(<GmailMailboxCard />);
    expect(await screen.findByText('help@client.example')).toBeInTheDocument();
    // the m365 row belongs to the Microsoft card and must not appear here
    expect(screen.queryByText('support@a.com')).not.toBeInTheDocument();
  });

  it('names the organization whose Google Workspace connection holds each mailbox credential', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW, { ...GROW, id: 'g9', orgId: 'org-hidden', mailboxAddress: 'other@client.example' }] }));
    render(<GmailMailboxCard />);
    await screen.findByText('help@client.example');
    await waitFor(() => {
      const lines = screen.getAllByTestId('gmail-credential-org').map((el) => el.textContent);
      expect(lines[0]).toContain('Acme');
      expect(lines[1]).toContain('an organization you cannot view');
    });
  });

  it('treats one malformed connection row as a load error, never as "no mailbox connected"', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, status: 42 }] }));
    render(<GmailMailboxCard />);
    expect(await screen.findByTestId('gmail-load-error')).toBeInTheDocument();
    expect(screen.queryByText(/No Gmail mailbox connected/i)).not.toBeInTheDocument();
  });

  it('says the organization list failed, disables the picker, and does not claim the org is hidden', async () => {
    fetchAllOrganizationsFrom.mockReset();
    fetchAllOrganizationsFrom.mockRejectedValue(new Error('503'));
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW] }));
    render(<GmailMailboxCard />);
    expect(await screen.findByTestId('gmail-orgs-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('gmail-org')).toBeDisabled();
    await screen.findByText('help@client.example');
    const line = screen.getByTestId('gmail-credential-org').textContent ?? '';
    expect(line).toContain('org-1');
    expect(line).not.toContain('an organization you cannot view');
  });

  it('shows status but no mutation controls with read-only permission', async () => {
    grantedActions.delete('ticket_mailbox:admin');
    // No organizations:read either: the org list is never fetched for this user,
    // and the name comes from the connection row itself.
    fetchAllOrganizationsFrom.mockRejectedValue(new Error('403'));
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, orgName: 'Acme', status: 'reauth_required' }] }));
    render(<GmailMailboxCard />);
    expect(await screen.findByText('help@client.example')).toBeInTheDocument();
    expect(screen.queryByTestId('gmail-connect')).not.toBeInTheDocument();
    expect(screen.queryByTestId('gmail-reconnect')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /disconnect/i })).not.toBeInTheDocument();
    // Read-only users still see which organization's credential the mailbox uses.
    expect(screen.getByTestId('gmail-credential-org').textContent).toContain('Acme');
    expect(fetchAllOrganizationsFrom).not.toHaveBeenCalled();
  });

  it('connects a new gmail mailbox via the DWD route with the selected org', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [] })); // initial refresh
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connectionId: 'g2', status: 'connected' })); // connect
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [] })); // post-connect refresh

    render(<GmailMailboxCard />);
    await screen.findByTestId('gmail-mailbox-card');
    await waitFor(() => expect(fetchAllOrganizationsFrom).toHaveBeenCalled());

    fireEvent.change(screen.getByTestId('gmail-org'), { target: { value: 'org-1' } });
    fireEvent.change(screen.getByLabelText(/mailbox address/i), { target: { value: 'help@client.example' } });
    fireEvent.click(screen.getByTestId('gmail-connect'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/tickets/mailbox/connect/gmail');
      expect(call).toBeTruthy();
      expect(call![1].method).toBe('POST');
      expect(JSON.parse(call![1].body)).toMatchObject({ orgId: 'org-1', mailboxAddress: 'help@client.example' });
    });
  });

  it('does not say that no mailbox is connected beside the message that the first one is', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [] }));
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connectionId: 'g1', status: 'connected' }));
    let answer!: (r: unknown) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    render(<GmailMailboxCard />);
    expect(await screen.findByText('No Gmail mailbox connected yet.')).toBeInTheDocument();
    fireEvent.change(await screen.findByTestId('gmail-org'), { target: { value: 'org-1' } });
    fireEvent.change(screen.getByLabelText(/mailbox address/i), { target: { value: 'help@client.example' } });
    fireEvent.click(screen.getByTestId('gmail-connect'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('No Gmail mailbox connected yet.')).toBeNull();
    answer(jsonRes({ connections: [GROW] }));
    expect(await screen.findByText('help@client.example')).toBeInTheDocument();
  });

  it('a list that arrived while the mailbox was being connected stays on screen', async () => {
    const waiting: Array<(r: unknown) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise((r) => { waiting.push(r); }));
    render(<GmailMailboxCard />);
    fireEvent.change(await screen.findByTestId('gmail-org'), { target: { value: 'org-1' } });
    fireEvent.change(screen.getByLabelText(/mailbox address/i), { target: { value: 'second@example.com' } });
    fireEvent.click(screen.getByTestId('gmail-connect'));
    await waitFor(() => expect(waiting).toHaveLength(2));
    waiting[0]!(jsonRes({ connections: [GROW] }));
    await screen.findByText('help@client.example');
    waiting[1]!(jsonRes({ connectionId: 'g2', status: 'connected' }));
    await waitFor(() => expect(waiting).toHaveLength(3));
    expect(screen.getByText('help@client.example')).toBeInTheDocument();
  });

  it('surfaces a failed connect (e.g. no Google Workspace credential) and does not clear the form', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [] })); // initial refresh
    // 400 no_google_connection — the faithful runAction mock throws ActionError.
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'no_google_connection' }, false, 400));

    render(<GmailMailboxCard />);
    await screen.findByTestId('gmail-mailbox-card');
    await waitFor(() => expect(fetchAllOrganizationsFrom).toHaveBeenCalled());

    fireEvent.change(screen.getByTestId('gmail-org'), { target: { value: 'org-1' } });
    const addr = screen.getByLabelText(/mailbox address/i) as HTMLInputElement;
    fireEvent.change(addr, { target: { value: 'help@client.example' } });
    fireEvent.click(screen.getByTestId('gmail-connect'));

    await waitFor(() => {
      expect(fetchWithAuth.mock.calls.some((c) => c[0] === '/tickets/mailbox/connect/gmail')).toBe(true);
    });
    // The failure is SURFACED to the user (real runAction toasts non-401 failures).
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    // And the address field is NOT cleared (only a success clears it).
    expect(addr.value).toBe('help@client.example');
  });

  it('reconnects an existing row against its own org (provider-correct, not the Microsoft consent path)', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, status: 'reauth_required' }] }));
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connectionId: 'g1', status: 'connected' })); // reconnect
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW] })); // refresh

    render(<GmailMailboxCard />);
    fireEvent.click(await screen.findByTestId('gmail-reconnect'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/tickets/mailbox/connect/gmail');
      expect(call).toBeTruthy();
      expect(JSON.parse(call![1].body)).toMatchObject({ orgId: 'org-1', mailboxAddress: 'help@client.example' });
    });
  });

  it('disables disconnect while a reconnect is in flight (guards the resurrect-vs-disconnect race)', async () => {
    let resolveConnect!: (v: any) => void;
    const pending = new Promise((r) => { resolveConnect = r; });
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, status: 'reauth_required' }] })); // initial
    fetchWithAuth.mockReturnValueOnce(pending as any); // reconnect POST stays pending
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW] })); // post-reconnect refresh

    render(<GmailMailboxCard />);
    fireEvent.click(await screen.findByTestId('gmail-reconnect'));

    await waitFor(() =>
      expect((screen.getByTestId('gmail-disconnect') as HTMLButtonElement).disabled).toBe(true),
    );
    // Let the reconnect finish so state settles.
    resolveConnect(jsonRes({ connectionId: 'g1', status: 'connected' }));
    await waitFor(() =>
      expect((screen.getByTestId('gmail-disconnect') as HTMLButtonElement).disabled).toBe(false),
    );
  });

  it('disconnects a row via DELETE on the shared connection endpoint', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW] }));
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ ok: true })); // delete
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [] })); // refresh

    render(<GmailMailboxCard />);
    fireEvent.click(await screen.findByRole('button', { name: /disconnect/i }));
    expect(screen.getByTestId('gmail-disconnect-dialog')).toHaveTextContent('Email sent to help@client.example no longer becomes tickets');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('gmail-disconnect-confirm'));

    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/tickets/mailbox/connections/g1');
      expect(call).toBeTruthy();
      expect(call![1].method).toBe('DELETE');
    });
  });

  describe('mail handling (per-mailbox mark handled, #7949)', () => {
    const HANDLED = { ...GROW, gmailHandling: { label: 'Breeze/Ticketed', archive: true, error: null, errorAt: null } };

    it('says it is off for a mailbox without a label (and for an older API without the field)', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, gmailHandling: { label: null, archive: true, error: null, errorAt: null } }, { ...GROW, id: 'g2', mailboxAddress: 'b@client.example' }] }));
      render(<GmailMailboxCard />);
      await screen.findByText('help@client.example');
      const lines = screen.getAllByTestId('gmail-handling-summary').map((el) => el.textContent);
      expect(lines).toHaveLength(2);
      for (const line of lines) expect(line).toMatch(/^Off/);
    });

    it('shows the label, the archive choice, and a recorded failure', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...HANDLED, gmailHandling: { ...HANDLED.gmailHandling, error: 'access_denied' } }] }));
      render(<GmailMailboxCard />);
      expect(await screen.findByTestId('gmail-handling-summary')).toHaveTextContent('"Breeze/Ticketed" and is archived');
      expect(screen.getByTestId('gmail-handling-error')).toHaveTextContent(/gmail\.modify/);
    });

    it('treats a malformed gmailHandling field as a load error', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [{ ...GROW, gmailHandling: { label: 5, archive: true } }] }));
      render(<GmailMailboxCard />);
      expect(await screen.findByTestId('gmail-load-error')).toBeInTheDocument();
    });

    it('read-only users see the setting but cannot change it', async () => {
      grantedActions.delete('ticket_mailbox:admin');
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [HANDLED] }));
      render(<GmailMailboxCard />);
      await screen.findByTestId('gmail-handling-summary');
      expect(screen.queryByTestId('gmail-handling-edit')).not.toBeInTheDocument();
    });

    it('saves label and archive through the row drawer with PATCH, showing the extra scope next to the field', async () => {
      fetchWithAuth
        .mockResolvedValueOnce(jsonRes({ connections: [GROW] }))
        .mockResolvedValueOnce(jsonRes({ ok: true }))
        .mockResolvedValueOnce(jsonRes({ connections: [HANDLED] }));
      render(<GmailMailboxCard />);
      fireEvent.click(await screen.findByTestId('gmail-handling-edit'));
      expect(screen.getByTestId('gmail-handling-form')).toHaveTextContent('https://www.googleapis.com/auth/gmail.modify');
      fireEvent.change(screen.getByTestId('gmail-handling-label'), { target: { value: '  Breeze/Ticketed ' } });
      fireEvent.click(screen.getByTestId('gmail-handling-archive'));
      fireEvent.click(screen.getByTestId('gmail-handling-save'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
        '/tickets/mailbox/connections/g1/gmail-handling',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ label: 'Breeze/Ticketed', archive: false }) }),
      ));
      await waitFor(() => expect(screen.queryByTestId('gmail-handling-form')).not.toBeInTheDocument());
    });

    it('a blank label turns it off, and a failed save keeps the drawer open with feedback', async () => {
      fetchWithAuth
        .mockResolvedValueOnce(jsonRes({ connections: [HANDLED] }))
        .mockResolvedValueOnce(jsonRes({ error: 'bad label' }, false, 400));
      render(<GmailMailboxCard />);
      fireEvent.click(await screen.findByTestId('gmail-handling-edit'));
      fireEvent.change(screen.getByTestId('gmail-handling-label'), { target: { value: '   ' } });
      fireEvent.click(screen.getByTestId('gmail-handling-save'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(
        '/tickets/mailbox/connections/g1/gmail-handling',
        expect.objectContaining({ body: JSON.stringify({ label: null, archive: true }) }),
      ));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(screen.getByTestId('gmail-handling-form')).toBeInTheDocument();
    });
  });
});

describe('GmailMailboxCard: leaving the page', () => {
  it('asks while the label of a mailbox is changed, and not once it is put back', async () => {
    fetchAllOrganizationsFrom.mockReset().mockResolvedValue([{ id: 'org-1', name: 'Acme' }]);
    fetchWithAuth.mockReset().mockResolvedValue(
      jsonRes({ connections: [{ ...GROW, gmailHandling: { label: 'Tickets', archive: true, error: null } }] }),
    );
    render(<PageWithGuard><GmailMailboxCard /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId('gmail-handling-edit'));
    expect(asksBeforeLeaving()).toBe(false);
    const label = screen.getByTestId('gmail-handling-label');
    fireEvent.change(label, { target: { value: 'Support' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(label, { target: { value: 'Tickets' } });
    expect(asksBeforeLeaving()).toBe(false);
  });

  describe('when the list cannot be read again after a save', () => {
    /** Saves a label for the first of two mailboxes; the read behind it gets `answer`. */
    const saveThenRead = async (answer: unknown, connections: unknown[] = [GROW, { ...GROW, id: 'g2', mailboxAddress: 'b@client.example' }]) => {
      fetchWithAuth
        .mockResolvedValueOnce(jsonRes({ connections }))
        .mockResolvedValueOnce(jsonRes({ ok: true }))
        .mockResolvedValueOnce(answer);
      render(<GmailMailboxCard />);
      fireEvent.click((await screen.findAllByTestId('gmail-handling-edit'))[0]!);
      fireEvent.change(screen.getByTestId('gmail-handling-label'), { target: { value: 'Done' } });
      fireEvent.click(screen.getByTestId('gmail-handling-save'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
      await act(async () => {});
    };

    it.each([['fails', jsonRes({ error: 'down' }, false, 500)], ['makes no sense', jsonRes({})]])('the mailboxes stay when it %s, the saved one with what was saved', async (_how, answer) => {
      await saveThenRead(answer);
      expect(screen.getByTestId('gmail-stale')).toHaveTextContent('What is shown may be out of date.');
      expect(screen.queryByTestId('gmail-load-error')).toBeNull();
      expect(screen.getAllByTestId('gmail-connection')).toHaveLength(2);
      expect(screen.getAllByTestId('gmail-handling-summary')[0]).toHaveTextContent('"Done" and is archived');

      // Once more: the notice waits for the answer, and a second press sends nothing.
      let arrive!: (res: unknown) => void;
      fetchWithAuth.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
      const retry = screen.getByTestId('gmail-stale-retry');
      fireEvent.click(retry);
      fireEvent.click(retry);
      expect(fetchWithAuth).toHaveBeenCalledTimes(4);
      expect(screen.getAllByTestId('gmail-connection')).toHaveLength(2);
      await act(async () => arrive(jsonRes({ connections: [GROW] })));
      expect(screen.queryByTestId('gmail-stale')).toBeNull();
      expect(screen.getAllByTestId('gmail-connection')).toHaveLength(1);
    });

    it.each([403, 404])('nothing stays after a %s', async (status) => {
      await saveThenRead(jsonRes({ error: 'no' }, false, status));
      expect(screen.getByTestId('gmail-load-error')).toBeInTheDocument();
      expect(screen.queryByTestId('gmail-connection')).toBeNull();
    });

    it('nothing stays once another organization is in view', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW, { ...GROW, id: 'g2' }] }));
      render(<GmailMailboxCard />);
      fireEvent.click((await screen.findAllByTestId('gmail-disconnect'))[0]!);
      orgScopeChanged();
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ ok: true })).mockResolvedValueOnce(jsonRes({}, false, 500));
      fireEvent.click(screen.getByTestId('gmail-disconnect-confirm'));
      expect(await screen.findByTestId('gmail-load-error')).toBeInTheDocument();
      expect(screen.queryByTestId('gmail-connection')).toBeNull();
    });

    it('an empty list does not stay: it would say that no mailbox is connected', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [GROW] }));
      render(<GmailMailboxCard />);
      fireEvent.click(await screen.findByTestId('gmail-disconnect'));
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ ok: true })).mockResolvedValueOnce(jsonRes({}, false, 500));
      fireEvent.click(screen.getByTestId('gmail-disconnect-confirm'));
      expect(await screen.findByTestId('gmail-load-error')).toBeInTheDocument();
      expect(screen.queryByText(/No Gmail mailbox connected/i)).toBeNull();
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ connections: [] }));
      fireEvent.click(screen.getByTestId('gmail-load-retry'));
      expect(await screen.findByText(/No Gmail mailbox connected/i)).toBeInTheDocument();
    });
  });
});

it('the focus goes to the label when its form opens, and back to the button after Cancel', async () => {
  grantedActions.add('ticket_mailbox:read').add('ticket_mailbox:admin');
  account.canManagePartnerWide = true;
  fetchAllOrganizationsFrom.mockResolvedValue([]);
  fetchWithAuth.mockReset().mockResolvedValue(jsonRes({ connections: [GROW] }));
  render(<GmailMailboxCard />);
  const edit = await screen.findByTestId('gmail-handling-edit');
  // Drawing the list takes no focus.
  expect(document.body).toHaveFocus();
  edit.focus();
  fireEvent.click(edit);
  expect(screen.getByTestId('gmail-handling-label')).toHaveFocus();
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  cancel.focus();
  fireEvent.click(cancel);
  await waitFor(() => expect(screen.getByTestId('gmail-handling-edit')).toHaveFocus());
});

describe('the focus after the question about a disconnect', () => {
  const SECOND = { ...GROW, id: 'g2', mailboxAddress: 'second@client.example' };
  const buttons = () => screen.getAllByTestId('gmail-disconnect');
  // `focused`: not every browser focuses a pressed button.
  const ask = async (focused: boolean, rows: unknown[]) => {
    grantedActions.add('ticket_mailbox:read').add('ticket_mailbox:admin');
    account.canManagePartnerWide = true;
    fetchAllOrganizationsFrom.mockResolvedValue([]);
    fetchWithAuth.mockReset().mockResolvedValueOnce(jsonRes({ connections: rows }));
    render(<GmailMailboxCard />);
    await screen.findAllByTestId('gmail-disconnect');
    if (focused) buttons()[0]!.focus();
    fireEvent.pointerDown(buttons()[0]!);
    fireEvent.click(buttons()[0]!);
  };
  // Past the moment in which the list looks for a lost focus.
  const later = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });

  it.each([true, false])('closed: on the button that asked (focused by the press: %s)', async (focused) => {
    await ask(focused, [GROW, SECOND]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await later();
    expect(buttons()[0]).toHaveFocus();
  });

  it.each([['the only one', [GROW]], ['one of two', [GROW, SECOND]]])('confirmed for %s: on the heading of the card, also after the list was read', async (_name, rows) => {
    await ask(true, rows);
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ ok: true })).mockResolvedValue(jsonRes({ connections: rows.slice(1) }));
    fireEvent.click(screen.getByTestId('gmail-disconnect-confirm'));
    await waitFor(() => expect(screen.queryByTestId('gmail-disconnect-dialog')).toBeNull());
    await later();
    expect(screen.getByRole('heading', { level: 3 })).toHaveFocus();
  });

  it('refused and then closed: on the button that asked', async () => {
    await ask(true, [GROW, SECOND]);
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'x' }, false, 500));
    fireEvent.click(screen.getByTestId('gmail-disconnect-confirm'));
    await waitFor(() => expect(buttons()[0]).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await later();
    expect(buttons()[0]).toHaveFocus();
  });
});
