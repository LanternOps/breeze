import { canonicalizeTimezone } from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';

/** The IANA zone this browser reports, 'UTC' when it names none that can be used. */
export function browserTimezone(): string {
  try {
    return canonicalizeTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC';
  } catch {
    return 'UTC';
  }
}

let inflight: Promise<string | null> | null = null;

/**
 * The time zone the partner has set; null when none is set or it cannot be read.
 * From `/partner/me`, which organization users may read too (`/orgs/partners/me`
 * refuses them). Only a read in flight is shared, so a zone changed in the
 * settings is used by the next form.
 */
export function getPartnerTimezone(): Promise<string | null> {
  if (inflight) return inflight;
  const read = (async () => {
    try {
      const response = await fetchWithAuth('/partner/me');
      if (!response.ok) return null;
      const body = (await response.json()) as { timezone?: unknown } | null;
      return canonicalizeTimezone(body?.timezone);
    } catch (err) {
      console.warn('[defaultTimezone] the time zone of the partner could not be read', err);
      return null;
    }
  })();
  inflight = read;
  void read.then(() => { if (inflight === read) inflight = null; });
  return read;
}
