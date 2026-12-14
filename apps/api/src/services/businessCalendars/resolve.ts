/**
 * resolveBusinessCalendar (#8973 W4, spec §4.2) — the ONLY reader of "which
 * hours does the SLA clock count for a ticket created in this org now".
 *
 *   1. the org override  org_ticket_settings.business_calendar_id, when it
 *                        names a non-archived calendar of this org or of the
 *                        org's partner;
 *   2. the partner default  the partner's is_partner_default calendar
 *                        (non-archived by CHECK);
 *   3. none              24×7, today's wall-clock rule.
 *
 * Gate B1: it reads on the CALLER's connection with explicit partner_id /
 * org_id filters taken from the ticket's org row — never a nested
 * runOutsideDbContext(withSystemDbAccessContext) read (retired for XOR config
 * tables, tenancy-rls.md step 3, and it stalled CI behind a queued TRUNCATE,
 * #9446). Every context that creates tickets must therefore see the
 * partner-wide row: staff partner tokens through breeze_has_partner_access,
 * org tokens and the portal create route through the partner-wide SELECT
 * branch (currentPartnerId), inbound email and workers through system scope.
 * businessCalendarCallerContexts.integration.test.ts proves each one.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '../../db';

export type ResolvedBusinessCalendar = {
  revisionId: string | null;
  calendarId: string | null;
  source: 'org' | 'partner' | 'none';
};

type ResolveRow = { calendar_id: string; source: 'org' | 'partner'; revision_id: string | null };

const NONE: ResolvedBusinessCalendar = { revisionId: null, calendarId: null, source: 'none' };

export async function resolveBusinessCalendar(
  db: Pick<Database, 'execute'>,
  owner: { partnerId: string; orgId: string },
): Promise<ResolvedBusinessCalendar> {
  const result = await db.execute<ResolveRow>(sql`
    WITH picked AS (
      SELECT c.id, 'org'::text AS source, 1 AS rank
        FROM org_ticket_settings s JOIN business_calendars c ON c.id = s.business_calendar_id
       WHERE s.org_id = ${owner.orgId}
         AND c.archived_at IS NULL
         AND (c.org_id = ${owner.orgId} OR (c.org_id IS NULL AND c.partner_id = ${owner.partnerId}))
      UNION ALL
      SELECT c.id, 'partner'::text AS source, 2 AS rank
        FROM business_calendars c
       WHERE c.partner_id = ${owner.partnerId}
         AND c.org_id IS NULL
         AND c.is_partner_default
         AND c.archived_at IS NULL
      ORDER BY rank
      LIMIT 1
    )
    SELECT p.id AS calendar_id, p.source,
           (SELECT r.id FROM business_calendar_revisions r
             WHERE r.calendar_id = p.id
             ORDER BY r.revision DESC
             LIMIT 1) AS revision_id
      FROM picked p
  `);
  const rows = (result as unknown as { rows?: ResolveRow[] }).rows ?? (result as unknown as ResolveRow[]);
  const row = rows[0];
  if (!row || !row.revision_id) return NONE;
  return { calendarId: row.calendar_id, revisionId: row.revision_id, source: row.source };
}

type PartnerDefaultRow = { calendar_id: string; revision_id: string | null };

/**
 * The partner's default calendar only: no org override. For readers that speak
 * for the partner (what a device tells a person about when to call), never for
 * one org's ticket clock. Same caller-connection rule as resolveBusinessCalendar.
 */
export async function resolvePartnerDefaultCalendar(
  db: Pick<Database, 'execute'>,
  partnerId: string,
): Promise<ResolvedBusinessCalendar> {
  const result = await db.execute<PartnerDefaultRow>(sql`
    SELECT c.id AS calendar_id,
           (SELECT r.id FROM business_calendar_revisions r
             WHERE r.calendar_id = c.id
             ORDER BY r.revision DESC
             LIMIT 1) AS revision_id
      FROM business_calendars c
     WHERE c.partner_id = ${partnerId}
       AND c.org_id IS NULL
       AND c.is_partner_default
       AND c.archived_at IS NULL
     LIMIT 1
  `);
  const rows = (result as unknown as { rows?: PartnerDefaultRow[] }).rows ?? (result as unknown as PartnerDefaultRow[]);
  const row = rows[0];
  if (!row || !row.revision_id) return NONE;
  return { calendarId: row.calendar_id, revisionId: row.revision_id, source: 'partner' };
}

