import { describe, expect, it, vi } from 'vitest';
import { calendarToSupportHours, resolveBusinessCalendar, resolvePartnerDefaultCalendar, resolvePartnerSupportHours } from './resolve';

/** Flattens a drizzle sql`` to its static text (bound params dropped). */
function sqlText(q: unknown): string {
  if (q == null) return '';
  if (typeof q === 'string') return q;
  const obj = q as { queryChunks?: unknown[]; value?: unknown };
  if (Array.isArray(obj.queryChunks)) return obj.queryChunks.map(sqlText).join(' ');
  if (Array.isArray(obj.value)) return (obj.value as string[]).join('');
  return '';
}
function sqlParams(q: unknown, out: unknown[] = []): unknown[] {
  const obj = q as { queryChunks?: unknown[]; value?: unknown };
  if (obj && Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) {
      if (c && typeof c === 'object' && ('queryChunks' in c || ('value' in c && Array.isArray((c as { value: unknown }).value)))) sqlParams(c, out);
      else if (c && typeof c === 'object' && 'value' in c) out.push((c as { value: unknown }).value);
      else if (typeof c !== 'object') out.push(c);
    }
  }
  return out;
}

const owner = { partnerId: 'p-1', orgId: 'o-1' };
const dbReturning = (rows: unknown[]) => ({ execute: vi.fn().mockResolvedValue(rows) });

