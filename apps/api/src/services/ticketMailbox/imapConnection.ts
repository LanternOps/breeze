import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { ticketMailboxConnections as mailbox } from '../../db/schema/ticketMailbox';
import { columnAad, encryptedColumnRegistry } from '../encryptedColumnRegistry';
import { encryptSecret, getActiveSecretEncryptionKeyId, isEncryptedSecret } from '../secretCrypto';
import { getImapDestination } from './imapDestination';
import { probeImapMailbox, type ImapCredentials } from './imapMailboxClient';

const passwordSpec = encryptedColumnRegistry.find(
  (entry) => entry.table === 'ticket_mailbox_connections' && entry.column === 'imap_password_encrypted',
);
if (!passwordSpec) throw new Error('IMAP mailbox password is missing from the encrypted column registry');

export async function connectImapMailbox(input: ImapCredentials & {
  partnerId: string;
  mailboxAddress: string;
  createdBy: string | null;
}, context: DbAccessContext): Promise<string | null> {
  const destination = getImapDestination(input.host);
  const mailboxAddress = input.mailboxAddress.trim().toLowerCase();
  const sameAddress = and(eq(mailbox.partnerId, input.partnerId), eq(mailbox.mailboxAddress, mailboxAddress));
  const [existing] = await withDbAccessContext(context, () =>
    db.select({
      id: mailbox.id, generation: mailbox.consentAttemptId, provider: mailbox.provider,
      imapHost: mailbox.imapHost, imapFolder: mailbox.imapFolder,
    })
      .from(mailbox).where(sameAddress).limit(1),
  );
  if (existing && existing.provider !== 'imap') return null;

  const id = existing?.id ?? randomUUID();
  if (!getActiveSecretEncryptionKeyId() || isEncryptedSecret(input.password)) {
    throw new Error('Cannot seal IMAP mailbox password');
  }
  const passwordEncrypted = encryptSecret(input.password, { aad: columnAad(passwordSpec!, id) });
  if (!passwordEncrypted) throw new Error('Could not encrypt IMAP mailbox password');
  const eligibleAfter = new Date();
  await probeImapMailbox(destination, input);

  // A different host or folder is a different mailbox: the stored UID cursor
  // indexes the old folder's UID space, so clear both cursor columns and let
  // the next sweep re-seed from the new folder (null cursor = seed sweep).
  const cursorStale = existing !== undefined
    && (existing.imapHost !== destination.host || existing.imapFolder !== input.folder);
  const settings = {
    status: 'connected',
    consentAttemptId: randomUUID(),
    imapHost: destination.host,
    imapUsername: input.username,
    imapFolder: input.folder,
    imapPasswordEncrypted: passwordEncrypted,
    eligibleAfter,
    lastError: null,
    updatedAt: new Date(),
    ...(cursorStale ? { imapUidValidity: null, imapLastUid: null } : {}),
  };
  const [saved] = await withDbAccessContext(context, () => existing
    ? db.update(mailbox).set(settings).where(and(
        sameAddress,
        eq(mailbox.provider, 'imap'),
        eq(mailbox.id, existing.id),
        eq(mailbox.consentAttemptId, existing.generation),
      )).returning({ id: mailbox.id })
    : db.insert(mailbox).values({
        ...settings, id, provider: 'imap', mailboxAddress, partnerId: input.partnerId, createdBy: input.createdBy,
      }).onConflictDoNothing({
        target: [mailbox.partnerId, mailbox.mailboxAddress],
      }).returning({ id: mailbox.id }),
  );
  return saved?.id ?? null;
}
