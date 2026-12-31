import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LookupFunction } from 'node:net';
import { ImapPollError, pollImapMailbox, type ImapPollResult } from './imapPollClient';
import { MAX_IMAP_MESSAGE_BYTES } from './normalizeImapMessage';

const client = vi.hoisted(() => ({
  connect: vi.fn(), mailboxOpen: vi.fn(), search: vi.fn(), fetchOne: vi.fn(), close: vi.fn(), on: vi.fn(),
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
    client.fetchOne.mockImplementation(async (uid: string) =>
      uid === '101'
        ? { uid: 101, internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.from('first') }
        : { uid: 102, internalDate: '2026-12-29T11:00:00Z', source: Buffer.from('second') },
    );
  });

  it('searches above the cursor, fetches sources read-only and reports the mailbox state', async () => {
    const result = await pollImapMailbox(destination, pollOptions);
    expect(ImapFlow).toHaveBeenCalledWith(expect.objectContaining({
      host, port: 993, secure: true, tls: { servername: host, rejectUnauthorized: true, lookup }, logger: false,
    }));
    expect(client.mailboxOpen).toHaveBeenCalledWith('Support', { readOnly: true });
    expect(client.search).toHaveBeenCalledWith({ uid: '101:*' }, { uid: true });
    const sourceQuery = { uid: true, internalDate: true, source: { maxLength: MAX_IMAP_MESSAGE_BYTES + 1 } };
    expect(client.fetchOne).toHaveBeenNthCalledWith(1, '101', sourceQuery, { uid: true });
    expect(client.fetchOne).toHaveBeenNthCalledWith(2, '102', sourceQuery, { uid: true });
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
    expect(client.fetchOne.mock.calls.map((call) => call[0])).toEqual(['101', '102', '103', '104', '105']);
    client.search.mockResolvedValue(Array.from({ length: 60 }, (_, i) => 200 + i));
    await pollImapMailbox(destination, pollOptions);
    const capped = client.fetchOne.mock.calls.slice(5).map((call) => call[0]);
    expect(capped).toHaveLength(50);
    expect(capped[0]).toBe('200');
    expect(capped[49]).toBe('249');
  });

  it('drops UIDs the server answers below the cursor', async () => {
    // `n:*` can answer with UIDs below n; an idle mailbox must not re-download
    // its last message every sweep, and a re-baseline must not re-import the
    // newest old message.
    client.search.mockResolvedValue([99, 101, 102]);
    const result = await pollImapMailbox(destination, pollOptions);
    expect(client.fetchOne.mock.calls.map((call) => call[0])).toEqual(['101', '102']);
    expect(result.messages.map((msg) => msg.uid)).toEqual([101, 102]);
  });

  it('treats a rejected search answer as an empty sweep without losing the mailbox state', async () => {
    client.search.mockResolvedValue(false);
    const result = await pollImapMailbox(destination, pollOptions);
    expect(result).toEqual({ uidValidity: '42', uidNext: 106, messages: [] });
    expect(client.fetchOne).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('skips fetched messages without a source and maps an unparseable INTERNALDATE to null', async () => {
    client.fetchOne
      .mockResolvedValueOnce({ uid: 101, source: undefined })
      .mockResolvedValueOnce({ uid: 102, internalDate: 'not-a-date', source: Buffer.from('second') });
    const result = await pollImapMailbox(destination, pollOptions);
    expect(result.messages).toEqual([{ uid: 102, internalDate: null, source: Buffer.from('second') }]);
  });

  it('stops fetching once the shared byte budget is spent', async () => {
    client.search.mockResolvedValue(Array.from({ length: 10 }, (_, i) => 200 + i));
    client.fetchOne.mockImplementation(async (uid: string) => ({
      uid: Number(uid), internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.alloc(20 * 1024 * 1024),
    }));
    const result = await pollImapMailbox(destination, pollOptions);
    expect(client.fetchOne).toHaveBeenCalledTimes(2);
    expect(result.messages.map((msg) => msg.uid)).toEqual([200, 201]);
  });

  it('lets an over-cap source through at the cap so the sweep refuses it', async () => {
    const capped = Buffer.alloc(MAX_IMAP_MESSAGE_BYTES + 1);
    client.fetchOne.mockImplementation(async (uid: string) =>
      uid === '101'
        ? { uid: 101, internalDate: new Date('2026-12-29T10:00:00Z'), source: capped }
        : { uid: 102, internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.from('second') },
    );
    const result = await pollImapMailbox(destination, pollOptions);
    // Compare lengths, not the buffers: a deep-equality walk would iterate a
    // 25 MiB Buffer entry by entry and exhaust the heap.
    expect(result.messages.map((msg) => msg.uid)).toEqual([101, 102]);
    expect(result.messages.map((msg) => msg.source.length)).toEqual([MAX_IMAP_MESSAGE_BYTES + 1, 6]);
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

  it('rethrows the timeout when the search outlasts the sweep with nothing fetched', async () => {
    vi.useFakeTimers();
    try {
      client.search.mockImplementation(() => new Promise(() => {}));
      const pending = settled(pollImapMailbox(destination, pollOptions));
      await vi.advanceTimersByTimeAsync(60_000);
      const failure = await pending;
      // An empty batch would read as a healthy idle sweep: the worker rewrites
      // the old cursor and resets the failure count, so a stuck mailbox would
      // never surface. The timeout must count as a transient failure instead.
      expect(failure).toBeInstanceOf(ImapPollError);
      if (!(failure instanceof ImapPollError)) return;
      expect(failure.kind).toBe('transient');
      expect(failure.message).toBe('The IMAP poll timed out.');
      expect(client.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rethrows the timeout when the first message outlasts the sweep', async () => {
    vi.useFakeTimers();
    try {
      // The folder is open and the search answered, but the first message never
      // lands: a mailbox stuck on one large message must fail the sweep, not
      // return an empty success that resets the failure count.
      client.fetchOne.mockImplementation(() => new Promise(() => {}));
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

  it('returns the messages fetched so far when the timeout lands mid-batch', async () => {
    vi.useFakeTimers();
    try {
      let releaseSecond: (() => void) | undefined;
      const secondFetch = new Promise<void>((resolve) => { releaseSecond = resolve; });
      client.fetchOne.mockImplementation(async (uid: string) => {
        if (uid !== '101') await secondFetch;
        return { uid: Number(uid), internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.from(uid) };
      });
      const pending = settled(pollImapMailbox(destination, pollOptions));
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;
      // The batch already read is returned with the mailbox state so the sweep
      // persists it and the cursor advances past it, instead of the next sweep
      // repeating the whole batch.
      expect(result).toEqual({
        uidValidity: '42',
        uidNext: 106,
        messages: [{ uid: 101, internalDate: new Date('2026-12-29T10:00:00Z'), source: Buffer.from('101') }],
      });
      expect(client.close).toHaveBeenCalledOnce();
      releaseSecond?.();
    } finally {
      vi.useRealTimers();
    }
  });
});