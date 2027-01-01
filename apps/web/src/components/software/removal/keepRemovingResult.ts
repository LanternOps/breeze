/** What Keep removing answered, for the inventory's action and for the removal dialog's checkbox. */
import type { KeepRemovingResult, SoftwareRemovalTitleSummary } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { DEFAULT_BLOCKLIST } from '../softwarePolicyName';
import { noteDefaultListWrite } from '../titles/defaultListNotes';

/** "Keep removing: on" for a title that keeps removing, and what keeps it from removing now. */
export function keepRemovingState(summary: SoftwareRemovalTitleSummary): string {
  // An older API sends none of these fields.
  if (summary.keepRemovingInactive) return i18n.t('policies:software.titleRemoval.keepRemovingInactive');
  if (summary.keepRemovingEnforced === false) return i18n.t('policies:software.titleRemoval.keepRemovingNotEnforced');
  const count = summary.keepRemovingGaveUp ?? 0;
  return count > 0
    ? i18n.t('policies:software.titleRemoval.keepRemovingGaveUp', { count, formatted: formatNumber(count) })
    : i18n.t('policies:software.titleRemoval.keepRemovingOn');
}

/** Toasts that Keep removing is on for `names`, and everything that keeps it from removing anything yet. */
export function showKeepRemovingOn(names: readonly string[], result: KeepRemovingResult | null | undefined): void {
  const message =
    names.length === 1
      ? i18n.t('policies:software.titleRemoval.keepOnOne', { name: names[0]! })
      : i18n.t('policies:software.titleRemoval.keepOnMany', { formatted: formatNumber(names.length) });
  const inactive = result?.defaultBlocklistInactive === true;
  const restarted = result?.devicesRestarted ?? 0;
  const details: string[] = [];
  if (result?.enforcementTurnedOn) details.push(i18n.t('policies:software.titleRemoval.enforcementTurnedOn'));
  // A list that is not active uninstalls nothing, whatever its options say.
  if (result?.autoUninstallAlreadyOn && !inactive) details.push(i18n.t('policies:software.titleRemoval.autoUninstallAlreadyOn'));
  if (restarted > 0) details.push(i18n.t('policies:software.titleRemoval.givenUpRestarted', { count: restarted }));
  if (inactive) details.push(i18n.t('policies:software.titleRemoval.listInactive'));
  // The server's own words: the change is saved and applies on the next scheduled pass.
  if (result?.warning) details.push(result.warning);
  const type = inactive || result?.warning ? 'warning' : 'success';
  showToast(details.length > 0 ? { type, message, detail: details.join(' ') } : { type, message });
  noteDefaultListWrite(DEFAULT_BLOCKLIST, result);
}
