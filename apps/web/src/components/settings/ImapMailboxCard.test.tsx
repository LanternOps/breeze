import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ImapMailboxCard from './ImapMailboxCard';
import { PageWithGuard, asksBeforeLeaving } from './unsavedFormsFixture';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
const account = vi.hoisted(() => ({ canManagePartnerWide: true }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth, registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: account }),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const id = '67ff4d79-e01e-4f52-a132-ce3b2341961b';
const row = {
  id, provider: 'imap', mailboxAddress: 'help@example.com', status: 'connected',
  imapSettings: { host: 'mail.example.com', username: 'support', folder: 'INBOX' },
};

describe('IMAP mailbox settings', () => {
  beforeEach(() => { fetchWithAuth.mockReset(); account.canManagePartnerWide = true; });

  describe('without access to all organizations', () => {
    const reason = 'Adding, changing or disabling a mailbox requires full partner org access.';
    const isOff = (name: string) => {
      expect(screen.getByRole('button', { name })).toBeDisabled();
      expect(screen.getByRole('button', { name })).toHaveAccessibleDescription(reason);
    };

    it('Add, Edit and Disable are off, with the reason', async () => {
      account.canManagePartnerWide = false;
      fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [row] }));
      render(<ImapMailboxCard />);
      await screen.findByText('help@example.com');
      ['Add IMAP mailbox', 'Edit connection', 'Disable mailbox'].forEach(isOff);
    });

    it('Add is off, with the reason, with no mailbox connected', async () => {
      account.canManagePartnerWide = false;
      fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [] }));
      render(<ImapMailboxCard />);
      await screen.findByRole('button', { name: 'Add IMAP mailbox' });
      isOff('Add IMAP mailbox');
    });

    it('Save is off, with the reason, in a form that is open when the access ends', async () => {
      fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [row] }));
      const { rerender } = render(<ImapMailboxCard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Edit connection' }));
      expect(screen.queryByText(reason)).not.toBeInTheDocument();
      account.canManagePartnerWide = false;
      rerender(<ImapMailboxCard />);
      isOff('Test and save');
    });

    it('Re-baseline is off, with the reason, while polling is paused for it', async () => {
      account.canManagePartnerWide = false;
      fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [{ ...row, status: 'rebaseline_required' }] }));
      render(<ImapMailboxCard />);
      await screen.findByText('Polling paused');
      isOff('Re-baseline');
    });
  });

  it('does not offer mailbox setup when the operator has not enabled it', async () => {
    fetchWithAuth.mockResolvedValueOnce(Response.json({ connections: [row] }));
    render(<ImapMailboxCard />);
    expect(await screen.findByText('help@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add IMAP mailbox' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disable mailbox' })).toBeInTheDocument();
  });

  // #10952 review: every non-connected, non-paused status has its own label —
  // a failed sign-in must not read as "Mailbox disabled".
  it.each([
    ['error', 'Needs attention'],
    ['reauth_required', 'Re-auth required'],
    ['disabled', 'Disabled'],
  ])('labels a %s mailbox with its own status text', async (status, label) => {
    fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [{ ...row, status }] }));
    render(<ImapMailboxCard />);
    await screen.findByText('help@example.com');
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByText('Mailbox disabled')).not.toBeInTheDocument();
  });

  it('tests and saves the credentials, then refreshes without filling the password back in', async () => {
    fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [] }))
      .mockResolvedValueOnce(Response.json({ connectionId: id, status: 'connected' }))
      .mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [row] }));
    render(<ImapMailboxCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add IMAP mailbox' }));
    fireEvent.change(screen.getByLabelText('Mailbox address'), { target: { value: row.mailboxAddress } });
    fireEvent.change(screen.getByLabelText('IMAP hostname'), { target: { value: row.imapSettings.host } });
    fireEvent.change(screen.getByLabelText('IMAP username'), { target: { value: row.imapSettings.username } });
    fireEvent.change(screen.getByLabelText('IMAP app password'), { target: { value: 'test-app-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test and save' }));
    expect(await screen.findByText('Connection verified')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/mailbox/connect/imap', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        mailboxAddress: row.mailboxAddress, host: row.imapSettings.host, username: row.imapSettings.username,
        password: 'test-app-password', folder: 'INBOX',
      }),
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit connection' }));
    expect(screen.getByLabelText('IMAP app password')).toHaveValue('');
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
  });

  it('pauses polling and re-baselines the mailbox in one action when the folder was re-indexed', async () => {
    fetchWithAuth.mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [{ ...row, status: 'rebaseline_required' }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, status: 'connected' }))
      .mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [row] }));
    render(<ImapMailboxCard />);
    expect(await screen.findByText('Polling paused')).toBeInTheDocument();
    expect(screen.getByText('The folder was re-indexed on the mail server, so the saved read position is no longer valid.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Re-baseline' }));
    expect(await screen.findByText(/mail already in the folder stays un-imported \(including mail that arrived during the pause\)/)).toBeInTheDocument();
    const confirms = screen.getAllByRole('button', { name: 'Re-baseline' });
    fireEvent.click(confirms[confirms.length - 1]);
    expect(await screen.findByText('Connection verified')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith(`/tickets/mailbox/connections/${id}/imap/rebaseline`, expect.objectContaining({ method: 'POST' }));
    expect(screen.queryByRole('button', { name: 'Re-baseline' })).not.toBeInTheDocument();
  });

  it('offers Retry when the mailboxes cannot be read, and shows them after it', async () => {
    fetchWithAuth.mockResolvedValueOnce(Response.json({ error: 'boom' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [row] }));
    render(<ImapMailboxCard />);
    fireEvent.click(await screen.findByTestId('imap-mailbox-error-retry'));
    expect(await screen.findByText('help@example.com')).toBeInTheDocument();
    expect(screen.queryByTestId('imap-mailbox-error')).not.toBeInTheDocument();
  });
});

describe('IMAP mailbox settings: leaving the page', () => {
  it('asks while the open form differs from what is stored', async () => {
    fetchWithAuth.mockReset().mockResolvedValueOnce(Response.json({ imapAvailable: true, connections: [row] }));
    render(<PageWithGuard><ImapMailboxCard /></PageWithGuard>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit connection' }));
    expect(asksBeforeLeaving()).toBe(false);
    const host = screen.getByLabelText('IMAP hostname');
    fireEvent.change(host, { target: { value: 'other.example.com' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(host, { target: { value: row.imapSettings.host } });
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.change(host, { target: { value: 'other.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(asksBeforeLeaving()).toBe(false);
  });
});
