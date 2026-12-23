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
import { ImapProbeError, probeImapMailbox } from './imapMailboxClient';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __setLookupForTests(null);
});

describe('IMAP destination policy', () => {
  it('requires an exact operator-allowlisted DNS name on self-hosted instances', () => {
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', '');
    expect(() => getImapDestination('mail.example')).toThrow();
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', ' MAIL.example., mail.example.net ');
    expect(getImapDestination('mail.example')).toMatchObject({
      host: 'mail.example',
      servername: 'mail.example',
      port: 993,
      rejectUnauthorized: true,
    });
    expect(() => getImapDestination('sub.mail.example')).toThrow();
    expect(() => getImapDestination('mail.example:993')).toThrow();
    vi.stubEnv('IS_HOSTED', 'true');
    expect(() => getImapDestination('mail.example')).toThrow();
  });

  it.each(['localhost', 'metadata.google.internal', '127.1', 'https://mail.example'])(
    'refuses %s even if listed by the operator',
    (host) => {
      vi.stubEnv('IS_HOSTED', 'false');
      vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', host);
      expect(() => getImapDestination(host)).toThrow();
    },
  );

  it('returns only validated addresses to the dialer, including private mail servers but never metadata or loopback', async () => {
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', 'mail.example');
    const lookup = vi.fn(async () => [
      { address: '::ffff:127.0.0.1', family: 6 },
      { address: '169.254.169.254', family: 4 },
      { address: 'fd00:ec2:0:0:0:0:0:254', family: 6 },
      { address: '168.63.129.16', family: 4 },
      { address: '192.168.5.10', family: 4 },
    ]);
    __setLookupForTests(lookup);
    const destination = getImapDestination('mail.example');
    const resolve = (host: string) => new Promise((accept, reject) => {
      destination.lookup(host, { all: true }, (error, records) => {
        if (error) reject(error);
        else accept(records);
      });
    });

    await expect(resolve(destination.host)).resolves.toEqual([{ address: '192.168.5.10', family: 4 }]);
    await expect(resolve('other.example')).rejects.toThrow();
    expect(lookup.mock.calls).toEqual([['mail.example', { all: true }]]);

    lookup.mockResolvedValueOnce([{ address: '::ffff:127.0.0.1', family: 6 }]);
    await expect(resolve(destination.host)).rejects.toThrow();
  });

  it('refuses an allowlisted hostname resolving to loopback in the real ImapFlow TLS dialer', async () => {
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
    await expect(probeImapMailbox(getImapDestination(host), {
      host, folder: 'INBOX', username: 'support', password: 'test-app-password',
    })).rejects.toBeInstanceOf(ImapProbeError);
    expect(resolver).toHaveBeenCalledExactlyOnceWith(host, { all: true });
    expect(errors).toEqual([expect.any(SsrfBlockedError)]);
  });

  it('rejects a trusted certificate for the wrong hostname before signing in', async () => {
    const host = 'mail.example.test';
    const certHost = 'different.example.test';
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', host);
    const dir = mkdtempSync(join(tmpdir(), 'breeze-imap-tls-'));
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
        await expect(probeImapMailbox(getImapDestination(host), {
          host, folder: 'INBOX', username: 'support', password: 'test-app-password',
        })).rejects.toBeInstanceOf(ImapProbeError);
        expect(errors).toEqual([expect.objectContaining({ code: 'ERR_TLS_CERT_ALTNAME_INVALID', host })]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
