/**
 * Enum parity: assert that the Zod schemas in @breeze/shared and the Drizzle
 * pg enums in the DB schema stay in sync. A drift here means the API would
 * accept values the DB rejects (or vice-versa).
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  ASSIST_REQUEST_ENTRY_POINTS, TICKET_AUTHOR_ROLES, TICKET_COMMENT_CHANNELS,
  ticketAuthorRoleSchema, ticketCommentChannelSchema,
  ticketStatusSchema, ticketPrioritySchema, ticketSourceSchema, ticketTypeSchema, TICKET_TYPES,
  ticketLinkTypeSchema, TICKET_LINK_TYPES, ticketLinkLabel,
} from '@breeze/shared';
import { ticketStatusEnum, ticketPriorityEnum, ticketSourceEnum, ticketTypeEnum } from './portal';
import { ticketLinkTypeEnum } from './ticketLinks';

it.each([
  '2027-02-18-100000-ticket-comment-channel-author-role.sql',
  '2027-02-18-100010-ticket-comment-channel-author-role-validate.sql',
  '2027-02-18-100100-assist-requests-technician-entry-point.sql',
])('bounds lock waits before altering tables in %s', file => {
  const sql = readFileSync(new URL('../../../migrations/' + file, import.meta.url), 'utf8');
  expect(sql.replace(/--.*$/gm, '').trimStart()).toMatch(/^SET LOCAL lock_timeout = '5s';/);
});

describe('ticket enum parity (shared validators ↔ DB schema)', () => {
  it('comment channel and role lists match the migration CHECK', () => {
    const comments = readFileSync(new URL('../../../migrations/2027-02-18-100000-ticket-comment-channel-author-role.sql', import.meta.url), 'utf8');
    const requests = readFileSync(new URL('../../../migrations/2027-02-18-100100-assist-requests-technician-entry-point.sql', import.meta.url), 'utf8');
    function checkValues(sql: string, column: string) {
      const match = sql.match(new RegExp(`\\b${column}\\s+IN\\s*\\(([^)]+)\\)`, 'i'));
      expect(match, column).toBeTruthy();
      return match![1]!.split(',').map(value => value.trim().replace(/^'|'$/g, '')).sort();
    }
    expect(checkValues(comments, 'channel')).toEqual([...TICKET_COMMENT_CHANNELS].sort());
    expect(checkValues(comments, 'author_role')).toEqual([...TICKET_AUTHOR_ROLES].sort());
    expect(checkValues(requests, 'entry_point')).toEqual([...ASSIST_REQUEST_ENTRY_POINTS].sort());
    expect(ticketCommentChannelSchema.options).toEqual(TICKET_COMMENT_CHANNELS);
    expect(ticketAuthorRoleSchema.options).toEqual(TICKET_AUTHOR_ROLES);
  });

  it('ticketStatus: Zod options match Drizzle enumValues', () => {
    expect([...ticketStatusSchema.options].sort()).toEqual([...ticketStatusEnum.enumValues].sort());
  });

  it('ticketPriority: Zod options match Drizzle enumValues', () => {
    expect([...ticketPrioritySchema.options].sort()).toEqual([...ticketPriorityEnum.enumValues].sort());
  });

  it('ticketSource: Zod options match Drizzle enumValues', () => {
    expect(ticketSourceSchema.safeParse('assist').success).toBe(true);
    expect([...ticketSourceSchema.options].sort()).toEqual([...ticketSourceEnum.enumValues].sort());
  });

  it('ticketType: Zod options match Drizzle enumValues', () => {
    expect([...ticketTypeSchema.options].sort()).toEqual([...ticketTypeEnum.enumValues].sort());
    expect([...TICKET_TYPES].sort()).toEqual([...ticketTypeEnum.enumValues].sort());
  });

  // #7900: the core set is fixed so reporting can rely on it. Adding a value
  // is a deliberate migration (ALTER TYPE ... ADD VALUE), not a drive-by.
  it('ticketType core set is exactly the four ITIL types', () => {
    expect([...ticketTypeEnum.enumValues].sort()).toEqual(['change', 'incident', 'problem', 'service_request']);
  });

  it('ticketType rejects an unknown value', () => {
    expect(ticketTypeSchema.safeParse('outage').success).toBe(false);
  });

  // #7900 W02: the link vocabulary is fixed (approved decision 1).
  it('ticketLinkType: Zod options match Drizzle enumValues', () => {
    expect([...ticketLinkTypeSchema.options].sort()).toEqual([...ticketLinkTypeEnum.enumValues].sort());
    expect([...TICKET_LINK_TYPES].sort()).toEqual([...ticketLinkTypeEnum.enumValues].sort());
    expect([...ticketLinkTypeEnum.enumValues].sort()).toEqual(['caused_by', 'duplicate_of', 'related', 'resolves']);
  });

  it('ticketLinkLabel derives the inverse label for the incoming side', () => {
    expect(ticketLinkLabel('caused_by', 'outgoing')).toBe('caused_by');
    expect(ticketLinkLabel('caused_by', 'incoming')).toBe('causes');
    expect(ticketLinkLabel('resolves', 'incoming')).toBe('resolved_by');
    expect(ticketLinkLabel('duplicate_of', 'incoming')).toBe('duplicates');
    expect(ticketLinkLabel('related', 'incoming')).toBe('related');
    expect(ticketLinkTypeSchema.safeParse('blocks').success).toBe(false);
  });
});
