import { sql, type SQL } from 'drizzle-orm';
import { dnsPolicies, type DnsPolicyPendingRemoval } from '../db/schema';

/**
 * `dns_policies.pending_removals` — the server's record of domains a policy
 * dropped that the DNS provider may still hold.
 *
 * Only the policy edit paths write it (in the same UPDATE that rewrites
 * `domains`), and only the policy sync job clears it. The sync removes from
 * the provider exactly what this record lists and the policy no longer
 * contains. Current producers send no removal list with the job. A list a
 * job queued by an older API carries is never acted on; the sync reports the
 * domains in it that this record does not hold as a sync error instead (see
 * processPolicySync).
 */

/** Valid entries of a stored record, as read (the sync clears these exact values). */
export function parsePendingRemovals(value: unknown): DnsPolicyPendingRemoval[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is DnsPolicyPendingRemoval =>
    !!entry && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as { domain?: unknown }).domain === 'string'
    && typeof (entry as { removedAt?: unknown }).removedAt === 'string');
}

/**
 * The new record after a policy edit: every domain the edit dropped is
 * (re)recorded with `now`, and every domain the edit added back leaves the
 * record. One SQL expression over the stored value, so concurrent edits and
 * the sync's clear never overwrite each other's entries.
 */
export function pendingRemovalsAfterEdit(input: { removed: readonly string[]; added: readonly string[]; now?: Date }): SQL {
  const removed = [...new Set(input.removed)];
  const touched = [...new Set([...input.removed, ...input.added])];
  const removedAt = (input.now ?? new Date()).toISOString();
  return sql`(
    SELECT coalesce(jsonb_agg(merged.entry ORDER BY merged.entry->>'domain'), '[]'::jsonb)
    FROM (
      SELECT kept.entry
      FROM jsonb_array_elements(coalesce(${dnsPolicies.pendingRemovals}, '[]'::jsonb)) AS kept(entry)
      WHERE NOT ((kept.entry->>'domain') IN (SELECT jsonb_array_elements_text(${JSON.stringify(touched)}::jsonb)))
      UNION ALL
      SELECT jsonb_build_object('domain', dropped.domain, 'removedAt', ${removedAt}::text)
      FROM jsonb_array_elements_text(${JSON.stringify(removed)}::jsonb) AS dropped(domain)
    ) AS merged
  )`;
}

/**
 * The record after a successful sync: the exact entries the sync read are
 * cleared; anything an edit recorded while it ran (a new entry, or a fresh
 * `removedAt` for the same domain) stays for the next sync.
 */
export function pendingRemovalsAfterSync(processed: readonly DnsPolicyPendingRemoval[]): SQL {
  return sql`(
    SELECT coalesce(jsonb_agg(kept.entry ORDER BY kept.position), '[]'::jsonb)
    FROM jsonb_array_elements(coalesce(${dnsPolicies.pendingRemovals}, '[]'::jsonb)) WITH ORDINALITY AS kept(entry, position)
    WHERE NOT (kept.entry IN (SELECT jsonb_array_elements(${JSON.stringify(processed)}::jsonb)))
  )`;
}
