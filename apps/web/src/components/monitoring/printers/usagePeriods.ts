// Turns a usage-report period into an inclusive UTC `YYYY-MM-DD` date range.
import type { UsagePeriod } from './printersHash';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function resolveUsageRange(
  period: UsagePeriod,
  custom: { from: string | null; to: string | null },
  now: Date,
): { from: string; to: string } | null {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const today = Date.UTC(year, month, now.getUTCDate());
  switch (period) {
    case 'last30':
      return { from: isoDay(today - 29 * DAY_MS), to: isoDay(today) };
    case 'last90':
      return { from: isoDay(today - 89 * DAY_MS), to: isoDay(today) };
    case 'thisMonth':
      return { from: isoDay(Date.UTC(year, month, 1)), to: isoDay(today) };
    case 'lastMonth':
      // Date.UTC normalises month -1 to the previous December; day 0 is the last day of the month before.
      return { from: isoDay(Date.UTC(year, month - 1, 1)), to: isoDay(Date.UTC(year, month, 0)) };
    case 'custom': {
      const { from, to } = custom;
      if (!from || !to || !DATE_RE.test(from) || !DATE_RE.test(to) || from > to) return null;
      return { from, to };
    }
    default:
      return null;
  }
}
