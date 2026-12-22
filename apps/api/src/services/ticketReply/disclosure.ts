/**
 * AI-run helpdesk loop W07 (#4176): the disclosure line for an org's AI reply.
 *
 * The wording is the partner's (`partners.settings.ticketing.aiReplies`), the
 * prefix and its position are the code's (`resolveAiReplyDisclosure`), and the
 * locale is the org's, then the partner's (`resolveRecipientLocale`):
 * requesters are not users, so they have no locale of their own.
 *
 * Runs on the caller's DB context (the offer, release and approval detail all
 * hold a system context with the org pinned).
 */
import { resolveAiReplyDisclosure } from '@breeze/shared';
import { eq } from 'drizzle-orm';
import { db } from '../../db';
import { organizations, partners } from '../../db/schema';
import { resolveRecipientLocale } from '../recipientLocale';

export interface AiReplyDisclosure {
  disclosureLine: string;
  disclosureVersion: string;
}

/** Null when the org or its partner no longer resolves. */
export async function loadAiReplyDisclosure(orgId: string): Promise<AiReplyDisclosure | null> {
  const [row] = await db
    .select({ partnerId: organizations.partnerId, name: partners.name, settings: partners.settings })
    .from(organizations)
    .innerJoin(partners, eq(partners.id, organizations.partnerId))
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!row) return null;
  const locale = await resolveRecipientLocale({ orgId, partnerId: row.partnerId });
  return resolveAiReplyDisclosure({ name: row.name, settings: row.settings }, locale);
}
