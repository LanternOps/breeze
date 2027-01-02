/**
 * Guard (rule 4): numbers, sizes and dates in the language of the person.
 * - toLocaleDateString/toLocaleTimeString call: baselines/no-locale-date-time.txt (shrink-only).
 * - a formatter without a language, which takes that of the browser: BROWSER_LANGUAGE below.
 * - `.toFixed(`, which writes a point in every language: POINT_IN_EVERY_LANGUAGE below.
 * The last two lists are exact: a place that goes leaves the list, and a new one needs a reason.
 * Helper: uiCoherenceGuard.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, listSourceFiles, stripComments, WEB_SRC, type GuardSpec } from './uiCoherenceGuard';

const spec: GuardSpec = {
  name: 'no-locale-date-time',
  rule: 'rule 4',
  problem: 'toLocaleDateString/toLocaleTimeString call',
  useInstead: 'lib/dateTimeFormat.ts or lib/i18n/format.ts',
  offends: (src) => /\.\s*toLocale(?:Date|Time)String\b/.test(src),
};

describe('no-locale-date-time', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 4');
  });
});

/** How often a file does it, and why that stays. */
type Allowed = Record<string, readonly [count: number, reason: string]>;

// `toLocaleString()`, `toLocaleDateString([])`, `new Intl.NumberFormat(undefined, …)`, `new Intl.DateTimeFormat(undefined, …)`.
// Not `Intl.DateTimeFormat()` alone: that asks the browser for its time zone.
const NO_LANGUAGE = /(?:\.\s*toLocale(?:Date|Time)?String|\bIntl\s*\.\s*NumberFormat)\s*\(\s*(?:\)|undefined\b|\[\s*\])|\bIntl\s*\.\s*DateTimeFormat\s*\(\s*(?:undefined\b|\[\s*\])/g;
const TO_FIXED = /\.\s*toFixed\s*\(/g;

const STILL_DRAWN = 'drawn with the format of one language: to be moved to lib/dateTimeFormat.ts or lib/i18n/format.ts';
const FIELD = 'the value of a field that a person edits';
const TAX = `${FIELD}; the totals of a quote or an invoice still draw it`;
const SENT = 'a value that is sent';

const BROWSER_LANGUAGE: Allowed = {
  'components/automations/AutomationRunHistory.tsx': [1, STILL_DRAWN],
  'components/settings/AiAgentSchedulesSection.tsx': [1, STILL_DRAWN],
  'components/software/SoftwareVersionManager.tsx': [1, STILL_DRAWN],
  'components/wisp/WispCheckInChip.tsx': [2, STILL_DRAWN],
  'components/wisp/WispInstructionChip.tsx': [1, STILL_DRAWN],
  'lib/appearance.ts': [1, 'asks whether the browser counts 12 or 24 hours'],
};

const POINT_IN_EVERY_LANGUAGE: Allowed = {
  'components/admin/AiModels.tsx': [4, `two: ${FIELD} and what is stored of it; two (dollarsPerM): ${STILL_DRAWN}`],
  'components/ai/modelPickerFormat.ts': [2, STILL_DRAWN],
  'components/ai/useWispGrantControls.tsx': [1, FIELD],
  'components/billing/invoiceTypes.ts': [1, TAX],
  'components/billing/quotes/QuoteBlockCard.tsx': [2, FIELD],
  'components/billing/quotes/QuoteEditor.tsx': [1, SENT],
  'components/billing/quotes/QuoteLineRows.tsx': [1, `${FIELD}; the folded summary of costs still draws it`],
  'components/billing/quotes/quoteTypes.ts': [1, TAX],
  'components/clientAi/PolicyEditor.tsx': [3, `two: ${FIELD}; one compares what was typed`],
  'components/dashboard/Sparkline.tsx': [4, 'the path of an SVG'],
  'components/integrations/LinkSubscriptionPicker.tsx': [1, FIELD],
  'components/settings/CatalogDistributorDrawer.tsx': [1, SENT],
  'components/settings/CatalogItemEditorDrawer.tsx': [3, `one: ${FIELD}; two: the last saved price, to compare with`],
  'components/settings/OrgAiBudgetSettings.tsx': [1, FIELD],
  'components/settings/PartnerAiBudgetsTab.tsx': [1, FIELD],
  'components/settings/TdSynnexCatalogPanel.tsx': [1, SENT],
  'components/settings/TdSynnexEcExpressPanel.tsx': [2, SENT],
  'components/settings/aiAgents/agentFields.tsx': [1, FIELD],
  'components/settings/aiModels/modelPrices.ts': [1, FIELD],
  'components/settings/slaMinutes.ts': [1, 'reads what was typed'],
  'components/topology/topologyOperationsFormat.ts': [1, STILL_DRAWN],
  'lib/deviceUtils.ts': [2, 'rounds to a number; the device list and card still draw it without a format'],
  'lib/twoDecimals.ts': [1, 'compares what was typed'],
};

/** Each file whose count differs from the list; empty means the guard holds. */
function differences(pattern: RegExp, allowed: Allowed, sources: Iterable<readonly [file: string, source: string]>): string[] {
  const found = new Map<string, number>();
  for (const [file, source] of sources) {
    const count = stripComments(source).match(pattern)?.length ?? 0;
    if (count > 0) found.set(file, count);
  }
  return [...new Set([...found.keys(), ...Object.keys(allowed)])].sort().flatMap((file) => {
    const now = found.get(file) ?? 0;
    const listed = allowed[file]?.[0] ?? 0;
    return now === listed ? [] : [`${file}: ${now} in the file, ${listed} in the list`];
  });
}

const HELP = 'Write a number with lib/i18n/format.ts, a size with formatBytes of lib/utils.ts and a date with lib/dateTimeFormat.ts. '
  + 'Only a value that is not drawn goes into the list of this test, with its reason; one that is gone leaves it.';

describe('numbers and dates follow the language of the person', () => {
  const sources = listSourceFiles()
    .filter((file) => !file.startsWith('testUtils/'))
    .map((file) => [file, readFileSync(join(WEB_SRC, file), 'utf8')] as const);

  it.each([
    ['a formatter without a language', NO_LANGUAGE, BROWSER_LANGUAGE],
    ['.toFixed(', TO_FIXED, POINT_IN_EVERY_LANGUAGE],
  ] as const)('%s is only where the list says', (_what, pattern, allowed) => {
    expect(differences(pattern, allowed, sources), HELP).toEqual([]);
  });

  it.each([
    'n.toLocaleString()', 'new Date(iso)?.toLocaleString( )', 'd.toLocaleDateString([], { timeZone })', 'd.toLocaleTimeString(undefined)',
    'new Intl.NumberFormat().format(n)', 'new Intl.NumberFormat(undefined, { style })', 'total\n  .toLocaleString()',
    "new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })",
  ])('finds %s', (source) => {
    expect(differences(NO_LANGUAGE, {}, [['a.tsx', source]])).toEqual(['a.tsx: 1 in the file, 0 in the list']);
  });

  it.each(['n.toLocaleString(i18n.language)', "n.toLocaleString('en-US')", 'new Intl.NumberFormat(locale)', '// n.toLocaleString()', 'Intl.DateTimeFormat().resolvedOptions().timeZone'])('passes %s', (source) => {
    expect(differences(NO_LANGUAGE, {}, [['a.tsx', source]])).toEqual([]);
  });

  it('reports one more in a listed file, and a place that is gone', () => {
    const allowed: Allowed = { 'a.tsx': [1, FIELD], 'gone.tsx': [1, FIELD] };
    expect(differences(TO_FIXED, allowed, [['a.tsx', '<b>{x.toFixed(1)}%</b>{y.toFixed(2)}']]))
      .toEqual(['a.tsx: 2 in the file, 1 in the list', 'gone.tsx: 0 in the file, 1 in the list']);
  });
});
