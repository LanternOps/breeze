import type { EventLogEntry } from './types';

/** What the event list was asked for. The device filters; nothing is filtered in a loaded page only. */
export interface EventLogFilter {
  levels: Array<Exclude<EventLogEntry['level'], 'unknown'>>;
  source?: string;
  eventId?: number;
  startTime?: string;
  endTime?: string;
  /** Only events older than this record: the cursor for the next page. */
  beforeRecordId?: number;
}

// Windows calls level 0 ("LogAlways") Information too.
const LEVEL_NUMBERS: Record<EventLogFilter['levels'][number], number[]> = {
  critical: [1],
  error: [2],
  warning: [3],
  information: [0, 4],
  verbose: [5],
};

/** XPath 1.0 has no escape inside a literal: a text with both quotes cannot be written. */
function xpathLiteral(text: string): string | null {
  if (!text.includes("'")) return `'${text}'`;
  return text.includes('"') ? null : `"${text}"`;
}

/**
 * The filter as one XPath query, or null when the source cannot be written in
 * XPath. The times and numbers come from the route's schema, so they hold no quote.
 */
export function eventLogXPath(filter: EventLogFilter): string | null {
  const parts: string[] = [];
  const levels = filter.levels.flatMap((level) => LEVEL_NUMBERS[level]);
  if (levels.length > 0) parts.push(`(${levels.map((level) => `Level=${level}`).join(' or ')})`);
  if (filter.source) {
    const source = xpathLiteral(filter.source);
    if (source === null) return null;
    parts.push(`Provider[@Name=${source}]`);
  }
  if (filter.eventId !== undefined) parts.push(`(EventID=${filter.eventId})`);
  const times = [
    ...(filter.startTime ? [`@SystemTime>='${filter.startTime}'`] : []),
    ...(filter.endTime ? [`@SystemTime<='${filter.endTime}'`] : []),
  ];
  if (times.length > 0) parts.push(`TimeCreated[${times.join(' and ')}]`);
  if (filter.beforeRecordId !== undefined) parts.push(`(EventRecordID<${filter.beforeRecordId})`);
  return parts.length > 0 ? `*[System[${parts.join(' and ')}]]` : '*';
}

/**
 * Whether an event the device sent is one that was asked for. An agent too old
 * to know the query ignores it and sends the newest events. What cannot be
 * read (a level in the device's language) is not held against the event.
 */
export function matchesEventLogFilter(event: EventLogEntry, filter: EventLogFilter): boolean {
  if (filter.levels.length > 0 && event.level !== 'unknown' && !filter.levels.includes(event.level)) return false;
  if (filter.source && event.source.toLowerCase() !== filter.source.toLowerCase()) return false;
  if (filter.eventId !== undefined && event.eventId !== filter.eventId) return false;
  if (filter.beforeRecordId !== undefined && event.recordId >= filter.beforeRecordId) return false;
  const created = Date.parse(event.timeCreated);
  if (Number.isNaN(created)) return true;
  // One second: the device compares finer fractions than it sends.
  if (filter.startTime && created < Date.parse(filter.startTime) - 1000) return false;
  if (filter.endTime && created > Date.parse(filter.endTime) + 1000) return false;
  return true;
}
