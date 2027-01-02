import './setup';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { canonicalizeTimezone, CURRENT_ZONE_NAMES, listIanaTimezones } from '@breeze/shared';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  contracts, partners, portalBranding, serviceDeliverableOccurrences, serviceDeliverables,
} from '../../db/schema';
import { patchesAppliedTile } from '../../services/portal/patchReadModel';
import { serviceTile } from '../../services/portal/serviceReadModel';
import { createCalendar, type CalendarAuth } from '../../services/businessCalendars/service';
import { resolveOrgTimezone } from '../../services/portal/timezone';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

/** The given names that this database does not know, all of them and not only the first. */
async function unknownToPostgres(zones: string[]): Promise<string[]> {
  const rows = await getTestDb().execute<{ zone: string }>(sql`
    SELECT z.zone
    FROM jsonb_array_elements_text(${JSON.stringify(zones)}::text::jsonb) AS z(zone)
    WHERE NOT EXISTS (SELECT 1 FROM pg_timezone_names n WHERE lower(n.name) = lower(z.zone))
    ORDER BY 1
  `);
  return Array.from(rows, (row) => row.zone);
}

// A red run here names a zone that JavaScript lists and PostgreSQL refuses: add
// it with its name of today to CURRENT_ZONE_NAMES (packages/shared timezone.ts).
describe('PostgreSQL knows every zone name that is given to it', () => {
  it('finds a name that it does not know', async () => {
    expect(await unknownToPostgres(['Asia/Kolkata', 'Mars/Olympus_Mons'])).toEqual(['Mars/Olympus_Mons']);
  });

  it('the former names, as they are read', async () => {
    const read = Object.keys(CURRENT_ZONE_NAMES).map((former) => canonicalizeTimezone(former)!);
    expect(read.length).toBeGreaterThanOrEqual(18);
    expect(await unknownToPostgres(read)).toEqual([]);
  });

  it('the whole list of JavaScript, as it is read', async () => {
    const listed = Intl.supportedValuesOf('timeZone');
    expect(listed.length).toBeGreaterThan(300);
    expect(await unknownToPostgres(listed.map((zone) => canonicalizeTimezone(zone)!))).toEqual([]);
  });

  it('the list to choose from, as it is shown', async () => {
    const shown = listIanaTimezones();
    expect(await unknownToPostgres(shown)).toEqual([]);
    // The list of names is one thing, the conversion that the reads do another.
    for (const zone of shown) {
      await getTestDb().execute(sql`SELECT now() AT TIME ZONE ${zone}`);
    }
  });
});

describe('a partner whose stored zone is Asia/Calcutta', () => {
  it('the portal reads that give the zone to SQL answer', async () => {
    const admin = getTestDb();
    const partner = await createPartner();
    await admin.update(partners).set({ timezone: 'Asia/Calcutta' }).where(eq(partners.id, partner!.id));
    const org = await createOrganization({ partnerId: partner!.id });
    await admin.insert(portalBranding).values({ orgId: org!.id, enableService: true });
    // The service read converts the time of each delivery, so without one it would
    // not use the zone. Delivered on the day after the due date in India, on the
    // due date in UTC.
    const deliveredAt = new Date('2026-09-30T20:00:00Z');
    const [contract] = await admin.insert(contracts).values({
      partnerId: partner!.id, orgId: org!.id, name: 'Plan', status: 'active', intervalMonths: 12,
      startDate: '2026-01-01', endDate: '2027-01-01', currencyCode: 'USD',
    }).returning({ id: contracts.id });
    const [deliverable] = await admin.insert(serviceDeliverables).values({
      orgId: org!.id, contractId: contract!.id, name: 'Review', cadence: 'monthly',
      anchorDueDate: '2026-09-30', effectiveFrom: '2026-01-01', portalVisible: true,
    }).returning({ id: serviceDeliverables.id });
    await admin.insert(serviceDeliverableOccurrences).values({
      orgId: org!.id, deliverableId: deliverable!.id, nameSnapshot: 'Review',
      periodStart: '2026-09-01', periodEnd: '2026-09-30', dueAt: '2026-09-30',
      originalDueAt: '2026-09-30', status: 'delivered', deliveredAt,
    });

    const timezone = await withSystemDbAccessContext(() => resolveOrgTimezone(org!.id));
    const portalContext: DbAccessContext = {
      scope: 'organization', orgId: org!.id, accessibleOrgIds: [org!.id],
      accessiblePartnerIds: [], userId: null, currentPartnerId: null,
    };
    const args = { timezone, now: deliveredAt };

    await expect(withDbAccessContext(portalContext, () => patchesAppliedTile(org!.id, args)))
      .resolves.toMatchObject({ month: '2026-10', timezone: 'Asia/Kolkata' });
    await expect(withDbAccessContext(portalContext, () => serviceTile(org!.id, args)))
      .resolves.toMatchObject({ deliveredOnTime: 0, deliveredLate: 1 });
  });
});

// The table refuses a zone that pg_timezone_names does not have (a trigger).
describe('business hours in a renamed zone', () => {
  it('are saved for each zone, from both of its names', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner!.id });
    const auth = {
      scope: 'partner', partnerId: partner!.id, orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: null,
      canAccessOrg: () => true, user: { id: user!.id },
    } as unknown as CalendarAuth;
    const context: DbAccessContext = {
      scope: 'partner', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partner!.id],
      userId: user!.id, currentPartnerId: partner!.id,
    };
    const answers: Record<string, string> = {};
    // Several former names can lead to one zone, and a name of a calendar is there once.
    for (const timezone of new Set(Object.entries(CURRENT_ZONE_NAMES).flat())) {
      answers[timezone] = await withDbAccessContext(context, () => createCalendar(auth, {
        ownerScope: 'partner', name: timezone, timezone, intervals: [{ weekday: 1, startMinute: 540, endMinute: 1020 }],
      })).then((calendar) => calendar.currentRevision!.timezone, (error: Error) => `refused: ${error.message}`);
    }
    expect(answers).toEqual(Object.fromEntries(
      Object.entries(CURRENT_ZONE_NAMES).flatMap(([former, current]) => [[former, current], [current, current]]),
    ));
  });
});
