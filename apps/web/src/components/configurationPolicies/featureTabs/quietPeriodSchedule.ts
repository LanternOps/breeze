import { nextCronOccurrence, parseFiveFieldCron, wallClockNow } from '@breeze/shared';

type ScheduleLike = { kind: string; cron?: string; timezone?: string };

// Enough runs to see the short distances of a schedule such as `*/5 9 * * 1`.
const RUNS_READ = 60;
const MINUTE_MS = 60_000;

/**
 * The shortest distance, in minutes, between two coming runs of all these
 * schedules together. Null with fewer than two runs, or when no schedule can be read.
 */
export function shortestRunDistance(triggers: ScheduleLike[], now: Date = new Date()): number | null {
  const start = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  const runs = new Set<number>();
  for (const trigger of triggers) {
    const fields = trigger.kind === 'schedule' && trigger.cron ? parseFiveFieldCron(trigger.cron) : null;
    if (!fields) continue;
    // Occurrences are wall clock times of the trigger's own zone.
    const wallClock = wallClockNow(trigger.timezone || 'UTC', now);
    let from = wallClock;
    for (let i = 0; i < RUNS_READ; i += 1) {
      const next = nextCronOccurrence(fields, from);
      if (!next) break;
      from = next.getTime();
      runs.add(from - wallClock + start);
    }
  }
  const sorted = [...runs].sort((a, b) => a - b);
  const distances = sorted.slice(1).map((run, i) => (run - sorted[i]!) / MINUTE_MS);
  return distances.length > 0 ? Math.min(...distances) : null;
}
