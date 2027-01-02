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
import { namedLines, stillSelected } from './refusedRows';
import type { RowTicks } from './types';

/**
 * The counts of a bulk result, as contract C1 of the multi-select plan defines
 * them (not the vulnerabilities `BulkActionResult`, which has another shape).
 */
export interface BulkResultCounts<Code extends string, Id = string> {
  total: number;
  succeeded: number;
  unchanged: number;
  skipped: number;
  failed: number;
  skippedReasons: Partial<Record<Code, number>>;
  /** One entry per item, when the answer carries them: used to name the skipped ones. */
  results?: ReadonlyArray<{ id: Id; outcome: string; code?: Code }>;
}

/** What the request did to each item, for the words of the toast; without it, "changed". */
export type BulkResultAction = 'deleted' | 'enabled' | 'disabled' | 'moved';

export interface BulkResultWords<Id = string> {
  action?: BulkResultAction;
  /** The item's name as the list showed it, or undefined when the page does not know it. */
  nameOf?(id: Id): string | undefined;
}

/** What becomes of the ticks the request was sent for. Without `finish` they are left alone. */
export interface BulkResultTicks<Code extends string, Id = string> {
  /** Codes no second try changes (the item is gone, no right for it): named, and the tick goes. */
  final?: readonly Code[];
  /** Takes the ticks of `settled` and says how many of `refused` are ticked still (`RowTicks.finish`). */
  finish?(settled: Id[], refused: Id[]): number;
}

export interface BulkResultMessage {
  type: 'success' | 'warning' | 'info';
  message: string;
  /** One line per skip reason, then the failures and the unchanged items. */
  details: string[];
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
export function bulkResultMessage<Code extends string, Id = string>(
  result: BulkResultCounts<Code, Id>,
  labels: Record<Code, string>,
  words: BulkResultWords<Id> = {},
): BulkResultMessage {
  const namesOf = (matches: (item: { outcome: string; code?: Code }) => boolean): string[] =>
    (result.results ?? []).filter(matches).flatMap((item) => words.nameOf?.(item.id) ?? []);
  const refused: { line: string; names: string[]; total: number }[] = [];
  let reasonCount = 0;
  for (const code of Object.keys(labels) as Code[]) {
    const count = result.skippedReasons[code] ?? 0;
    if (count <= 0) continue;
    reasonCount += count;
    refused.push({
      line: i18n.t('common:list.bulkResult.skippedReason', { count, reason: labels[code], formatted: formatNumber(count) }),
      names: namesOf((item) => item.outcome === 'skipped' && item.code === code),
      total: count,
    });
  }
  // Skipped items the result gives no known reason for are still counted.
  const unexplained = result.skipped - reasonCount;
  if (unexplained > 0) {
    refused.push({
      line: i18n.t('common:list.bulkResult.skipped', { count: unexplained, formatted: formatNumber(unexplained) }),
      names: namesOf((item) => item.outcome === 'skipped' && !(item.code && item.code in labels)),
      total: unexplained,
    });
  }
  if (result.failed > 0) {
    refused.push({
      line: i18n.t('common:list.bulkResult.failed', { count: result.failed, formatted: formatNumber(result.failed) }),
      names: namesOf((item) => item.outcome === 'failed'),
      total: result.failed,
    });
  }
  const details = namedLines(refused);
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

/** `finish` for the ticked rows an action was run on, whose ids are the items' ids. */
export const finishIds = (ticks: Pick<RowTicks<unknown>, 'finish'> | undefined): BulkResultTicks<string>['finish'] =>
  ticks && ((settled, refused) => ticks.finish({ rowIds: settled }, refused));

/** Lets the done items go from the selection. Says how many of the refused are ticked still, or null for nothing to say. */
export function finishTicks<Code extends string, Id = string>(
  result: Pick<BulkResultCounts<Code, Id>, 'skipped' | 'failed' | 'results'>,
  { final = [], finish }: BulkResultTicks<Code, Id>,
): string | null {
  if (!finish) return null;
  const settled: Id[] = [];
  const refused: Id[] = [];
  for (const { id, outcome, code } of result.results ?? []) {
    const again = (outcome === 'skipped' || outcome === 'failed') && !(code && final.includes(code));
    (again ? refused : settled).push(id);
  }
  return stillSelected(finish(settled, refused), result.skipped + result.failed);
}

/** Shows `bulkResultMessage` as one toast, the details as its second line. */
export function showBulkResult<Code extends string, Id = string>(
  result: BulkResultCounts<Code, Id>,
  labels: Record<Code, string>,
  words: BulkResultWords<Id> & BulkResultTicks<Code, Id> = {},
): void {
  const { type, message, details } = bulkResultMessage(result, labels, words);
  const ticked = finishTicks(result, words);
  const lines = ticked ? [...details, ticked] : details;
  showToast(lines.length > 0 ? { type, message, detail: lines.join(' · ') } : { type, message });
}
