import { useEffect, useMemo } from 'react';

import { translate } from '../i18n';
import { useT, useUiContext } from '../i18n/uiContext';
import { supportFromWire, type SupportContact, type SupportHours } from '../prompt/identity';
import { useShellIdentity } from '../shell/identity';

/*
 * The MSP's contact card (#13240 W02, spec §3.1 and §3.6): the partner's
 * name, support phone, email and hours, from the identity the agent synced
 * (partner values only; an org editor cannot change who a person is told to
 * call). Plain text: nothing here opens another app or a page.
 *
 * The identity is dropped when the agent connection ends, so the last-known
 * contact is kept on this computer for Home and This computer to show with
 * no connection. A synced identity without a contact removes it, and so does
 * a cleared sync (the agent has no identity for this device, for example
 * after a re-enrolment to another partner): only "no connection" shows the
 * last-known contact.
 */

export const CONTACT_CACHE_KEY = 'breeze-assist-contact';

interface Contact {
  partnerName: string | null;
  support: SupportContact;
}

function readLastKnown(): Contact | null {
  try {
    const raw = JSON.parse(localStorage.getItem(CONTACT_CACHE_KEY) ?? 'null') as {
      partnerName?: unknown;
      support?: unknown;
    } | null;
    if (!raw || typeof raw !== 'object') return null;
    const support = supportFromWire((raw.support ?? null) as Parameters<typeof supportFromWire>[0]);
    if (!support) return null;
    const name = typeof raw.partnerName === 'string' && raw.partnerName.length <= 120 ? raw.partnerName : null;
    return { partnerName: name, support };
  } catch {
    return null;
  }
}

/** The partner's contact: the synced one, else the last-known one when there is no connection. */
export function useSupportContact(): Contact | null {
  const { identity, cleared = false } = useShellIdentity();

  const contact = useMemo<Contact | null>(() => {
    if (identity?.support) return { partnerName: identity.partnerName, support: identity.support };
    if (identity || cleared) return null;
    return readLastKnown();
  }, [identity, cleared]);

  useEffect(() => {
    if (!identity && !cleared) return;
    try {
      if (contact) localStorage.setItem(CONTACT_CACHE_KEY, JSON.stringify(contact));
      else localStorage.removeItem(CONTACT_CACHE_KEY);
    } catch (err) {
      console.warn('[assist] could not keep the support contact', err);
    }
  }, [identity, cleared, contact]);

  return contact;
}

/** A Monday: weekday names come from Intl for days 1..7. */
const MONDAY_UTC = Date.UTC(2024, 0, 1);

function timeLabel(hhmm: string, locale: string): string {
  // A 24:00 close is the end of the day, never the "12:00 AM" / "00:00" of
  // its start (which reads like an opening time).
  if (hhmm === '24:00') return translate('contact.endOfDay', locale);
  const [h, m] = hhmm.split(':').map(Number);
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2000, 0, 1, h, m)),
  );
}

/** ISO weekday (Monday = 1) of `now` in `timezone`, or null when the zone is unknown. */
function weekdayIn(timezone: string, now: Date): number | null {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(now);
    const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(name) + 1;
    return day || null;
  } catch {
    return null;
  }
}

/**
 * The hours as lines ("Mon 8:00 AM – 5:00 PM", windows of one day joined)
 * in the device's locale, and today's windows in the partner's timezone
 * (null when today has none or the zone is unknown).
 */
export function formatSupportHours(
  hours: SupportHours,
  locale: string,
  now: Date = new Date(),
): { lines: string[]; today: string | null; todayKnown: boolean } {
  const byDay = new Map<number, string[]>();
  for (const w of [...hours.days].sort((a, b) => a.day - b.day || a.open.localeCompare(b.open))) {
    const range = `${timeLabel(w.open, locale)} – ${timeLabel(w.close, locale)}`;
    byDay.set(w.day, [...(byDay.get(w.day) ?? []), range]);
  }
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const lines = [...byDay.entries()].map(
    ([day, ranges]) => `${weekday.format(new Date(MONDAY_UTC + (day - 1) * 86_400_000))} ${ranges.join(', ')}`,
  );
  const today = weekdayIn(hours.timezone, now);
  return { lines, today: today ? (byDay.get(today)?.join(', ') ?? null) : null, todayKnown: today !== null };
}

export function ContactCard({ now }: { now?: Date } = {}) {
  const t = useT();
  const { locale } = useUiContext();
  const contact = useSupportContact();
  if (!contact) return null;
  const { support, partnerName } = contact;
  const hours = support.hours ? formatSupportHours(support.hours, locale, now) : null;

  return (
    <section className="ws-card ws-contact-card" data-testid="contact-card" aria-labelledby="contact-card-title">
      <h2 id="contact-card-title" className="ws-card-title">
        {t('contact.title')}
      </h2>
      {partnerName && <p className="ws-contact-name">{partnerName}</p>}
      <dl className="ws-kv">
        {support.phone && (
          <>
            <dt>{t('contact.phone')}</dt>
            <dd className="ws-selectable">{support.phone}</dd>
          </>
        )}
        {support.email && (
          <>
            <dt>{t('contact.email')}</dt>
            <dd className="ws-selectable">{support.email}</dd>
          </>
        )}
      </dl>
      {hours && (
        <div className="ws-contact-hours">
          {hours.todayKnown && (
            <p className="ws-contact-today">
              {hours.today ? t('contact.today', { hours: hours.today }) : t('contact.closedToday')}
            </p>
          )}
          {hours.lines.length > 0 && (
            <ul className="ws-contact-week">
              {hours.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <p className="ws-card-note">{t('contact.timezone', { timezone: support.hours!.timezone })}</p>
        </div>
      )}
    </section>
  );
}
