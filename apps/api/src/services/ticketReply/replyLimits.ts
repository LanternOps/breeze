/**
 * AI-run helpdesk loop W07 (#4176, W00 C10): the counted limits on AI replies,
 * and the merge-set reads the W06 "always a human" screen needs.
 *
 * The counts run inside the publishing transaction, under locks the caller
 * already holds (the ticket row lock serialises the consecutive count; the
 * org cap advisory lock serialises the daily counts), so they count COMMITTED
 * AI replies and a rolled-back send never consumes a slot. Postgres, not
 * Redis: `rateLimiter` must run outside a held DB context, and the release is
 * one transaction.
 *
 * Every AI reply that was published counts, including one a technician later
 * soft-deleted: the email already went out, and the limits bound what the
 * customer receives.
 *
 * These run in system scope, so every query pins its org or ticket explicitly.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { db } from '../../db';

export const MAX_CONSECUTIVE_AI_REPLIES = 2;
export const AI_REPLIES_PER_REQUESTER_PER_DAY = 6;
export const AI_REPLIES_PER_ORG_PER_DAY = 200;

/** Namespace of the org-wide reply cap advisory lock (`pg_advisory_xact_lock(hashtext(ns), hashtext(org))`). */
export const AI_REPLY_CAP_LOCK_NAMESPACE = 'ticket_ai_reply_cap';

type Executor = Pick<typeof db, 'execute'>;

function rowsOf<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (result as T[])) as T[];
}

export function aiReplyCapLockStatement(orgId: string): SQL {
  return sql`SELECT pg_advisory_xact_lock(hashtext(${AI_REPLY_CAP_LOCK_NAMESPACE}), hashtext(${orgId}))`;
}

/**
 * AI replies on the ticket newer than its newest public human comment (a
 * customer's message or a technician's reply), or all of them when there is
 * none. A human message resets the count.
 */
export function consecutiveAiRepliesQuery(ticketId: string): SQL {
  return sql`
    SELECT count(*)::int AS n
      FROM ticket_comments c
     WHERE c.ticket_id = ${ticketId}::uuid
       AND c.reply_intent_id IS NOT NULL
       AND c.created_at > COALESCE((
             SELECT max(h.created_at)
               FROM ticket_comments h
              WHERE h.ticket_id = ${ticketId}::uuid
                AND h.deleted_at IS NULL
                AND h.is_public = true
                AND h.origin_principal_kind = 'user'
           ), '-infinity'::timestamp)`;
}

/** AI replies published in the last 24 hours on the org's tickets, and on those of this requester. */
export function dailyAiRepliesQuery(orgId: string, requesterEmail: string): SQL {
  return sql`
    SELECT count(*)::int AS org_count,
           count(*) FILTER (WHERE lower(t.submitter_email) = ${requesterEmail})::int AS requester_count
      FROM ticket_comments c
      JOIN tickets t ON t.id = c.ticket_id
     WHERE t.org_id = ${orgId}::uuid
       AND c.reply_intent_id IS NOT NULL
       AND c.created_at > now() - interval '24 hours'`;
}

/**
 * The ticket and every ticket merged into it: how many distinct requester
 * addresses they carry, and the display names and hostnames of their devices.
 */
export function replyMergeSetQuery(ticketId: string, orgId: string): SQL {
  return sql`
    WITH merge_set AS (
      SELECT t.id, t.submitter_email, t.device_id
        FROM tickets t
       WHERE t.org_id = ${orgId}::uuid
         AND (t.id = ${ticketId}::uuid OR t.merged_into_ticket_id = ${ticketId}::uuid)
    )
    SELECT (SELECT count(DISTINCT lower(btrim(m.submitter_email)))::int
              FROM merge_set m
             WHERE m.submitter_email IS NOT NULL AND btrim(m.submitter_email) <> '') AS requester_count,
           COALESCE((SELECT array_agg(DISTINCT n.name ORDER BY n.name)
              FROM merge_set m
              JOIN devices d ON d.id = m.device_id AND d.org_id = ${orgId}::uuid
              CROSS JOIN LATERAL (VALUES (d.display_name), (d.hostname)) AS n(name)
             WHERE n.name IS NOT NULL AND btrim(n.name) <> ''), ARRAY[]::text[]) AS device_names`;
}

export async function countConsecutiveAiReplies(tx: Executor, ticketId: string): Promise<number> {
  const [row] = rowsOf<{ n: number }>(await tx.execute(consecutiveAiRepliesQuery(ticketId)));
  return Number(row?.n ?? 0);
}

export async function countDailyAiReplies(
  tx: Executor,
  orgId: string,
  requesterEmail: string,
): Promise<{ org: number; requester: number }> {
  const [row] = rowsOf<{ org_count: number; requester_count: number }>(await tx.execute(dailyAiRepliesQuery(orgId, requesterEmail)));
  return { org: Number(row?.org_count ?? 0), requester: Number(row?.requester_count ?? 0) };
}

export async function loadReplyMergeSet(
  tx: Executor,
  ticketId: string,
  orgId: string,
): Promise<{ requesterPartyCount: number; deviceNames: string[] }> {
  const [row] = rowsOf<{ requester_count: number; device_names: string[] | null }>(
    await tx.execute(replyMergeSetQuery(ticketId, orgId)),
  );
  return { requesterPartyCount: Number(row?.requester_count ?? 0), deviceNames: row?.device_names ?? [] };
}
