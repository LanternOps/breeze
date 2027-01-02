import { eq, sql } from 'drizzle-orm';
import { isValidIanaTimezone } from '@breeze/shared';
import { db } from '../db';
import { organizations, partners, sites } from '../db/schema';
import { deviceTimezoneFrom, partnerTimezoneFrom } from './featureConfigResolver';

export interface OrgTimezones {
  partnerId: string | null;
  /** Every zone a device of the organization can resolve to, sites without devices included. */
  zones: Set<string>;
}

/**
 * One statement for all of `orgIds`; run it in a system context. An organization
 * that does not exist, or with an invalid zone stored at any level, has no entry:
 * the caller must treat its zones as unknown.
 */
export async function loadOrgTimezones(orgIds: string[]): Promise<Map<string, OrgTimezones>> {
  const rows = await db
    .selectDistinct({
      orgId: organizations.id,
      partnerId: organizations.partnerId,
      siteTz: sites.timezone,
      orgTz: sql<unknown>`${organizations.settings} -> 'timezone'`,
      partnerColumnTz: partners.timezone,
      partnerSettingsTz: sql<unknown>`${partners.settings} -> 'timezone'`,
    })
    .from(organizations)
    .leftJoin(sites, eq(sites.orgId, organizations.id))
    .leftJoin(partners, eq(partners.id, organizations.partnerId))
    .where(sql`${organizations.id} = ANY(${sql.param(orgIds)}::uuid[])`);

  const byOrg = new Map<string, OrgTimezones>();
  const unknown = new Set<string>();
  for (const row of rows) {
    const stored = [row.siteTz, row.orgTz, row.partnerColumnTz, row.partnerSettingsTz];
    if (stored.some((tz) => tz != null && tz !== '' && !isValidIanaTimezone(tz))) unknown.add(row.orgId);

    const org = byOrg.get(row.orgId) ?? { partnerId: row.partnerId, zones: new Set<string>() };
    byOrg.set(row.orgId, org);
    const partnerTz = partnerTimezoneFrom(row.partnerColumnTz, { timezone: row.partnerSettingsTz });
    for (const siteTimezone of [row.siteTz, null]) {
      org.zones.add(deviceTimezoneFrom({ siteTimezone, orgSettings: { timezone: row.orgTz } }, partnerTz));
    }
  }
  for (const orgId of unknown) byOrg.delete(orgId);
  return byOrg;
}
