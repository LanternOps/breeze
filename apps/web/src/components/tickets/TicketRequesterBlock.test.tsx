import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import TicketRequesterBlock from './TicketRequesterBlock';

const fetchMock = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }>, scope: 'partner' }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchMock(...a),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u-1', permissions: auth.permissions } }),
}));
vi.mock('../../lib/authScope', async (orig) => ({ ...(await orig<object>()), useJwtClaims: () => ({ status: 'resolved', claims: { scope: auth.scope, orgId: null, partnerId: 'p-1' } }) }));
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

function renderBlock(trust: unknown, onContactConfirmed = vi.fn(), onSave = vi.fn()) {
  render(
    <TicketRequesterBlock
      ticket={ticket(trust)}
      merged={false}
      canEdit
      canWriteOrg
      callerRevision={0}
      onCallerChanged={vi.fn()}
      onSave={onSave}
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

  describe('TicketRequesterBlock contact selection', () => {
    beforeEach(() => {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async (url: string) => String(url).startsWith('/tickets/requesters')
        ? res({ data: [{ id: 'login-1', name: 'Portal User', email: 'portal@example.com' }] })
        : res({ data: [{ id: 'contact-2', name: 'Contact Two', email: 'two@example.com' }], pagination: { total: 1 } }));
    });

    it('sends a contact link, not a portal login or stale snapshot, when the requester changes', async () => {
      const onSave = vi.fn();
      renderBlock(null, vi.fn(), onSave);
      expect(fetchMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      await screen.findByRole('option', { name: 'Contact Two (two@example.com)' });
      expect(screen.getByRole('option', { name: 'Portal User (portal@example.com)' })).toBeTruthy();
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: 'contact:contact-2' } });
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
      expect(onSave).toHaveBeenCalledWith({ submittedBy: null, requesterContactId: 'contact-2' });
    });

    it.each([
      ['a 500', () => res({ error: 'boom' }, 500)],
      ['no answer', () => { throw new TypeError('Failed to fetch'); }],
    ])('says which list is missing from the choice, and Retry brings it (%s)', async (_name, fail) => {
      const base = fetchMock.getMockImplementation()!;
      let down = true;
      fetchMock.mockImplementation(async (url: string) => (down && String(url).includes('/contacts?') ? fail() : base(url)));
      renderBlock(null);
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      expect(await screen.findByText(/Organization contacts could not be loaded/)).toBeInTheDocument();
      expect(await screen.findByRole('option', { name: 'Portal User (portal@example.com)' })).toBeInTheDocument();
      down = false;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('option', { name: 'Contact Two (two@example.com)' })).toBeInTheDocument();
      expect(screen.queryByText(/Organization contacts could not be loaded/)).toBeNull();
    });

    it('a refused list has no Retry', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string) => (String(url).includes('/contacts?') ? res({ error: 'no' }, 403) : base(url)));
      renderBlock(null);
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      expect(await screen.findByText(/Organization contacts could not be loaded\. You don't have permission/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('keeps the existing contact when opening and saving without edits, even if it is not in the options', async () => {
      const onSave = vi.fn();
      renderBlock(null, vi.fn(), onSave);
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      expect(screen.getByTestId('ticket-workbench-requester-select')).toHaveValue('contact:contact-1');
      await screen.findByRole('option', { name: 'Contact Two (two@example.com)' });
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: 'contact:contact-2' } });
      expect(screen.getByRole('option', { name: 'Pat' })).toHaveValue('contact:contact-1');
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: 'contact:contact-1' } });
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
      expect(onSave).not.toHaveBeenCalled();
    });

    it.each([
      { email: 'new@example.com', optIn: false },
      { email: 'new@example.com', optIn: true },
      { email: '', optIn: false },
    ])('creates a contact only after explicit opt-in: %o', async ({ email, optIn }) => {
      const onSave = vi.fn();
      renderBlock(null, vi.fn(), onSave);
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: '__manual__' } });
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-name'), { target: { value: 'New Person' } });
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-email'), { target: { value: email } });
      const checkbox = screen.getByTestId('ticket-workbench-save-requester-contact');
      expect(checkbox).not.toBeChecked();
      if (optIn) fireEvent.click(checkbox);
      if (!email) expect(checkbox).toBeDisabled();
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
      expect(onSave).toHaveBeenCalledWith({
        submittedBy: null, submitterName: 'New Person', submitterEmail: email || null,
        ...(email ? (optIn ? { saveRequesterContact: true } : {}) : { requesterContactId: null }),
      });
    });

    it('clears opt-in when changing the email, changing the selection, or reopening the editor', () => {
      renderBlock(null);
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: '__manual__' } });
      const checkbox = () => screen.getByTestId('ticket-workbench-save-requester-contact');
      fireEvent.click(checkbox());
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-email'), { target: { value: 'other@example.com' } });
      expect(checkbox()).not.toBeChecked();
      fireEvent.click(checkbox());
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: '' } });
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: '__manual__' } });
      expect(checkbox()).not.toBeChecked();
      fireEvent.click(checkbox());
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-cancel'));
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: '__manual__' } });
      expect(checkbox()).not.toBeChecked();
    });

    it('saves an otherwise unchanged manual requester when contact creation is explicitly selected', () => {
      const onSave = vi.fn();
      render(<TicketRequesterBlock ticket={{
        id: 'tk-1', orgId: 'org-1', submittedBy: null, requesterContactId: null,
        submitterName: 'Pat', submitterEmail: 'pat@example.com',
      } as never} merged={false} canEdit canWriteOrg
        callerRevision={0} onCallerChanged={vi.fn()} onSave={onSave} onContactConfirmed={vi.fn()} />);
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
      fireEvent.click(screen.getByTestId('ticket-workbench-save-requester-contact'));
      fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
      expect(onSave).toHaveBeenCalledWith({
        submittedBy: null, submitterName: 'Pat', submitterEmail: 'pat@example.com', saveRequesterContact: true,
      });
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

describe('TicketRequesterBlock — Breeze Assist requests (#13240 W05)', () => {
  /** The visible words, without the direction isolates around each value. */
  const words = (testId: string) => (screen.getByTestId(testId).textContent ?? '').replace(/[\u2068\u2069]/g, '');
  const ASSIST = {
    entryPoint: 'form', wantsPerson: false, blocking: false, ownerDisplayName: 'dlopez',
    deviceHostname: 'DANA-LT-042', contactHint: 'Teams, after 2pm', hasConversation: false,
  };
  function renderAssist(assist: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
    render(
      <TicketRequesterBlock
        ticket={{
          id: 'tk-1', orgId: 'org-1', source: 'assist', submittedBy: null, submitterName: 'dlopez',
          submitterEmail: null, requesterContactId: null, requesterContactTrust: null, assist, ...extra,
        } as never}
        merged={false}
        canEdit
        canWriteOrg
        callerRevision={0}
        onCallerChanged={vi.fn()}
        onSave={vi.fn()}
        onContactConfirmed={vi.fn()}
      />,
    );
  }
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => res({ data: [] }));
  });

  it('the requester block shows the account line and the contact hint', () => {
    renderAssist(ASSIST);
    expect(words('ticket-requester-assist-account')).toBe('OS account dlopez on DANA-LT-042, confirmed by the Breeze agent. Not linked to a contact.');
    expect(words('ticket-requester-assist-contact-hint')).toBe('Best way to reach them: Teams, after 2pm');
    // The contact picker stays: a technician links the contact by hand.
    expect(screen.getByTestId('ticket-workbench-requester-edit')).toBeTruthy();
  });

  it('has defined wording when the account name or the device is missing', () => {
    renderAssist({ ...ASSIST, ownerDisplayName: null });
    expect(words('ticket-requester-assist-account')).toBe('An OS account on DANA-LT-042, confirmed by the Breeze agent. Not linked to a contact.');
  });

  it.each([
    [{ deviceHostname: null }, 'OS account dlopez, confirmed by the Breeze agent. Not linked to a contact.'],
    [{ ownerDisplayName: null, deviceHostname: null }, 'An OS account, confirmed by the Breeze agent. Not linked to a contact.'],
    [{ ownerDisplayName: '   ' }, 'An OS account on DANA-LT-042, confirmed by the Breeze agent. Not linked to a contact.'],
  ])('missing parts %o', (over, text) => {
    renderAssist({ ...ASSIST, ...over });
    expect(words('ticket-requester-assist-account')).toBe(text);
  });

  it('drops "Not linked to a contact" once a technician has linked one', () => {
    renderAssist(ASSIST, { requesterContactId: 'contact-1' });
    const line = screen.getByTestId('ticket-requester-assist-account');
    expect(words('ticket-requester-assist-account')).toBe('OS account dlopez on DANA-LT-042, confirmed by the Breeze agent.');
    expect(line).not.toHaveTextContent('Not linked');
  });

  it('omits the hint line when there is no hint, and shows nothing for an ordinary ticket', () => {
    renderAssist({ ...ASSIST, contactHint: null });
    expect(screen.queryByTestId('ticket-requester-assist-contact-hint')).toBeNull();
    document.body.innerHTML = '';
    renderAssist(null);
    expect(screen.queryByTestId('ticket-requester-assist-account')).toBeNull();
  });

  it('shows the blocking flag; Wants a person is the focus header chip, not repeated here (#13240 W07)', () => {
    renderAssist({ ...ASSIST, blocking: true, wantsPerson: true });
    expect(screen.getByTestId('ticket-requester-assist-blocking')).toHaveTextContent('Stopping their work');
    expect(screen.queryByText('Wants a person')).toBeNull();
    expect(screen.queryByTestId('ticket-requester-assist-wants-person')).toBeNull();
    document.body.innerHTML = '';
    renderAssist(ASSIST);
    expect(screen.queryByTestId('ticket-requester-assist-blocking')).toBeNull();
  });

  it('isolates the direction of each requester value inside the sentence (right-to-left account name)', () => {
    const rtlName = 'דנה';
    renderAssist({ ...ASSIST, ownerDisplayName: rtlName, deviceHostname: 'DANA-LT-042', contactHint: 'טלפון 050' });
    const FSI = '\u2068';
    const PDI = '\u2069';
    expect(screen.getByTestId('ticket-requester-assist-account').textContent).toBe(
      `OS account ${FSI}${rtlName}${PDI} on ${FSI}DANA-LT-042${PDI}, confirmed by the Breeze agent. Not linked to a contact.`,
    );
    expect(screen.getByTestId('ticket-requester-assist-contact-hint').textContent).toBe(
      `Best way to reach them: ${FSI}טלפון 050${PDI}`,
    );
  });

  it('offers the assistant conversation only when the request has one, and opens it in a drawer', async () => {
    renderAssist(ASSIST);
    expect(screen.queryByTestId('ticket-requester-assist-conversation')).toBeNull();
    document.body.innerHTML = '';

    fetchMock.mockImplementation(async (url: string) => (String(url).endsWith('/assist-conversation')
      ? res({ messages: [{ role: 'user', text: 'Printer offline', createdAt: '2026-12-07T10:00:01.000Z' }], truncated: false })
      : res({ data: [] })));
    renderAssist({ ...ASSIST, entryPoint: 'chat', hasConversation: true });
    const link = screen.getByTestId('ticket-requester-assist-conversation');
    expect(link).toHaveTextContent('View the assistant conversation');
    expect(screen.queryByTestId('ticket-assist-conversation')).toBeNull();
    fireEvent.click(link);
    expect(await screen.findByTestId('ticket-assist-conversation')).toBeTruthy();
    expect(await screen.findByText('Printer offline')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1/assist-conversation');
  });

  it('renders requester-supplied text as text, never as markup or a link, and lets it wrap', () => {
    const hint = '<a href="https://evil.example">call me</a> ' + 'x'.repeat(200);
    renderAssist({ ...ASSIST, ownerDisplayName: '<b>dlopez</b>', contactHint: hint });
    const line = screen.getByTestId('ticket-requester-assist-account');
    const hintLine = screen.getByTestId('ticket-requester-assist-contact-hint');
    expect(words('ticket-requester-assist-account')).toContain('OS account <b>dlopez</b> on DANA-LT-042');
    expect(line.querySelector('b')).toBeNull();
    expect(hintLine.querySelector('a')).toBeNull();
    expect(words('ticket-requester-assist-contact-hint')).toBe(`Best way to reach them: ${hint}`);
    expect(hintLine.className).toContain('break-words');
    expect(line.className).toContain('break-words');
  });
});

