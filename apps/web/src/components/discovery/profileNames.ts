import type { TFunction } from 'i18next';

/** Whether the names of the organization's profiles are here: "unknown" is said only of a list that was read. */
export type ProfileNamesState = 'loading' | 'known' | 'failed';

/** What to call a profile whose id has no name. */
export function missingProfileName(state: ProfileNamesState, t: TFunction): string {
  if (state === 'loading') return t('common:states.loading');
  return state === 'failed' ? t('discovery:discoveryJobList.profileNameUnavailable') : t('discovery:discoveryJobList.unknownProfile');
}
