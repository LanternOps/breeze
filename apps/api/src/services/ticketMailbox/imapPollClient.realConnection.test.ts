import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __setLookupForTests, SsrfBlockedError } from '../urlSafety';
import { getImapDestination } from './imapDestination';
import { ImapPollError, pollImapMailbox } from './imapPollClient';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __setLookupForTests(null);
});

// #10952 review: imapPollClient.test.ts replaces ImapFlow with a mock, so it
// cannot prove the poller's dialer enforces destination policy. These two
// cases mirror the connection test's real-socket assertions for the poller:
// a blocked address is refused, and a certificate for the wrong host name
// fails before sign-in.
describe('pollImapMailbox on a real TLS dialer', () => {
  const pollOptions = { username: 'support', password: 'test-app-password', folder: 'INBOX', afterUid: 0, limit: 50 };

  it('refuses an allowlisted hostname resolving to loopback', async () => {
    const host = 'mail.example.test';
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', host);
    const resolver = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    __setLookupForTests(resolver);
    const errors: Error[] = [];
    const connect = tls.connect;
    vi.spyOn(tls, 'connect').mockImplementation((options: tls.ConnectionOptions | number) => {
      if (typeof options === 'number') throw new Error('Expected TLS connection options');
      const socket = connect(options);
      socket.on('error', (error) => errors.push(error));
      return socket;
    });
    await expect(pollImapMailbox(getImapDestination(host), pollOptions)).rejects.toBeInstanceOf(ImapPollError);
    expect(resolver).toHaveBeenCalledExactlyOnceWith(host, { all: true });
    expect(errors).toEqual([expect.any(SsrfBlockedError)]);
  });

  it('rejects a trusted certificate for the wrong hostname before signing in', async () => {
    const host = 'mail.example.test';
    const certHost = 'different.example.test';
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', host);
    const dir = mkdtempSync(join(tmpdir(), 'breeze-imap-poll-tls-'));
    try {
      const keyPath = join(dir, 'key.pem');
      const certPath = join(dir, 'cert.pem');
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', `/CN=${certHost}`, '-addext', `subjectAltName=DNS:${certHost}`,
        '-keyout', keyPath, '-out', certPath,
      ], { stdio: 'ignore' });
      const cert = readFileSync(certPath);
      const server = tls.createServer({ key: readFileSync(keyPath), cert }, (socket) => socket.end());
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const port = (server.address() as AddressInfo).port;
        const connect = tls.connect;
        const errors: Error[] = [];
        vi.spyOn(tls, 'connect').mockImplementation((options: tls.ConnectionOptions | number) => {
          if (typeof options === 'number') throw new Error('Expected TLS connection options');
          // Route only this test's dial to its fixture; retain ImapFlow's TLS verification options.
          const socket = connect({ ...options, host: '127.0.0.1', port, ca: cert });
          socket.on('error', (error) => errors.push(error));
          return socket;
        });
        await expect(pollImapMailbox(getImapDestination(host), pollOptions)).rejects.toBeInstanceOf(ImapPollError);
        expect(errors).toEqual([expect.objectContaining({ code: 'ERR_TLS_CERT_ALTNAME_INVALID', host })]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
