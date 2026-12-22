import { listPreferencesSchema, type ListPreferences } from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';
import { i18n } from './i18n';
import { runAction } from './runAction';

/**
 * Persist one list's display preferences on the server. Throws ActionError on
 * failure; pass `quiet` to skip the error toast (the caller already toasted).
 */
export async function saveListPreferences(
  listId: string,
  prefs: ListPreferences,
  opts?: { quiet?: boolean },
): Promise<ListPreferences> {
  const body = await runAction<{ data?: unknown }>({
    request: () =>
      fetchWithAuth(`/users/me/preferences/lists/${encodeURIComponent(listId)}`, {
        method: 'PATCH',
        body: JSON.stringify(prefs),
      }),
    errorFallback: i18n.t('common:list.preferences.saveFailed'),
    suppressErrorToast: opts?.quiet ? () => true : undefined,
  });
  const parsed = listPreferencesSchema.safeParse(body?.data);
  return parsed.success ? parsed.data : prefs;
}
