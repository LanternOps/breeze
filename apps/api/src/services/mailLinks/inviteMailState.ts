/**
 * Whether the mail of an open invitation went out, for the lists staff see
 * (services/userDirectory.ts, services/portalUserDirectory.ts).
 *
 * `mail_links` is system-only, so this reads it in system scope, on the connection
 * the caller holds, for exactly the accounts the caller's own query returned. It says
 * nothing about who else has an account: an account the caller cannot list is never
 * asked for. Do not start it beside other statements of the same request.
 */
import { desc, inArray } from 'drizzle-orm';
import { db } from '../../db';
import { mailLinks, type MailLinkMailState } from '../../db/schema/mailLinks';
import { withMailLinks, type InvitePurpose } from './store';

/** pending: on its way, or tried again soon. not_sent: nothing more will be sent by itself. */
export type InviteMailState = 'sent' | 'pending' | 'not_sent';

const STATES: Record<Exclude<MailLinkMailState, 'none'>, InviteMailState> = {
  sent: 'sent',
  waiting: 'pending',
  sending: 'pending',
  failed: 'not_sent',
};

/**
 * Rows with `inviteMail`: the state of the newest invitation, null when the account
 * waits for none or nothing is recorded (invited by an earlier version, or the
 * link was handed over without a mail).
 */
export async function withInviteMail<T extends { id: string; status: string }>(
  purpose: InvitePurpose,
  rows: T[],
): Promise<Array<T & { inviteMail: InviteMailState | null }>> {
  const invited = rows.filter((row) => row.status === 'invited').map((row) => row.id);
  const states = new Map<string, InviteMailState>();
  if (invited.length > 0) {
    const account = purpose === 'staff_invite' ? mailLinks.userId : mailLinks.portalUserId;
    const newest = await withMailLinks(() =>
      db
        .selectDistinctOn([account], { account, state: mailLinks.mailState, usedAt: mailLinks.usedAt })
        .from(mailLinks)
        .where(inArray(account, invited))
        .orderBy(account, desc(mailLinks.createdAt)));
    for (const { account: id, state, usedAt } of newest) if (id && !usedAt && state !== 'none') states.set(id, STATES[state]);
  }
  return rows.map((row) => ({ ...row, inviteMail: states.get(row.id) ?? null }));
}
