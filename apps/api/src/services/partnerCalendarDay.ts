import { normalizeTimezone } from '@breeze/shared';
import { db } from '../db';
import { partners } from '../db/schema';
import { localDateIn } from './businessCalendars/localDate';
import { partnerTimezoneFrom } from './featureConfigResolver';

/** The two partner columns the time zone is read from. */
export type PartnerZoneRow = { timezone?: string | null; settings?: unknown };

/**
 * The partner's calendar day (`YYYY-MM-DD`) at `at`: the day an invoice is
 * issued on. No zone, or one the runtime does not know, means UTC, so a bad
 * setting never stops an invoice.
 */
export function partnerCalendarDay(partner: PartnerZoneRow | null | undefined, at: Date): string {
  return localDateIn(normalizeTimezone(partnerTimezoneFrom(partner?.timezone, partner?.settings)), at);
}

/**
 * The day a billing job acts on for this partner: the UTC day, held back while
 * the partner's own day has not turned yet. Issue and due dates are partner
 * days, so for a partner behind UTC the UTC day alone would charge, remind or
 * flag the evening before. It never runs ahead of the UTC day.
 */
export function billingJobDay(partner: PartnerZoneRow | null | undefined, now: Date): string {
  const utcDay = now.toISOString().slice(0, 10);
  const partnerDay = partnerCalendarDay(partner, now);
  return partnerDay < utcDay ? partnerDay : utcDay;
}

/** The day an online payment is booked on: its UTC day, but never before the
 *  invoice's issue day, which for a partner ahead of UTC can be the next one. */
export function onlinePaymentDay(utcDay: string, issueDate: string | null | undefined): string {
  return issueDate && issueDate > utcDay ? issueDate : utcDay;
}

/** Partners for whom it is still the day before the UTC day. Caller supplies the (system) DB scope. */
export async function partnersBehindUtcDay(now: Date): Promise<string[]> {
  const utcDay = now.toISOString().slice(0, 10);
  const rows = await db.select({ id: partners.id, timezone: partners.timezone, settings: partners.settings }).from(partners);
  return rows.filter((row) => billingJobDay(row, now) < utcDay).map((row) => row.id);
}
