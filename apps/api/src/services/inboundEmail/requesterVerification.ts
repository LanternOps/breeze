/**
 * How inbound email identified a new ticket's requester (AI-run helpdesk loop
 * W03, W00 C5). The verdict is stamped once, at INSERT, as
 * `tickets.requester_verification`; the provenance trigger refuses a verified
 * value on any later UPDATE.
 *
 * Every path that creates a ticket from email has already passed the sender
 * authentication gate, so an unauthenticated sender never reaches this: it is
 * quarantined or dropped instead.
 */
import type { SenderAuth } from './types';

/**
 * The person an emailed ticket is attributed to, or null for none (an unknown
 * sender in the triage org, a staff forward, a closed-thread continuation, or
 * a shared mailbox that matched several contacts).
 */
export type EmailTicketRequester =
  /** A portal login; `hasContact` is whether the login is linked to a contact. */
  | { kind: 'portal'; portalUserId: string; hasContact: boolean }
  /**
   * A contact. `created` is true when this message created it; `trustedOrigin`
   * is `isRequesterTrustedContact` of the matched row (staff, import or portal
   * origin, or confirmed once by staff).
   */
  | { kind: 'contact'; contactId: string; created: boolean; trustedOrigin: boolean }
  | null;

/**
 * The verdict sources whose provenance shows the RECEIVING system
 * authenticated the From address's own domain (SenderAuth.source): the
 * receiving provider's own stamp, Exchange Online's stamp on external mail,
 * a trusted ARC sealer's verified verdict, and the operator's own MTA stamp
 * on a self-hosted IMAP mailbox. An allowlist, so anything else
 * fails closed:
 *  - `exchange-internal` (#8299) only proves the message came from inside the
 *    mailbox's Microsoft 365 tenant; the normalizer copies its authenticated
 *    domain from the From address.
 *  - `mailbox-domain-stamp` is an Authentication-Results line Exchange does not
 *    write, so it may be the sender's own.
 *  - no source, or one this list does not know, is unknown provenance.
 */
const SOURCES_THAT_NAME_THE_SENDER: ReadonlySet<NonNullable<SenderAuth['source']>> = new Set([
  'provider-stamp',
  'exchange-online',
  'trusted-arc-sealer',
  'operator-mta-stamp',
] as const);

/**
 * Whether a verified sender-auth verdict of this source may identify the
 * person behind the From address. Shared by rule 3 below and the reply contact
 * stamp (`senderContactIdFor`, #12388) so the two never drift.
 */
export function senderAuthNamesSender(source: SenderAuth['source']): boolean {
  return source !== undefined && SOURCES_THAT_NAME_THE_SENDER.has(source);
}

/**
 * Rules, in order:
 *  0. the sender is not verified for the From domain -> none (defence in
 *     depth: every create path sits behind the sender gate today)
 *  1. no requester                                   -> none
 *  2. a contact this message created                 -> created_contact
 *  3. a verdict whose source does not name the sender
 *     (`senderAuthNamesSender`: exchange-internal,
 *     mailbox-domain-stamp, or no provenance)        -> none
 *  4. an existing contact no staff member vouches for (email, AI or unknown
 *     origin, unconfirmed)                           -> created_contact
 *  5. a portal login with no contact                 -> none
 *  6. otherwise (a requester-trusted contact, or a portal login with a
 *     contact, whatever the contact's origin)        -> matched_contact
 */
export function inboundRequesterVerification(input: {
  requester: EmailTicketRequester;
  /** The pipeline's sender verdict was 'verified' (authenticated for the From domain). */
  senderVerified: boolean;
  senderAuthSource: SenderAuth['source'];
}): 'matched_contact' | 'created_contact' | 'none' {
  const { requester, senderVerified, senderAuthSource } = input;
  if (!senderVerified) return 'none';
  if (requester === null) return 'none';
  if (requester.kind === 'contact' && requester.created) return 'created_contact';
  if (!senderAuthNamesSender(senderAuthSource)) return 'none';
  if (requester.kind === 'contact' && !requester.trustedOrigin) return 'created_contact';
  if (requester.kind === 'portal' && !requester.hasContact) return 'none';
  return 'matched_contact';
}
