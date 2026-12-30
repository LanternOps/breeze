import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LookupFunction } from 'node:net';
import { ImapPollError, pollImapMailbox, type ImapPollResult } from './imapPollClient';

const client = vi.hoisted(() => ({
  connect: vi.fn(), mailboxOpen: vi.fn(), search: vi.fn(), fetchAll: vi.fn(), close: vi.fn(), on: vi.fn(),
}));
vi.mock('imapflow', () => ({
  ImapFlow: vi.fn(function () { return client; }),
}));
import { ImapFlow } from 'imapflow';

const host = 'mail.example';
const lookup: LookupFunction = vi.fn();
const destination = { host, port: 993, servername: host, rejectUnauthorized: true, lookup } as const;
const pollOptions = { username: 'support', password: 'test-app-password', folder: 'Support', afterUid: 100, limit: 50 };

function settled(promise: Promise<ImapPollResult>): Promise<ImapPollResult | ImapPollError> {
  return promise.then((result) => result, (error: unknown) => error as ImapPollError);
}

describe('pollImapMailbox', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    client.connect.mockResolvedValue(undefined);
    client.mailboxOpen.mockResolvedValue({ uidValidity: 42n, uidNext: 106 });
    client.search.mockResolvedValue([101, 102]);
    client.fetchAll.mockResolvedValue([
      { uid: 101, internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.from('first') },
      { uid: 102, internalDate: '2026-12-29T11:00:00Z', source: Buffer.from('second') },
    ]);
  });

  it('searches above the cursor, fetches sources read-only and reports the mailbox state', async () => {
    const result = await pollImapMailbox(destination, pollOptions);
    expect(ImapFlow).toHaveBeenCalledWith(expect.objectContaining({
      host, port: 993, secure: true, tls: { servername: host, rejectUnauthorized: true, lookup }, logger: false,
    }));
    expect(client.mailboxOpen).toHaveBeenCalledWith('Support', { readOnly: true });
    expect(client.search).toHaveBeenCalledWith({ uid: '101:*' }, { uid: true });
    expect(client.fetchAll).toHaveBeenCalledWith('101,102', { uid: true, internalDate: true, source: true }, { uid: true });
    expect(result.uidValidity).toBe('42');
    expect(result.uidNext).toBe(106);
    expect(result.messages).toEqual([
      { uid: 101, internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.from('first') },
      { uid: 102, internalDate: new Date('2026-12-29T11:00:00Z'), source: Buffer.from('second') },
    ]);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('caps the sweep to the oldest messages up to the limit', async () => {
    client.search.mockResolvedValue([105, 101, 103, 102, 104]);
    await pollImapMailbox(destination, pollOptions);
    expect(client.fetchAll.mock.calls[0]?.[0]).toBe('101,102,103,104,105');
    client.search.mockResolvedValue(Array.from({ length: 60 }, (_, i) => 200 + i));
    await pollImapMailbox(destination, pollOptions);
    const capped = client.fetchAll.mock.calls[1]?.[0].split(',') ?? [];
    expect(capped).toHaveLength(50);
    expect(capped[0]).toBe('200');
    expect(capped[49]).toBe('249');
  });

  it('treats a rejected search answer as an empty sweep without losing the mailbox state', async () => {
    client.search.mockResolvedValue(false);
    const result = await pollImapMailbox(destination, pollOptions);
    expect(result).toEqual({ uidValidity: '42', uidNext: 106, messages: [] });
    expect(client.fetchAll).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('skips fetched messages without a source and maps an unparseable INTERNALDATE to null', async () => {
    client.fetchAll.mockResolvedValue([
      { uid: 101, source: undefined },
      { uid: 102, internalDate: 'not-a-date', source: Buffer.from('second') },
    ]);
    const result = await pollImapMailbox(destination, pollOptions);
    expect(result.messages).toEqual([{ uid: 102, internalDate: null, source: Buffer.from('second') }]);
  });

  it('classifies a failed login as an auth error and does not leak the password', async () => {
    client.connect.mockRejectedValue(Object.assign(new Error(pollOptions.password), { authenticationFailed: true }));
    const failure = await settled(pollImapMailbox(destination, pollOptions));
    expect(failure).toBeInstanceOf(ImapPollError);
    if (!(failure instanceof ImapPollError)) return;
    expect(failure.kind).toBe('auth');
    expect(failure.message).toBe('Could not sign in to IMAP. Check the hostname, TLS certificate, and app password.');
    expect(failure.message).not.toContain(pollOptions.password);
    expect(client.search).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('classifies an unopenable folder as a transient error', async () => {
    client.mailboxOpen.mockRejectedValue(Object.assign(new Error('NO such mailbox'), { mailboxMissing: true }));
    const failure = await settled(pollImapMailbox(destination, pollOptions));
    expect(failure).toBeInstanceOf(ImapPollError);
    if (!(failure instanceof ImapPollError)) return;
    expect(failure.kind).toBe('transient');
    expect(failure.message).toBe('Could not open the IMAP folder. Check its name and permissions.');
    expect(client.search).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('classifies a plain connect failure as a transient error', async () => {
    client.connect.mockRejectedValue(new Error('ECONNREFUSED'));
    const failure = await settled(pollImapMailbox(destination, pollOptions));
    expect(failure).toBeInstanceOf(ImapPollError);
    if (!(failure instanceof ImapPollError)) return;
    expect(failure.kind).toBe('transient');
    expect(failure.message).toBe('The IMAP connection failed. Check TLS and reachability.');
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('stops on a connection error event raised during the sweep', async () => {
    client.connect.mockImplementation(() => new Promise(() => {}));
    let onError: ((error: Error) => void) | undefined;
    client.on.mockImplementation((_event: string, handler: (error: Error) => void) => { onError = handler; });
    const pending = settled(pollImapMailbox(destination, pollOptions));
    onError?.(new Error('socket closed'));
    const failure = await pending;
    expect(failure).toBeInstanceOf(ImapPollError);
    if (!(failure instanceof ImapPollError)) return;
    expect(failure.kind).toBe('transient');
    expect(failure.message).toBe('The IMAP connection failed. Check TLS and reachability.');
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('times out a stalled sweep', async () => {
    vi.useFakeTimers();
    try {
      client.connect.mockImplementation(() => new Promise(() => {}));
      const pending = settled(pollImapMailbox(destination, pollOptions));
      await vi.advanceTimersByTimeAsync(60_000);
      const failure = await pending;
      expect(failure).toBeInstanceOf(ImapPollError);
      if (!(failure instanceof ImapPollError)) return;
      expect(failure.kind).toBe('transient');
      expect(failure.message).toBe('The IMAP poll timed out.');
      expect(client.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});