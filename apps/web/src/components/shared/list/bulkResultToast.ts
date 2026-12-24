/**
 * One toast for the answer of a bulk endpoint (`POST /<resource>/bulk`, contract
 * C1 of docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md):
 * success when nothing was skipped or failed, a warning that lists each skip
 * reason and the failures otherwise, and "nothing changed" when every item was
 * already as asked. `words` names what was done and the items left out.
 */
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../Toast';

/**
 * The counts of a bulk result, as contract C1 of the multi-select plan defines
 * them (not the vulnerabilities `BulkActionResult`, which has another shape).
 */
export interface BulkResultCounts<Code extends string> {
  total: number;
  succeeded: number;
  unchanged: number;
  skipped: number;
  failed: number;
  skippedReasons: Partial<Record<Code, number>>;
  /** One entry per item, when the answer carries them: used to name the skipped ones. */
  results?: ReadonlyArray<{ id: unknown; outcome: string; code?: Code }>;
}

/** What the request did to each item, for the words of the toast; without it, "changed". */
export type BulkResultAction = 'deleted' | 'enabled' | 'disabled' | 'moved';

export interface BulkResultWords {
  action?: BulkResultAction;
  /** The item's name as the list showed it, or undefined when the page does not know it. */
  nameOf?(id: string): string | undefined;
}

export interface BulkResultMessage {
  type: 'success' | 'warning' | 'info';
  message: string;
  /** One line per skip reason, then the failures and the unchanged items. */
  details: string[];
}

/** How many skipped items are named before only their number is given. */
const NAMED_MAX = 3;

/** `line` with the names of these items in brackets, the first few and then how many more. */
function withNames(line: string, names: string[], total: number): string {
  if (names.length === 0) return line;
  const shown = names.slice(0, NAMED_MAX);
  const joined = shown.join(', ');
  const more = total - shown.length;
  const all = more > 0 ? i18n.t('common:list.bulkResult.namesMore', { names: joined, more: formatNumber(more) }) : joined;
  return `${line} (${all})`;
}

function doneMessage(action: BulkResultAction | undefined, count: number): string {
  const args = { count, formatted: formatNumber(count) };
  switch (action) {
    case 'deleted': return i18n.t('common:list.bulkResult.done.deleted', args);
    case 'enabled': return i18n.t('common:list.bulkResult.done.enabled', args);
    case 'disabled': return i18n.t('common:list.bulkResult.done.disabled', args);
    case 'moved': return i18n.t('common:list.bulkResult.done.moved', args);
    default: return i18n.t('common:list.bulkResult.succeeded', args);
  }
}

function partialMessage(action: BulkResultAction | undefined, succeeded: number, all: number): string {
  const args = { changed: formatNumber(succeeded), total: formatNumber(all) };
  switch (action) {
    case 'deleted': return i18n.t('common:list.bulkResult.partialDone.deleted', args);
    case 'enabled': return i18n.t('common:list.bulkResult.partialDone.enabled', args);
    case 'disabled': return i18n.t('common:list.bulkResult.partialDone.disabled', args);
    case 'moved': return i18n.t('common:list.bulkResult.partialDone.moved', args);
    default: return i18n.t('common:list.bulkResult.partial', args);
  }
}

/** `labels` names each skip code in the page's own words. */
export function bulkResultMessage<Code extends string>(
  result: BulkResultCounts<Code>,
  labels: Record<Code, string>,
  words: BulkResultWords = {},
): BulkResultMessage {
  const namesOf = (matches: (item: { outcome: string; code?: Code }) => boolean): string[] =>
    (result.results ?? []).filter(matches).flatMap((item) => words.nameOf?.(String(item.id)) ?? []);
  const details: string[] = [];
  let reasonCount = 0;
  for (const code of Object.keys(labels) as Code[]) {
    const count = result.skippedReasons[code] ?? 0;
    if (count <= 0) continue;
    reasonCount += count;
    details.push(
      withNames(
        i18n.t('common:list.bulkResult.skippedReason', { count, reason: labels[code], formatted: formatNumber(count) }),
        namesOf((item) => item.outcome === 'skipped' && item.code === code),
        count,
      ),
    );
  }
  // Skipped items the result gives no known reason for are still counted.
  const unexplained = result.skipped - reasonCount;
  if (unexplained > 0) {
    details.push(
      withNames(
        i18n.t('common:list.bulkResult.skipped', { count: unexplained, formatted: formatNumber(unexplained) }),
        namesOf((item) => item.outcome === 'skipped' && !(item.code && item.code in labels)),
        unexplained,
      ),
    );
  }
  if (result.failed > 0) {
    details.push(
      withNames(
        i18n.t('common:list.bulkResult.failed', { count: result.failed, formatted: formatNumber(result.failed) }),
        namesOf((item) => item.outcome === 'failed'),
        result.failed,
      ),
    );
  }
  const problems = result.skipped > 0 || result.failed > 0;
  if (!problems && result.succeeded === 0 && result.unchanged > 0) {
    return { type: 'info', message: i18n.t('common:list.bulkResult.nothingChanged'), details: [] };
  }
  if (result.unchanged > 0) {
    details.push(
      i18n.t('common:list.bulkResult.unchanged', { count: result.unchanged, formatted: formatNumber(result.unchanged) }),
    );
  }
  if (problems) {
    return {
      type: 'warning',
      message: partialMessage(words.action, result.succeeded, result.total),
      details,
    };
  }
  return {
    type: 'success',
    message: doneMessage(words.action, result.succeeded),
    details,
  };
}

/** Shows `bulkResultMessage` as one toast, the details as its second line. */
export function showBulkResult<Code extends string>(
  result: BulkResultCounts<Code>,
  labels: Record<Code, string>,
  words?: BulkResultWords,
): void {
  const { type, message, details } = bulkResultMessage(result, labels, words);
  showToast(details.length > 0 ? { type, message, detail: details.join(' · ') } : { type, message });
}