export type SupportHours = {
  timezone: string;
  days: Array<{ day: number; open: string; close: string }>;
};

export type CalendarIntervalRow = { weekday: number; startMinute: number; endMinute: number };

/** The most `days` entries the device identity carries. */
const SUPPORT_HOURS_MAX_WINDOWS = 14;
const warnedFragmentedPartners = new Set<string>();

function hhmm(minute: number): string | null {
  if (!Number.isInteger(minute) || minute < 0 || minute > 1439) return null;
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/**
 * Calendar intervals (weekday 0 = Sunday, minutes from local midnight) as the
 * device identity's hours (ISO weekday, Monday = 1, 'HH:MM'). An interval that
 * does not fit that shape (a malformed value) is skipped; the
 * result is null when there is no usable schedule or the merged week exceeds the wire limit.
 */
export function calendarToSupportHours(timezone: unknown, intervals: readonly CalendarIntervalRow[], partnerId?: string): SupportHours | null {
  if (typeof timezone !== 'string' || timezone.length < 1 || timezone.length > 64) return null;
  const days: SupportHours['days'] = [];
  for (const iv of intervals) {
    if (!Number.isInteger(iv.weekday) || iv.weekday < 0 || iv.weekday > 6) continue;
    const open = hhmm(iv.startMinute);
    const close = iv.endMinute === 1440 ? '24:00' : hhmm(iv.endMinute);
    if (!open || !close || iv.endMinute <= iv.startMinute) continue;
    days.push({ day: iv.weekday === 0 ? 7 : iv.weekday, open, close });
  }
  if (days.length === 0) return null;
  days.sort((a, b) => (a.day - b.day) || a.open.localeCompare(b.open));
  const merged: SupportHours['days'] = [];
  for (const window of days) {
    const previous = merged.at(-1);
    if (previous && previous.day === window.day && previous.close >= window.open) {
      if (previous.close < window.close) previous.close = window.close;
      continue;
    }
    merged.push(window);
    if (merged.length > SUPPORT_HOURS_MAX_WINDOWS) {
      if (partnerId && !warnedFragmentedPartners.has(partnerId)) {
        warnedFragmentedPartners.add(partnerId);
        console.warn('[businessCalendars] support hours omitted: more than 14 separate windows', { partnerId });
      }
      return null;
    }
  }
  return { timezone, days: merged };
}

type HoursRow = { timezone: string; weekday: number | null; start_minute: number | null; end_minute: number | null };

/** The partner's default calendar as device-identity hours, or null when there is none. */
export async function resolvePartnerSupportHours(
  db: Pick<Database, 'execute'>,
  partnerId: string,
): Promise<SupportHours | null> {
  const calendar = await resolvePartnerDefaultCalendar(db, partnerId);
  if (!calendar.revisionId) return null;
  const result = await db.execute<HoursRow>(sql`
    SELECT r.timezone, i.weekday, i.start_minute, i.end_minute
      FROM business_calendar_revisions r
      LEFT JOIN business_calendar_intervals i ON i.revision_id = r.id
     WHERE r.id = ${calendar.revisionId}
     ORDER BY i.weekday, i.start_minute
  `);
  const rows = (result as unknown as { rows?: HoursRow[] }).rows ?? (result as unknown as HoursRow[]);
  const first = rows[0];
  if (!first) return null;
  const intervals = rows
    .filter((r) => r.weekday !== null && r.start_minute !== null && r.end_minute !== null)
    .map((r) => ({ weekday: Number(r.weekday), startMinute: Number(r.start_minute), endMinute: Number(r.end_minute) }));
  return calendarToSupportHours(first.timezone, intervals, partnerId);
}
