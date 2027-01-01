/** What Keep removing answered, for the inventory's action and for the removal dialog's checkbox. */
import type { KeepRemovingResult, SoftwareRemovalTitleSummary } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { DEFAULT_ALLOWLIST, DEFAULT_BLOCKLIST, namedDefaultLists, softwarePolicyDisplayName } from '../softwarePolicyName';
import { noteDefaultListWrite } from '../titles/defaultListNotes';

/** "Keep removing: on" for a title that keeps removing, on which default lists, and what keeps it from removing now. */
export function keepRemovingState(summary: SoftwareRemovalTitleSummary): string {
  // An older API sends none of these fields.
  const named = namedDefaultLists(summary.keepRemovingLists);
  if (summary.keepRemovingInactive) {
    return i18n.t('policies:software.titleRemoval.keepRemovingInactive', { count: named.count, lists: named.lists });
  }
  const count = summary.keepRemovingGaveUp ?? 0;
  const state =
    summary.keepRemovingEnforced === false
      ? i18n.t('policies:software.titleRemoval.keepRemovingNotEnforced')
      : count > 0
        ? i18n.t('policies:software.titleRemoval.keepRemovingGaveUp', { count, formatted: formatNumber(count) })
        : i18n.t('policies:software.titleRemoval.keepRemovingOn');
  return `${state} · ${named.lists}`;
}

/**
 * What a list that uninstalls everything it denies covers beside the chosen
 * titles. `after`: keep removing was turned off, and the list goes on.
 */
export function autoUninstallNote(stored: readonly string[] | undefined, after = false): string {
  const { lists } = namedDefaultLists(stored);
  const note = after
    ? i18n.t('policies:software.titleRemoval.autoUninstallStillOn', { lists })
    : i18n.t('policies:software.titleRemoval.autoUninstallAlreadyOn', { lists });
  return stored?.includes(DEFAULT_ALLOWLIST)
    ? `${note} ${i18n.t('policies:software.titleRemoval.autoUninstallUnlisted', { policy: softwarePolicyDisplayName(DEFAULT_ALLOWLIST) })}`
    : note;
}

/**
 * False for a saved write whose answer is no object: a page of a gateway, or nothing. It is toasted here as saved, without
 * what changed. A field that is absent from an answer that can be read is another matter (namedDefaultLists).
 */
export function answerToldOrToasted(result: unknown): boolean {
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) return true;
  showToast({ type: 'success', message: i18n.t('policies:software.softwareInventory.bulk.savedNoSummary') });
  return false;
}

/** Toasts that Keep removing is on for `names`, and everything that keeps it from removing anything yet. */
export function showKeepRemovingOn(names: readonly string[], result: KeepRemovingResult | null | undefined): void {
  if (!answerToldOrToasted(result)) return;
  const message =
    names.length === 1
      ? i18n.t('policies:software.titleRemoval.keepOnOne', { name: names[0]! })
      : i18n.t('policies:software.titleRemoval.keepOnMany', { formatted: formatNumber(names.length) });
  const inactive = result?.defaultBlocklistInactive === true;
  const restarted = result?.devicesRestarted ?? 0;
  const { count, lists } = namedDefaultLists(result?.lists);
  const details = [i18n.t('policies:software.titleRemoval.onLists', { count, lists })];
  if (result?.enforcementTurnedOn) details.push(i18n.t('policies:software.titleRemoval.enforcementTurnedOn', { lists }));
  // A list that is not active uninstalls nothing, whatever its options say.
  if (result?.autoUninstallAlreadyOn && !inactive) details.push(autoUninstallNote(result.lists));
  if (restarted > 0) details.push(i18n.t('policies:software.titleRemoval.givenUpRestarted', { count: restarted }));
  if (inactive) details.push(i18n.t('policies:software.titleRemoval.listInactive', { lists }));
  // The server's own words: the change is saved and applies on the next scheduled pass.
  if (result?.warning) details.push(result.warning);
  const type = inactive || result?.warning ? 'warning' : 'success';
  showToast({ type, message, detail: details.join(' ') });
  noteDefaultListWrite(DEFAULT_BLOCKLIST, result);
}
