/**
 * Fixed event ids.
 *
 * A publisher that can send the same event more than once (it reads an outbox
 * row, or a sync derives the event again from the same data) gives it an id made
 * from what the event is about. Automations, flows, webhooks and notices treat a
 * repeat of an id as the same event.
 *
 * The parts must name ONE occurrence. Two different occurrences on the same row
 * (a status that changes twice, a detection that escalates twice) need a part
 * that differs between them, for example the outbox row or the row version that
 * the change replaced.
 *
 * LEAF: no imports beyond node.
 */
import { createHash } from 'node:crypto';

export type EventIdPart = string | number | Date | null | undefined;

/** A UUID derived from `kind` and `parts`; the same input always gives the same id. */
export function stableEventId(kind: string, ...parts: readonly EventIdPart[]): string {
  // JSON keeps the parts apart: ('a', 'bc') and ('ab', 'c') differ.
  const input = JSON.stringify([kind, ...parts.map((part) => (part instanceof Date ? part.toISOString() : part ?? null))]);
  const h = createHash('sha256').update(input).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
