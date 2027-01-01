/**
 * Guard (#15049): a form must not start a new schedule in a hardcoded 'UTC'. It
 * takes `useDefaultTimezone()`: the partner's zone, else the browser's, else UTC.
 *
 * Flags 'UTC' as the value of a `timezone` property, of a `...TIMEZONE` constant
 * or of a time zone `useState`. The reading of a STORED schedule without a zone
 * (`stored.timezone || 'UTC'`) is right and not flagged; a constant for it is
 * named STORED_TIMEZONE_FALLBACK. Lexical, so it can be fooled.
 */
import { describe, expect, it } from 'vitest';
import { findOffenders } from './uiCoherenceGuard';

const UTC = String.raw`['"]UTC['"]`;
const HARDCODED = [
  new RegExp(String.raw`(?<![.\w])timezone\s*:\s*${UTC}`, 'i'),
  new RegExp(String.raw`\b(?!STORED_TIMEZONE_FALLBACK\b)\w*TIMEZONE\w*\s*=\s*${UTC}`),
  new RegExp(String.raw`\bset\w*Time[zZ]one\]\s*=\s*useState(?:<[^>]*>)?\([^;]*${UTC}`),
];
// `timeZone: 'UTC'` is the option of Intl: it formats a date, it is no schedule.
const withoutIntlOption = (src: string) => src.replace(new RegExp(String.raw`\btimeZone\s*:\s*${UTC}`, 'g'), '');
const offends = (src: string) => HARDCODED.some((pattern) => pattern.test(withoutIntlOption(src)));

const ALLOWED: Record<string, string> = {
  'components/aiAgents/ImpactPage.tsx': 'the days of this report are UTC days',
  'components/settings/BusinessHoursForm.tsx': 'the zone of a stored calendar without a revision',
  'components/setup/RegionalSetupStep.tsx': 'replaced by the zone of the browser when the step has loaded',
  'components/sites/record/useSiteDraft.ts': 'a placeholder until the stored site has loaded',
};

describe('no hardcoded UTC for a new schedule', () => {
  it('finds none beyond the allowed files, and every allowed file still needs its entry', () => {
    expect(findOffenders({ offends })).toEqual(Object.keys(ALLOWED).sort());
  });

  it.each([
    `const x = { timezone: "UTC" };`,
    `export const DEFAULT_TIMEZONE = 'UTC';`,
    `const [timezone, setTimezone] = useState(calendar?.timezone ?? 'UTC');`,
  ])('flags %s', (src) => expect(offends(src)).toBe(true));

  it.each([
    `const STORED_TIMEZONE_FALLBACK = "UTC";`,
    `const zone = stored.timezone || 'UTC';`,
    `formatDate(day, { timeZone: 'UTC' })`,
  ])('accepts %s', (src) => expect(offends(src)).toBe(false));
});
