import { describe, expect, it } from 'vitest';
import { timesheetEntryHref } from './timesheetEntryHref';

describe('the address of a time entry', () => {
  it('names the week that holds the day, and the entry', () => {
    // A Sunday belongs to the week of the Monday before it.
    expect(timesheetEntryHref('te-9', '2026-06-14')).toBe('/timesheet#week=2026-06-08&entry=te-9');
  });
  it('names whose timesheet it is', () => {
    expect(timesheetEntryHref('te 9', '2026-06-15', 'u&1')).toBe('/timesheet#week=2026-06-15&tech=u%261&entry=te%209');
  });
});
