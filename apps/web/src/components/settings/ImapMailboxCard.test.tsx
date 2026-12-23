import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ImapMailboxCard from './ImapMailboxCard';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const id = '67ff4d79-e01e-4f52-a132-ce3b2341961b';
const row = {
  id, provider: 'imap', mailboxAddress: 'help@example.com', status: 'connected',
  imapSettings: { host: 'mail.example.com', username: 'support', folder: 'INBOX' },
};

describe('IMAP mailbox settings', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it('does not offer mailbox setup when the operator has not enabled it', async () => {
    fetchWithAuth.mockResolvedValueOnce(Response.json({ connections: [row] }));
    render(<ImapMailboxCard />);
    expect(await screen.findByText('help@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add IMAP mailbox' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disable mailbox' })).toBeInTheDocument();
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
});
