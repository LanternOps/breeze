import { leadingAuthservId } from '../inboundEmail/authenticationResults';

/**
 * Which Authentication-Results stamps a self-hosted IMAP mailbox trusts as its
 * own operator MTA's (#10952 phase 2). Mailgun's stamp is picked by its
 * authserv-id (mailgun.org), Gmail's by `mx.google.com`, Exchange's by the
 * mailbox domain; a self-hosted mailbox has no provider to name, so the
 * operator names it: TICKET_MAILBOX_IMAP_AUTHSERV_IDS is a comma-separated
 * list of the authserv-ids their MTA stamps (e.g. `mx.example.org`), read
 * per call from process.env the same way imapDestination's allowed hosts are.
 * Unset/empty means nothing is trusted, so no stamp can verify: a mailbox
 * whose operator never configured the variable fails closed to the review
 * queue, never auto-trusted.
 */
const AUTHSERV_IDS_ENV = 'TICKET_MAILBOX_IMAP_AUTHSERV_IDS';

export function trustedAuthservIds(): string[] {
  const ids = new Set<string>();
  for (const part of (process.env[AUTHSERV_IDS_ENV] ?? '').split(',')) {
    const id = part.trim().toLowerCase();
    if (id) ids.add(id);
  }
  return [...ids];
}

export type OperatorStamp =
  | { kind: 'stamp'; authservId: string; value: string }
  | { kind: 'no-config' }
  | { kind: 'no-stamp' }
  | { kind: 'untrusted' }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'unreadable' };

/**
 * The operator's stamp, if the header set carries exactly one readable one.
 *
 * Only the TOPMOST Authentication-Results is read: the operator MTA prepends
 * its stamp, so anything below it is sender-supplied. The topmost must carry a
 * configured authserv-id, and no OTHER line may carry one too — two configured
 * stamps mean either a relay chain or a forged second header, and both go to
 * review. A line whose leading token cannot be read cannot carry a readable
 * configured id, so it neither verifies nor trips the ambiguity check; an
 * UNREADABLE TOPMOST does, because nothing above it can be trusted.
 */
export function operatorStamp(authResults: readonly string[]): OperatorStamp {
  const trusted = trustedAuthservIds();
  if (trusted.length === 0) return { kind: 'no-config' };
  const top = authResults[0];
  if (top === undefined) return { kind: 'no-stamp' };
  const topId = leadingAuthservId(top);
  if (topId === null) return { kind: 'unreadable' };
  if (!trusted.includes(topId)) return { kind: 'untrusted' };
  let count = 1;
  for (const value of authResults.slice(1)) {
    const id = leadingAuthservId(value);
    if (id !== null && trusted.includes(id)) count++;
  }
  return count === 1 ? { kind: 'stamp', authservId: topId, value: top } : { kind: 'ambiguous', count };
}

/**
 * Fixed text for `senderAuthConsulted` when no stamp verified the sender:
 * fixed text plus a count, never a value taken from the message.
 */
export function operatorStampConsulted(stamp: OperatorStamp): string | undefined {
  switch (stamp.kind) {
    case 'stamp':
      return undefined;
    case 'no-config':
      return 'no operator MTA authserv-id configured';
    case 'no-stamp':
      return 'no operator MTA stamp';
    case 'untrusted':
      return 'Authentication-Results from an untrusted authserv-id ignored';
    case 'unreadable':
      return 'Authentication-Results cannot be read';
    case 'ambiguous':
      return `operator MTA stamp ambiguous: ${stamp.count} Authentication-Results headers carry a configured authserv-id`;
  }
}