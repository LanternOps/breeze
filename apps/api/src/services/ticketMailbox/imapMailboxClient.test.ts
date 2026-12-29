import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LookupFunction } from 'node:net';
import { probeImapMailbox } from './imapMailboxClient';

const client = vi.hoisted(() => ({
  connect: vi.fn(), mailboxOpen: vi.fn(), close: vi.fn(), on: vi.fn(),
}));
vi.mock('imapflow', () => ({
  ImapFlow: vi.fn(function () { return client; }),
}));
import { ImapFlow } from 'imapflow';

const host = 'mail.example';
const lookup: LookupFunction = vi.fn();
const destination = { host, port: 993, servername: host, rejectUnauthorized: true, lookup } as const;
const credentials = { host, username: 'support', password: 'test-app-password', folder: 'Support' };

describe('probeImapMailbox', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    client.connect.mockResolvedValue(undefined);
    client.mailboxOpen.mockResolvedValue(undefined);
  });

  it('opens the folder read-only over guarded mandatory TLS and closes the client', async () => {
    await probeImapMailbox(destination, credentials);
    expect(ImapFlow).toHaveBeenCalledWith(expect.objectContaining({
      host, port: 993, secure: true, tls: { servername: host, rejectUnauthorized: true, lookup }, logger: false,
    }));
    expect(client.mailboxOpen).toHaveBeenCalledWith('Support', { readOnly: true });
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('closes after login failure and does not expose the provider error', async () => {
    client.connect.mockRejectedValue(new Error(credentials.password));
    await expect(probeImapMailbox(destination, credentials)).rejects.toThrow('Could not sign in to IMAP');
    expect(client.mailboxOpen).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });
});
