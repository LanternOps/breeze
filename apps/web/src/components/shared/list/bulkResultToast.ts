/**
 * One toast for the answer of a bulk endpoint (`POST /<resource>/bulk`, contract
 * C1 of docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md):
 * success when nothing was skipped or failed, a warning that lists each skip
 * reason and the failures otherwise, and "nothing changed" when every item was
 * already as asked.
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
}

export interface BulkResultMessage {
  type: 'success' | 'warning' | 'info';
  message: string;
  /** One line per skip reason, then the failures and the unchanged items. */
  details: string[];
}

/** `labels` names each skip code in the page's own words. */
export function bulkResultMessage<Code extends string>(
  result: BulkResultCounts<Code>,
  labels: Record<Code, string>,
): BulkResultMessage {
  const details: string[] = [];
  let reasonCount = 0;
  for (const code of Object.keys(labels) as Code[]) {
    const count = result.skippedReasons[code] ?? 0;
    if (count <= 0) continue;
    reasonCount += count;
    details.push(
      i18n.t('common:list.bulkResult.skippedReason', { count, reason: labels[code], formatted: formatNumber(count) }),
    );
  }
  // Skipped items the result gives no known reason for are still counted.
  const unexplained = result.skipped - reasonCount;
  if (unexplained > 0) {
    details.push(i18n.t('common:list.bulkResult.skipped', { count: unexplained, formatted: formatNumber(unexplained) }));
  }
  if (result.failed > 0) {
    details.push(i18n.t('common:list.bulkResult.failed', { count: result.failed, formatted: formatNumber(result.failed) }));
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
      message: i18n.t('common:list.bulkResult.partial', {
        changed: formatNumber(result.succeeded),
        total: formatNumber(result.total),
      }),
      details,
    };
  }
  return {
    type: 'success',
    message: i18n.t('common:list.bulkResult.succeeded', {
      count: result.succeeded,
      formatted: formatNumber(result.succeeded),
    }),
    details,
  };
}

/** Shows `bulkResultMessage` as one toast, the details as its second line. */
export function showBulkResult<Code extends string>(result: BulkResultCounts<Code>, labels: Record<Code, string>): void {
  const { type, message, details } = bulkResultMessage(result, labels);
  showToast(details.length > 0 ? { type, message, detail: details.join(' · ') } : { type, message });
}
