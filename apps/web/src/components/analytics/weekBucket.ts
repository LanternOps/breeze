// The weeks of the enrollment trend (`GET /analytics/executive-summary`,
// `trendData`). The API gives a week as its start, a UTC midnight read from a
// column without a zone, so the text may name none ("2026-12-21 00:00:00").
// `new Date` reads such text in the browser's zone; here it is always UTC.

const UTC_MIDNIGHT = /^(\d{4}-\d{2}-\d{2})(?:[T ]00:00(?::00(?:\.0+)?)?(?:Z|\+00(?::?00)?)?)?$/;

/** The start of the week a trend label names, or null when it names no UTC day. */
export function utcWeekStart(label: string): Date | null {
  const day = UTC_MIDNIGHT.exec(label)?.[1];
  if (!day) return null;
  const start = new Date(`${day}T00:00:00.000Z`);
  // 30 February is no day: it does not read, or rolls over into March.
  return Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== day ? null : start;
}
