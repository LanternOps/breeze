/**
 * What a write to one of the organization's default lists did besides the entry
 * itself, for Approve, Deny and Keep removing: one set of words, because the
 * server answers all three with the same two fields.
 */
import { i18n } from '../../../lib/i18n';
import { showToast } from '../../shared/Toast';
import { competitorList, type SoftwarePolicyCompetitor } from '../softwarePolicyCompetitors';
import { softwarePolicyDisplayName } from '../softwarePolicyName';

export interface DefaultListWriteNotes {
  /** The policies the default list now takes precedence over. */
  overrides?: SoftwarePolicyCompetitor[];
  /** Whether the organization's default configuration policy could be linked to the list, and why not. */
  defaultConfigPolicyLink?: { linked: boolean; error?: string };
}

/** Warns of the policies the list overrides and of a list that was not linked. The entry is saved either way. */
export function noteDefaultListWrite(
  policy: 'Default Allowlist' | 'Default Blocklist',
  result: DefaultListWriteNotes | null | undefined,
): void {
  const name = softwarePolicyDisplayName(policy);
  if (result?.overrides && result.overrides.length > 0) {
    showToast({
      type: 'warning',
      message: i18n.t('policies:software.softwareInventory.nowOverridesPolicies', {
        policy: name,
        names: competitorList(result.overrides),
      }),
    });
  }
  const link = result?.defaultConfigPolicyLink;
  if (link && link.linked === false) {
    showToast({
      type: 'warning',
      message: i18n.t('policies:software.softwareInventory.defaultListNotLinked', { policy: name, reason: link.error ?? '' }),
    });
  }
}
