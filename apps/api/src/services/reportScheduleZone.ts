import { sql, type SQL } from 'drizzle-orm';
import { canonicalizeTimezone } from '@breeze/shared';
import { organizations, partners, reports } from '../db/schema';
import { resolveTimezoneFromRows } from './portal/timezone';

/**
 * The time zone a scheduled report runs in, for a caller's report list. The
 * chain is the schedule worker's (`jobs/reportScheduleWorker.ts`): the owning
 * organization, then its partner (or the partner that owns the report), then
 * UTC.
 */
export function reportZonePartnerJoin(): SQL {
  return sql`${partners.id} = coalesce(${reports.partnerId}, ${organizations.partnerId})`;
}

/** Only the zone is read out of the settings, so no other setting reaches the list. */
export const reportZoneColumns = () => ({
  zoneOrgId: organizations.id,
  zoneOrg: sql<string | null>`${organizations.settings}->>'timezone'`,
  zonePartnerId: partners.id,
  zonePartner: partners.timezone,
  zonePartnerSetting: sql<string | null>`${partners.settings}->>'timezone'`,
});

export interface ReportZoneRow {
  /** The report's own `org_id`; null for a partner-owned report. */
  orgId: string | null;
  zoneOrgId: string | null;
  zoneOrg: string | null;
  zonePartnerId: string | null;
  zonePartner: string | null;
  zonePartnerSetting: string | null;
}

/**
 * Null when the caller cannot read the row that decides the zone (an
 * organization user does not read the partner): then the zone is not known, and
 * must not be shown as UTC.
 */
export function reportScheduleZone(row: ReportZoneRow): string | null {
  if (row.orgId && !row.zoneOrgId) return null;
  if (!row.zonePartnerId && canonicalizeTimezone(row.zoneOrg) === null) return null;
  return resolveTimezoneFromRows({ timezone: row.zoneOrg }, row.zonePartner, { timezone: row.zonePartnerSetting });
}
