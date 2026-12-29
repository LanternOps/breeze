import { sql, type SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';

/**
 * Whether an AI session's free text (its title, its tool arguments and errors) may be shown to
 * this caller on the AI admin pages. A session sits in the organization it was opened in, but
 * partner staff and partner-wide connections can work on any organization from there, so for an
 * organization login the text is shown only when the session could not leave the organization:
 *
 *  - it is the caller's own;
 *  - it is bound to a device or to a topology site;
 *  - it belongs to a portal user, an AI agent run, or a user of that organization.
 *
 * Columns are written out with their table: drizzle drops the table name in a single-table
 * select list, and a bare `org_id` inside the subquery would then mean the user's.
 *
 * Counts, tool names and status stay visible for every session. Partner and system callers see
 * everything their reach allows.
 */
export function aiSessionContentVisible(auth: Pick<AuthContext, 'scope' | 'user'>): SQL<boolean> {
  if (auth.scope !== 'organization') return sql<boolean>`true`;
  return sql<boolean>`(
    "ai_sessions"."device_id" IS NOT NULL
    OR "ai_sessions"."topology_site_id" IS NOT NULL
    OR "ai_sessions"."client_user_id" IS NOT NULL
    OR "ai_sessions"."agent_id" IS NOT NULL
    OR COALESCE("ai_sessions"."user_id" = ${auth.user.id}, false)
    OR EXISTS (
      SELECT 1 FROM "users" AS "session_user"
      WHERE "session_user"."id" = "ai_sessions"."user_id" AND "session_user"."org_id" = "ai_sessions"."org_id"
    )
  )`;
}
