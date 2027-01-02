// The words of the combined threat list. Product names are the same in every
// language, so they are constants; everything else is in `threatFilters.json`,
// except the severities, categories and stored words that `securityLabels.ts` has.
import {
  FINDING_STATUS_TO_STATE, type FINDING_ACTION_BLOCKS, type FindingActionFailure, type FindingSeverity, type FindingSource, type FindingState,
} from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { severityLabel, threatCategoryLabel, threatStatusLabel } from '../securityLabels';

/** The `t` of any namespace: every key here names its own. */
export type FindingTranslate = (key: string, options?: Record<string, unknown>) => string;

/**
 * What the list can be asked for by source, in the order it is offered; the last
 * ones are the providers of the EDR framework (`EDR_PROVIDER_KEYS` in the API).
 */
export const FINDING_SOURCES = ['breeze', 'sentinelone', 'huntress', 'bitdefender', 'emsisoft'] as const satisfies readonly FindingSource[];

const SOURCE_NAMES: Readonly<Record<string, string>> = {
  breeze: 'Breeze',
  sentinelone: 'SentinelOne',
  huntress: 'Huntress',
  bitdefender: 'Bitdefender GravityZone',
  emsisoft: 'Emsisoft',
} satisfies Record<(typeof FINDING_SOURCES)[number], string>;

/** Whether this web has a name for the source. */
export const isKnownFindingSource = (source: unknown): source is FindingSource => FINDING_SOURCES.some((known) => known === source);

/** The name a person knows the source by; a source this web does not know yet, as it came. */
export const findingSourceLabel = (source: FindingSource): string =>
  Object.hasOwn(SOURCE_NAMES, source) ? SOURCE_NAMES[source]! : source;

export const findingStateLabel = (state: FindingState, t: FindingTranslate): string =>
  t(/* i18n-dynamic */ `threatFilters:states.${state}`);

/** `securityLabels.ts` names its keys without their namespace. */
const inSecurity = (t: FindingTranslate) => (key: string): string => t(/* i18n-dynamic */ `security:${key}`);

export const findingSeverityLabel = (severity: FindingSeverity, t: FindingTranslate): string => severityLabel(severity, inSecurity(t));

/** The category of a row. A provider can send any, which is shown as it came. */
export const findingCategoryLabel = (category: string, t: FindingTranslate): string => threatCategoryLabel(category, inSecurity(t));

/** Stored words that no other security page shows. */
const OWN_STATUS_WORDS: readonly string[] = ['detected', 'failed', 'closed'];

/** Every stored word that Breeze knows, over all kinds: those of 'open' first. A vendor can have others. */
export const FINDING_STATUS_WORDS: readonly string[] = [
  ...new Set(['detected', 'failed', 'active', 'open', 'unknown', ...Object.values(FINDING_STATUS_TO_STATE).flatMap((words) => Object.keys(words))]),
];

/** The source's own word for how a finding stands; `allowed`, a file that was put back, reads "Restored". */
export const findingStatusLabel = (status: string, t: FindingTranslate): string =>
  OWN_STATUS_WORDS.includes(status) ? t(/* i18n-dynamic */ `threatFilters:statuses.${status}`) : threatStatusLabel(status, inSecurity(t));

/** Why an action that the source has cannot run on this row now. */
export const findingBlockReason = (block: (typeof FINDING_ACTION_BLOCKS)[number], source: FindingSource, t: FindingTranslate): string =>
  t(/* i18n-dynamic */ `threatFilters:blocks.${block}`, { source: findingSourceLabel(source) });

/** Which action failed at the last try, and when. */
export const findingFailureLabel = ({ action, at }: FindingActionFailure, t: FindingTranslate): string =>
  t('threatFilters:lastFailure', { action: t(/* i18n-dynamic */ `security:threatActionDialog.${action}.label`), when: formatDateTime(at) });
