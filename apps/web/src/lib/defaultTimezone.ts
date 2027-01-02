import { canonicalizeTimezone } from '@breeze/shared';
import { getPartnerMe } from './api/sharedRead';

/** The IANA zone this browser reports, 'UTC' when it names none that can be used. */
export function browserTimezone(): string {
  try {
    return canonicalizeTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * The time zone the partner has set; null when none is set or it cannot be read.
 * From `/partner/me`, which organization users may read too (`/orgs/partners/me`
 * refuses them). Only a read in flight is shared, so a zone changed in the
 * settings is used by the next form.
 */
export async function getPartnerTimezone(): Promise<string | null> {
  try {
    const { ok, data } = await getPartnerMe();
    return ok ? canonicalizeTimezone((data as { timezone?: unknown } | null)?.timezone) : null;
  } catch (err) {
    console.warn('[defaultTimezone] the time zone of the partner could not be read', err);
    return null;
  }
}
