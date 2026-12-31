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
  // The mailbox state and the fetched messages live outside poll() so the
  // timeout can hand back what the sweep already read: a batch that outlasts
  // the budget window would otherwise be thrown away and repeated whole by
  // the next sweep, and a slow folder could never make progress. The meta
  // rides on a holder object rather than a `let` because poll() assigns it:
  // TypeScript does not carry closure assignments into this scope's flow
  // analysis, so a `let ... | null` narrows to null at the recovery spread
  // below and does not type-check.
  const fetched: ImapPolledMessage[] = [];
  const mailboxState: { meta: Omit<ImapPollResult, 'messages'> | null } = { meta: null };
  try {
    const timedOut = new ImapPollError('The IMAP poll timed out.', 'transient');
    const interrupted = new Promise<never>((_, reject) => {
      client.on('error', (error: Error) => reject(classifyConnectError(error)));
      timeout = setTimeout(() => reject(timedOut), IMAP_POLL_TIMEOUT_MS);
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
      const meta = { uidValidity: String(mailbox.uidValidity), uidNext: mailbox.uidNext };
      mailboxState.meta = meta;
      const found = await client.search({ uid: `${afterUid + 1}:*` }, { uid: true });
      // `n:*` can answer with UIDs below n, so filter defensively: an idle
      // mailbox must not re-download its last message every sweep, and after
      // a re-baseline the folder's newest old message must not be imported.
      const uids = (Array.isArray(found) ? [...found] : [])
        .filter((uid) => uid > afterUid)
        .sort((a, b) => a - b)
        .slice(0, limit);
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
        fetched.push({ uid: msg.uid, internalDate: toMessageDate(msg.internalDate), source: msg.source });
      }
      return { ...meta, messages: [...fetched] };
    };
    try {
      return await Promise.race([poll(), interrupted]);
    } catch (error) {
      // A timeout after the folder opened returns the messages fetched so far:
      // the sweep persists them and advances the cursor past them, and the next
      // sweep resumes above. The dangling poll() can still append to `fetched`,
      // so the returned batch is a copy. A timeout with no progress — before
      // the mailbox state is known, or before a single message landed — has
      // nothing to persist and rethrows: an empty batch would read as a healthy
      // idle sweep (the worker rewrites the old cursor and resets the failure
      // count), so a mailbox stuck on one large message would never surface.
      if (error !== timedOut) throw error;
      const meta = mailboxState.meta;
      if (meta === null || fetched.length === 0) throw error;
      return { ...meta, messages: [...fetched] };
    }
  } finally {
    clearTimeout(timeout);
    client.close();
  }
}