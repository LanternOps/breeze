import { ImapFlow } from 'imapflow';
import { assertOutsideHeldDbContext } from '../../db';
import type { getImapDestination } from './imapDestination';
import { MAX_IMAP_MESSAGE_BYTES } from './normalizeImapMessage';

export interface ImapPollOptions {
  username: string;
  password: string;
  folder: string;
  afterUid: number;
  limit: number;
}

export interface ImapPolledMessage {
  uid: number;
  internalDate: Date | null;
  source: Buffer;
}

export interface ImapPollResult {
  uidValidity: string;
  uidNext: number;
  messages: ImapPolledMessage[];
}

export class ImapPollError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'transient') {
    super(message);
    this.name = 'ImapPollError';
  }
}

const IMAP_POLL_TIMEOUT_MS = 60_000;

// One sweep's shared source budget. The per-message cap is 25 MiB, so this
// lets at least one full message through with headroom; fetchAll would
// materialise the whole batch of full sources before the sweep's per-message
// cap runs (up to 50 x 25 MiB in the worker process). Fetching one message
// at a time under this budget bounds the batch to roughly the budget plus
// the one in-flight message.
const IMAP_FETCH_BUDGET_BYTES = 32 * 1024 * 1024;

function isAuthenticationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { authenticationFailed?: boolean }).authenticationFailed === true;
}

function classifyConnectError(error: unknown): ImapPollError {
  if (isAuthenticationFailure(error)) {
    return new ImapPollError('Could not sign in to IMAP. Check the hostname, TLS certificate, and app password.', 'auth');
  }
  return new ImapPollError('The IMAP connection failed. Check TLS and reachability.', 'transient');
}

function toMessageDate(value: Date | string | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function pollImapMailbox(
  { host, port, ...tls }: ReturnType<typeof getImapDestination>,
  { username, password, folder, afterUid, limit }: ImapPollOptions,
): Promise<ImapPollResult> {
  assertOutsideHeldDbContext('pollImapMailbox');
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
      client.on('error', (error: Error) => reject(classifyConnectError(error)));
      timeout = setTimeout(() => reject(new ImapPollError('The IMAP poll timed out.', 'transient')), IMAP_POLL_TIMEOUT_MS);
    });
    const poll = async () => {
      try {
        await client.connect();
      } catch (error) {
        throw classifyConnectError(error);
      }
      const mailbox = await client.mailboxOpen(folder, { readOnly: true }).catch((): never => {
        throw new ImapPollError('Could not open the IMAP folder. Check its name and permissions.', 'transient');
      });
      const found = await client.search({ uid: `${afterUid + 1}:*` }, { uid: true });
      const uids = (Array.isArray(found) ? [...found] : []).sort((a, b) => a - b).slice(0, limit);
      const messages: ImapPolledMessage[] = [];
      // maxLength keeps an over-cap message readable at cap+1 bytes so the
      // sweep refuses it and moves the cursor past it, as before; the budget
      // stops the batch while it lasts and the cursor simply covers less of
      // the folder this tick.
      let budget = IMAP_FETCH_BUDGET_BYTES;
      for (const uid of uids) {
        if (budget <= 0) break;
        const msg = await client.fetchOne(
          String(uid),
          { uid: true, internalDate: true, source: { maxLength: MAX_IMAP_MESSAGE_BYTES + 1 } },
          { uid: true },
        );
        if (msg === false || !msg.source) continue;
        budget -= msg.source.length;
        messages.push({ uid: msg.uid, internalDate: toMessageDate(msg.internalDate), source: msg.source });
      }
      return { uidValidity: String(mailbox.uidValidity), uidNext: mailbox.uidNext, messages };
    };
    return await Promise.race([poll(), interrupted]);
  } finally {
    clearTimeout(timeout);
    client.close();
  }
}