import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Read } from '../shared/states';
import type { PamRule } from './types';

export type Names = ReadonlyMap<string, string>;

/** The name of a site or signer group. One that could not be read says so beside its id; nothing is claimed while it is read. */
export function NamedById({ id, read }: { id: string; read: Pick<Read<Names>, 'data' | 'loading'> }) {
  const { t } = useTranslation('security');
  const name = read.data?.get(id);
  if (name !== undefined) return <>{name}</>;
  if (read.loading) return <>{t('common:states.loading')}</>;
  return (
    <>
      <span className="text-warning-ink">{t('pamPamRulesTab.names.unread')}</span>{' '}
      <span className="font-mono [overflow-wrap:anywhere]">{id}</span>
    </>
  );
}

/** The conditions with a sentence of their own: [field, its key in `matchNegate`, its locale key]. */
const KNOWN = [
  ['matchSigner', 'signer', 'signer'],
  ['matchSignerThumbprint', 'signerThumbprint', 'thumbprint'],
  ['matchSignerGroupId', 'signerGroup', 'signerGroup'],
  ['matchHash', 'hash', 'hash'],
  ['matchPathGlob', 'pathGlob', 'path'],
  ['matchParentImage', 'parentImage', 'parent'],
  ['matchCommandLine', 'commandLine', 'commandLine'],
  ['matchUser', 'user', 'user'],
  ['matchAdGroup', 'adGroup', 'adGroup'],
  ['matchToolName', 'toolName', 'tool'],
  ['matchRiskTier', 'riskTier', 'riskTier'],
] as const;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
/** Fields named like a condition that are none. */
const NO_CONDITION = new Set(['matchNegate', 'matchRiskTierStale', 'matchRiskTierValidTiers']);

const isSet = (value: unknown) => value !== null && value !== undefined && value !== '';
const stored = (value: unknown) => (typeof value === 'object' ? JSON.stringify(value) : String(value));

/** Minutes of the day, or null for what the rule engine does not read as a time. */
function minutesOf(time: string): number | null {
  const [, hours, minutes] = /^(\d{1,2}):(\d{2})$/.exec(time) ?? [];
  if (hours === undefined || Number(hours) > 23 || Number(minutes) > 59) return null;
  return Number(hours) * 60 + Number(minutes);
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The window as `isWithinTimeWindow` (apps/api, pamRuleEngine.ts) reads it: a day counts from midnight to
 * midnight, so a window over midnight is the early and the late part of each chosen day, not one night.
 * A window that is not valid never fits.
 */
function windowLines(t: TFunction, window: NonNullable<PamRule['timeWindow']>): string[] {
  const { start, end, days, timezone: zone, ...others } = window;
  const timezone = zone ?? 'UTC';
  const [from, to] = [minutesOf(start), minutesOf(end)];
  const values = { start, end, timezone, interpolation: { escapeValue: false } };
  const names = (days ?? []).map((day) => {
    const key = DAYS[day];
    return key ? t(/* i18n-dynamic */ `pamPamRuleModal.days.${key}`) : String(day);
  });
  const line = from === null || to === null || !isTimeZone(timezone)
    ? t('pamPamRulesTab.criteria.windowInvalid', values)
    : [
      from <= to ? t('pamPamRulesTab.criteria.window', values) : t('pamPamRulesTab.criteria.windowOvernight', values),
      ...names,
    ].join(', ');
  return [
    line,
    ...Object.entries(others).filter(([, value]) => isSet(value)).map(([key, value]) => `timeWindow.${key}: ${stored(value)}`),
  ];
}

/** What the page has no words for, as it is stored: hiding it would make the rule look wider than it is. */
function unknownLines(rule: PamRule): string[] {
  const fields = new Set<string>(KNOWN.map(([field]) => field));
  const negatable = new Set<string>(KNOWN.map(([, negate]) => negate));
  const negated = (rule.matchNegate ?? []).filter((key) => !negatable.has(key));
  return [
    ...Object.entries(rule)
      .filter(([key, value]) => key.startsWith('match') && !fields.has(key) && !NO_CONDITION.has(key) && isSet(value))
      .map(([key, value]) => `${key}: ${stored(value)}`),
    ...(negated.length > 0 ? [`matchNegate: ${negated.join(', ')}`] : []),
  ];
}

/**
 * What a rule looks at, one condition a line; all of them must fit. A negated condition also needs the
 * value to be known (`satisfied` in pamRuleEngine.ts), and its sentence says so.
 */
export default function RuleCriteria({ rule, groupNames }: { rule: PamRule; groupNames: Pick<Read<Names>, 'data' | 'loading'> }) {
  const { t } = useTranslation('security');
  const negated = new Set<string>(rule.matchNegate ?? []);
  const known = KNOWN.filter(([field]) => isSet(rule[field])).map(([field, negate, key]) => {
    const says = `pamPamRulesTab.criteria.${key}.${negated.has(negate) ? 'not' : 'is'}`;
    if (field === 'matchSignerGroupId') {
      return (
        <li key={field}>
          {t(/* i18n-dynamic */ says)} <NamedById id={String(rule[field])} read={groupNames} />
        </li>
      );
    }
    return <li key={field}>{t(/* i18n-dynamic */ says, { value: String(rule[field]), interpolation: { escapeValue: false, skipOnVariables: true } })}</li>;
  });
  const others = [...(rule.timeWindow ? windowLines(t, rule.timeWindow) : []), ...unknownLines(rule)];
  if (known.length + others.length === 0) return <>—</>;
  return (
    <ul className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
      {known}
      {others.map((line) => <li key={line}>{line}</li>)}
    </ul>
  );
}
