import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { MonitorSmartphone } from 'lucide-react';
import { PERMISSION_GRANTS } from '@breeze/shared';
import type { UserPreferences } from '../../stores/auth';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { saveUserPreferences } from '@/lib/userPreferences';
import { errorKindOf, isSessionEnded, throwIfNotOk, type LoadErrorKind } from '../../lib/httpError';
import { readJsonBody } from '@/lib/readJsonBody';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';

/** Mirrors GET /remote/providers — id/name/enabled only, never a template or password. */
type ProviderSummary = { id: string; name: string; enabled: boolean };
type ProviderDirectory = { providers: ProviderSummary[]; defaultProviderId: string | null };

type RemoteToolSettingsProps = {
  preferences?: UserPreferences | null;
  onSaved?: (preferences: UserPreferences) => void;
};

/** Sentinel for "no personal preference — follow the tenant default". */
const USE_DEFAULT = '';

export default function RemoteToolSettings({ preferences, onSaved }: RemoteToolSettingsProps) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  // The chooser is gated on the SAME permission GET /remote/providers requires,
  // so a technician who cannot launch a session is never shown a preference
  // that could not take effect. Deliberately NOT keyed off an empty provider
  // list: "you may not use remote access" and "your tenant has configured no
  // providers" are different states and get different UI below.
  const mayUseRemoteAccess = can(PERMISSION_GRANTS.REMOTE_ACCESS.resource, PERMISSION_GRANTS.REMOTE_ACCESS.action);

  const [directory, setDirectory] = useState<ProviderDirectory | null>(null);
  const [loadFailed, setLoadFailed] = useState<Exclude<LoadErrorKind, 'none'> | null>(null);
  const [selected, setSelected] = useState<string>(preferences?.remoteAccessProviderId ?? USE_DEFAULT);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [success, setSuccess] = useState<string | undefined>();

  useEffect(() => {
    setSelected(preferences?.remoteAccessProviderId ?? USE_DEFAULT);
  }, [preferences?.remoteAccessProviderId]);

  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    try {
      const res = throwIfNotOk(await fetchWithAuth('/remote/providers'));
      const body = await readJsonBody<ProviderDirectory>(res);
      if (!Array.isArray(body.providers)) throw new Error('no list of providers');
      if (read !== readRef.current) return;
      setDirectory(body);
      setLoadFailed(null);
    } catch (err) {
      // A failed load must not silently render as "no tools configured" —
      // that reads as a tenant misconfiguration rather than a fetch problem.
      if (read === readRef.current) setLoadFailed(isSessionEnded(err) ? null : errorKindOf(err));
    }
  }, []);
  useEffect(() => {
    if (!mayUseRemoteAccess) return;
    void load();
    return () => { readRef.current += 1; };
  }, [mayUseRemoteAccess, load]);

  const handleChange = useCallback(async (value: string) => {
    const previous = selected;
    setSelected(value);
    setError(undefined);
    setSuccess(undefined);
    try {
      setIsSaving(true);
      // The empty string is sent as such: `undefined` is dropped from the body,
      // and the stored tool would stay in use. The server reads '' as "none".
      const saved = await saveUserPreferences(
        { remoteAccessProviderId: value },
        t('remoteToolSettings.saveFailed'),
      );
      onSaved?.(saved);
      setSuccess(t('remoteToolSettings.saved'));
      setTimeout(() => setSuccess(undefined), 4000);
    } catch (err) {
      setSelected(previous);
      setError(err instanceof Error ? err.message : t('remoteToolSettings.saveFailed'));
    } finally {
      setIsSaving(false);
    }
  }, [onSaved, selected, t]);

  if (!mayUseRemoteAccess) return null;

  const enabled = (directory?.providers ?? []).filter((p) => p.enabled);
  const defaultName = directory?.defaultProviderId
    ? directory.providers.find((p) => p.id === directory.defaultProviderId)?.name
    : undefined;
  const defaultLabel = defaultName
    ? t('remoteToolSettings.useDefaultNamed', { name: defaultName })
    : t('remoteToolSettings.useDefault');

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="remote-tool-settings">
      <div className="flex items-center gap-2">
        <MonitorSmartphone className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-lg font-semibold">{t('remoteToolSettings.title')}</h2>
      </div>
      <p className="text-sm text-muted-foreground mt-1 mb-4">
        {t('remoteToolSettings.description')}
      </p>

      <StateRegion label={t('remoteToolSettings.title')}>
      {loadFailed === 'denied' ? (
        // No Retry, which cannot help, and no word about a permission: a missing second factor is refused as well.
        <p className="text-xs text-destructive" role="alert" data-testid="remote-tool-load-denied">{t('remoteToolSettings.loadFailed')}</p>
      ) : loadFailed ? (
        <ReadFailed
          message={t('remoteToolSettings.loadFailed')}
          onRetry={load}
          testId="remote-tool-load-error"
          retryTestId="remote-tool-load-retry"
        />
      ) : !directory ? (
        <p className="text-sm text-muted-foreground">{t('common:states.loading')}</p>
      ) : enabled.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('remoteToolSettings.noneConfigured')}
        </p>
      ) : (
        <>
          <label htmlFor="remote-tool-preference" className="sr-only">{t('remoteToolSettings.title')}</label>
          {/* The title is not on the field: a screen reader would read the chosen name twice. */}
          <span className="inline-block max-w-full" title={selected === USE_DEFAULT ? defaultLabel : enabled.find((p) => p.id === selected)?.name}>
            <select
              id="remote-tool-preference"
              className="max-w-full rounded-md border bg-background px-3 py-1.5 text-sm"
              value={selected}
              disabled={isSaving}
              onChange={(e) => void handleChange(e.target.value)}
            >
              <option value={USE_DEFAULT}>
                {defaultLabel}
              </option>
              {enabled.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </span>
          {/* A preference naming a provider that is no longer enabled would
              otherwise vanish from the select with no explanation. */}
          {selected !== USE_DEFAULT && !enabled.some((p) => p.id === selected) && (
            <p className="text-sm text-muted-foreground mt-2">
              {t('remoteToolSettings.savedToolGone')}
            </p>
          )}
        </>
      )}
      </StateRegion>

      {success && (
        <div className="mt-3 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-600">
          {success}
        </div>
      )}
      {error && (
        <div className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
    </div>
  );
}
