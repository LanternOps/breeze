/**
 * When an approval was asked for and how long it still waits. Pure: every
 * function takes `nowMs`, which callers read from the server's clock
 * (services/serverClock.ts), because the server decides when a request expires.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Same steps as the approvals page on the web: minutes below 90, hours below 48, then days. */
function expiry(expiresAt: string, nowMs: number, words: { min: string; mins: string; h: string; hs: string }): string {
  const left = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(left) || left <= 0) return 'Expired';
  if (left < MINUTE) return 'Expires in under a minute';
  if (left < 90 * MINUTE) {
    const n = Math.floor(left / MINUTE);
    return `Expires in ${n} ${n === 1 ? words.min : words.mins}`;
  }
  if (left < 48 * HOUR) {
    const n = Math.floor(left / HOUR);
    return `Expires in ${n} ${n === 1 ? words.h : words.hs}`;
  }
  return `Expires in ${Math.floor(left / DAY)} days`;
}

export function expiryLabel(expiresAt: string, nowMs: number): string {
  return expiry(expiresAt, nowMs, { min: 'min', mins: 'min', h: 'h', hs: 'h' });
}

/** The same for a screen reader, which would read "h" as a letter. */
export function spokenExpiryLabel(expiresAt: string, nowMs: number): string {
  return expiry(expiresAt, nowMs, { min: 'minute', mins: 'minutes', h: 'hour', hs: 'hours' });
}

/** What is left of the window from the request to its expiry, from 1 down to 0. */
export function remainingFraction(createdAt: string, expiresAt: string, nowMs: number): number {
  const end = Date.parse(expiresAt);
  const fraction = (end - nowMs) / (end - Date.parse(createdAt));
  return Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
}

// Fixed English names, as in screens/time/timesheetWeek.ts: the app is English only.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "3:12 AM" today, "Aug 11, 3:12 AM" on another day, with the year when it is another one. */
export function requestedAtLabel(createdAt: string, nowMs: number): string {
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return '';
  const now = new Date(nowMs);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return time;
  const day = `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  return at.getFullYear() === now.getFullYear() ? `${day}, ${time}` : `${day}, ${at.getFullYear()}, ${time}`;
}
