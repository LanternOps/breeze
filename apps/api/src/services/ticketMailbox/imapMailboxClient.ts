import { ImapFlow } from 'imapflow';
import { assertOutsideHeldDbContext } from '../../db';
import type { getImapDestination } from './imapDestination';

export interface ImapCredentials {
  host: string;
  username: string;
  password: string;
  folder: string;
}

export class ImapProbeError extends Error {}

export async function probeImapMailbox(
  { host, port, ...tls }: ReturnType<typeof getImapDestination>,
  { username, password, folder }: ImapCredentials,
): Promise<void> {
  assertOutsideHeldDbContext('probeImapMailbox');
  const client = new ImapFlow({
    host,
    port,
    secure: true,
    tls,
    auth: { user: username, pass: password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      client.on('error', () => reject(new ImapProbeError('The IMAP connection failed. Check TLS and reachability.')));
      timeout = setTimeout(() => reject(new ImapProbeError('The IMAP connection test timed out.')), 20_000);
    });
    const check = async () => {
      try {
        await client.connect();
      } catch {
        throw new ImapProbeError('Could not sign in to IMAP. Check the hostname, TLS certificate, and app password.');
      }
      try {
        await client.mailboxOpen(folder, { readOnly: true });
      } catch {
        throw new ImapProbeError('Could not open the IMAP folder. Check its name and permissions.');
      }
    };
    await Promise.race([check(), interrupted]);
  } finally {
    clearTimeout(timeout);
    client.close();
  }
}