describe('the way to the requester', () => {
  const show = (over: object) => render(
    <TicketRequesterBlock ticket={{ ...(ticket(null) as object), orgName: 'Contoso', ...over } as never} merged={false} canEdit canWriteOrg callerRevision={0}
      onCallerChanged={vi.fn()} onSave={vi.fn()} onContactConfirmed={vi.fn()} />,
  );

  beforeEach(() => { auth.permissions = [{ resource: 'organizations', action: 'read' }]; auth.scope = 'partner'; });

  it('a requester who is a contact has a link to the contacts of the organization', () => {
    show({});
    expect(screen.getByRole('link', { name: 'Contacts of Contoso' })).toHaveAttribute('href', '/organizations/org-1#contacts');
  });

  it.each([['without the permission', [], 'partner'], ['signed in to one organization', [{ resource: 'organizations', action: 'read' }], 'organization']])(
    'no link for a person who cannot open the organization (%s)', (_name, permissions, scope) => {
      Object.assign(auth, { permissions, scope });
      show({});
      expect(screen.queryByTestId('ticket-workbench-requester-contacts')).toBeNull();
    });

  it('a typed requester is no contact: no link', () => {
    show({ requesterContactId: null });
    expect(screen.queryByTestId('ticket-workbench-requester-contacts')).toBeNull();
  });
});
