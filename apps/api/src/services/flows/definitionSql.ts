/**
 * #13824 B2a — what a stored flow definition is started by, as SQL over either
 * document version: v1 `trigger` (one object), v2 `triggers` (a list). Every
 * query that finds flows by trigger uses these, so a v2 flow is never missed
 * by a lane that still looked at `trigger` only. A document has exactly one of
 * the two keys; the other reads as NULL, which never matches.
 */
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/** Some trigger is an event (of `eventType`, when given). */
export function hasEventTrigger(definition: SQLWrapper, eventType?: string): SQL {
  const item = JSON.stringify([{ kind: 'event', ...(eventType === undefined ? {} : { eventType }) }]);
  const v1 = eventType === undefined
    ? sql`${definition}->'trigger'->>'type' = 'event'`
    : sql`(${definition}->'trigger'->>'type' = 'event' AND ${definition}->'trigger'->>'event' = ${eventType})`;
  return sql`(${v1} OR ${definition}->'triggers' @> ${item}::jsonb)`;
}

/** Some trigger is a schedule. */
export function hasScheduleTrigger(definition: SQLWrapper): SQL {
  return sql`(${definition}->'trigger'->>'type' = 'schedule' OR ${definition}->'triggers' @> ${JSON.stringify([{ kind: 'schedule' }])}::jsonb)`;
}

/** The flow runs on demand only: v1 `manual`, v2 an empty list. */
export function isOnDemandOnly(definition: SQLWrapper): SQL {
  return sql`(${definition}->'trigger'->>'type' = ${'manual'} OR ${definition}->'triggers' = '[]'::jsonb)`;
}

/** The trigger kinds in order, as a JSON array; `["manual"]` for an on-demand flow. */
export function triggerTypesJson(definition: SQLWrapper): SQL<string[]> {
  return sql<string[]>`CASE
    WHEN jsonb_typeof(${definition}->'triggers') <> 'array' OR ${definition}->'triggers' IS NULL
      THEN jsonb_build_array(COALESCE(${definition}->'trigger'->>'type', 'unknown'))
    WHEN ${definition}->'triggers' = '[]'::jsonb THEN '["manual"]'::jsonb
    ELSE jsonb_path_query_array(${definition}->'triggers', '$[*].kind') END`;
}
