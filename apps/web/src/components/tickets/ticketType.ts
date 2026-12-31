// Ticket type (#7900): fixed ITIL core set. Labels come from i18n only
// (`tickets:ticketType.<type>`); the keys here are API values, never copy.
import { TICKET_TYPES, type TicketType } from '@breeze/shared';
import { NEUTRAL_CHIP_TEXT } from './ticketConfig';

export type { TicketType };

/** Display/nav order. Mirrors the shared enum so a new value cannot be missed. */
export const TICKET_TYPE_ORDER: readonly TicketType[] = TICKET_TYPES;

export function isTicketType(value: unknown): value is TicketType {
  return typeof value === 'string' && (TICKET_TYPES as readonly string[]).includes(value);
}

/** i18n key (namespace `tickets`) of a type's display label. */
export function ticketTypeLabelKey(type: TicketType): string {
  return `ticketType.${type}`;
}

/** Tailwind classes for the type chip. A type is not a status, so every type
 *  is the same neutral chip; the label carries the meaning (colour on the
 *  board is reserved for status). Text clears 4.5:1 (ticketChipContrast.test.tsx). */
export const TICKET_TYPE_CHIP_CLASS: Record<TicketType, string> = {
  incident: `bg-muted ${NEUTRAL_CHIP_TEXT}`,
  service_request: `bg-muted ${NEUTRAL_CHIP_TEXT}`,
  problem: `bg-muted ${NEUTRAL_CHIP_TEXT}`,
  change: `bg-muted ${NEUTRAL_CHIP_TEXT}`,
};