describe('resolveBusinessCalendar', () => {
  it('returns the org override when one applies', async () => {
    const db = dbReturning([{ calendar_id: 'c-org', source: 'org', revision_id: 'r-org' }]);
    expect(await resolveBusinessCalendar(db as never, owner)).toEqual({ calendarId: 'c-org', revisionId: 'r-org', source: 'org' });
  });

  it('falls through to the partner default', async () => {
    const db = dbReturning([{ calendar_id: 'c-p', source: 'partner', revision_id: 'r-p' }]);
    expect(await resolveBusinessCalendar(db as never, owner)).toEqual({ calendarId: 'c-p', revisionId: 'r-p', source: 'partner' });
  });

  it('is none (24×7) when nothing applies', async () => {
    const db = dbReturning([]);
    expect(await resolveBusinessCalendar(db as never, owner)).toEqual({ calendarId: null, revisionId: null, source: 'none' });
  });

  it('a calendar with no revision resolves to none rather than a dangling id', async () => {
    const db = dbReturning([{ calendar_id: 'c-p', source: 'partner', revision_id: null }]);
    expect(await resolveBusinessCalendar(db as never, owner)).toEqual({ calendarId: null, revisionId: null, source: 'none' });
  });

  it('reads ONE query on the caller connection with explicit owner filters: archived overrides fall through, org rows never cross orgs', async () => {
    const db = dbReturning([]);
    await resolveBusinessCalendar(db as never, owner);
    expect(db.execute).toHaveBeenCalledTimes(1);
    const text = sqlText(db.execute.mock.calls[0]![0]).replace(/\s+/g, ' ');
    // Org override: archived skipped; org-owned only for THIS org, partner-wide only for THIS partner.
    expect(text).toContain('FROM org_ticket_settings s JOIN business_calendars c ON c.id = s.business_calendar_id');
    expect(text).toContain('c.archived_at IS NULL');
    expect(text).toMatch(/c\.org_id = .* OR \( ?c\.org_id IS NULL AND c\.partner_id = /);
    // Partner default.
    expect(text).toContain('c.is_partner_default');
    expect(text).toContain('ORDER BY rank');
    expect(text).toContain('ORDER BY r.revision DESC');
    const params = sqlParams(db.execute.mock.calls[0]![0]);
    expect(params).toContain('o-1');
    expect(params).toContain('p-1');
  });
});

describe('resolvePartnerDefaultCalendar', () => {
  it('reads only the partner default, never an org override', async () => {
    const db = dbReturning([{ calendar_id: 'c-p', revision_id: 'r-p' }]);
    expect(await resolvePartnerDefaultCalendar(db as never, 'p-1')).toEqual({ calendarId: 'c-p', revisionId: 'r-p', source: 'partner' });
    const text = sqlText(db.execute.mock.calls[0]![0]).replace(/\s+/g, ' ');
    expect(text).toContain('c.is_partner_default');
    expect(text).toContain('c.org_id IS NULL');
    expect(text).toContain('c.archived_at IS NULL');
    expect(text).not.toContain('org_ticket_settings');
    expect(sqlParams(db.execute.mock.calls[0]![0])).toContain('p-1');
  });

  it('is none when the partner has no default calendar or the calendar has no revision', async () => {
    expect(await resolvePartnerDefaultCalendar(dbReturning([]) as never, 'p-1')).toEqual({ calendarId: null, revisionId: null, source: 'none' });
    expect(await resolvePartnerDefaultCalendar(dbReturning([{ calendar_id: 'c', revision_id: null }]) as never, 'p-1'))
      .toEqual({ calendarId: null, revisionId: null, source: 'none' });
  });
});

describe('calendarToSupportHours', () => {
  it('maps Sunday=0 to ISO 7 and minutes to HH:MM, ordered by day then open', () => {
    expect(calendarToSupportHours('America/Chicago', [
      { weekday: 0, startMinute: 600, endMinute: 720 },
      { weekday: 1, startMinute: 780, endMinute: 1020 },
      { weekday: 1, startMinute: 480, endMinute: 720 },
    ])).toEqual({
      timezone: 'America/Chicago',
      days: [
        { day: 1, open: '08:00', close: '12:00' },
        { day: 1, open: '13:00', close: '17:00' },
        { day: 7, open: '10:00', close: '12:00' },
      ],
    });
  });

  it('skips entries that do not fit the wire shape and never throws', () => {
    expect(calendarToSupportHours('UTC', [
      { weekday: 2, startMinute: 0, endMinute: 1441 },
      { weekday: 9, startMinute: 60, endMinute: 120 },
      { weekday: 3, startMinute: 120, endMinute: 60 },
      { weekday: 3, startMinute: Number.NaN, endMinute: 60 },
      { weekday: 4, startMinute: 60, endMinute: 120 },
    ])).toEqual({ timezone: 'UTC', days: [{ day: 4, open: '01:00', close: '02:00' }] });
  });

  it('preserves a calendar open through the end of the day', () => {
    expect(calendarToSupportHours('UTC', [{ weekday: 0, startMinute: 0, endMinute: 1440 }]))
      .toEqual({ timezone: 'UTC', days: [{ day: 7, open: '00:00', close: '24:00' }] });
  });

  it.each([720, 660])('merges 21 windows across seven days when the third opens at minute %i', (thirdStart) => {
    const intervals = Array.from({ length: 7 }, (_, weekday) => [
      { weekday, startMinute: 600, endMinute: 720 },
      { weekday, startMinute: 480, endMinute: 600 },
      { weekday, startMinute: thirdStart, endMinute: 780 },
    ]).flat();
    expect(calendarToSupportHours('UTC', intervals)?.days).toEqual(
      Array.from({ length: 7 }, (_, i) => ({ day: i + 1, open: '08:00', close: '13:00' })),
    );
  });

  it('omits a fragmented week and warns once per affected partner', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => ({
      timezone: 'UTC', weekday: i % 7, start_minute: Math.floor(i / 7) * 120, end_minute: Math.floor(i / 7) * 120 + 60,
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const partner of ['fragmented-a', 'fragmented-a', 'fragmented-b']) {
        const execute = vi.fn().mockResolvedValueOnce([{ calendar_id: 'c', revision_id: 'r' }]).mockResolvedValueOnce(rows);
        expect(await resolvePartnerSupportHours({ execute } as never, partner)).toBeNull();
      }
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('is null with no usable timezone or no usable entry', () => {
    expect(calendarToSupportHours('', [{ weekday: 1, startMinute: 60, endMinute: 120 }])).toBeNull();
    expect(calendarToSupportHours('A'.repeat(65), [{ weekday: 1, startMinute: 60, endMinute: 120 }])).toBeNull();
    expect(calendarToSupportHours('UTC', [])).toBeNull();
  });
});

describe('resolvePartnerSupportHours', () => {
  it('no calendar: null, and the intervals are never read', async () => {
    const db = dbReturning([]);
    expect(await resolvePartnerSupportHours(db as never, 'p-1')).toBeNull();
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  it('reads the default calendar, then its latest revision intervals', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([{ calendar_id: 'c-p', revision_id: 'r-p' }])
      .mockResolvedValueOnce([{ timezone: 'UTC', weekday: 1, start_minute: 540, end_minute: 1020 }]);
    expect(await resolvePartnerSupportHours({ execute } as never, 'p-1'))
      .toEqual({ timezone: 'UTC', days: [{ day: 1, open: '09:00', close: '17:00' }] });
    expect(sqlParams(execute.mock.calls[1]![0])).toContain('r-p');
  });
});
