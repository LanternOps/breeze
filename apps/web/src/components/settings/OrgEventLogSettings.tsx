import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Database, Save, Key, Link, ScrollText, Info } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { extractApiError } from '@/lib/apiError';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { useStableT } from '@/lib/i18n/useStableT';
import { useReportDirty } from './useReportDirty';
import { MASKED_SECRET, isMaskedSecret } from '@/lib/redactedSecret';
import PermissionFieldset from './PermissionFieldset';

type LogForwardingData = {
  enabled: boolean;
  elasticsearchUrl: string;
  elasticsearchApiKey?: string;
  elasticsearchUsername?: string;
  elasticsearchPassword?: string;
  indexPrefix: string;
};

type AuthMethod = 'apiKey' | 'basic';

type OrgEventLogSettingsProps = {
  /** The org being edited — the settings page's, never the header switcher's. */
  orgId: string;
  onDirty?: (dirty?: boolean) => void;
  /** Fired as a save starts: an edit made after it is not part of that save. */
  onSaving?: () => void;
  /** Fired after log forwarding saved through its own route. */
  onSaved?: () => void;
  locked?: string[];
  /** False for a person who may only look: the fields are locked, Retry is not. */
  allowed?: boolean;
};

export default function OrgEventLogSettings({ orgId, onDirty, onSaving, onSaved, locked, allowed = true }: OrgEventLogSettingsProps) {
  const { t } = useTranslation('settings');
  // Effects use the stable translator so a locale change does not re-run them
  // (#3632); JSX keeps the plain `t` so rendered text still re-translates.
  const stableT = useStableT(t);
  const isLocked = (field: string) => locked?.includes(`eventLogs.${field}`) ?? false;
  const allFieldsLocked = ['enabled', 'elasticsearchUrl', 'elasticsearchApiKey', 'elasticsearchUsername', 'elasticsearchPassword', 'indexPrefix'].every(f => isLocked(f));

  const [enabled, setEnabled] = useState(false);
  const [elasticsearchUrl, setElasticsearchUrl] = useState('');
  const [authMethod, setAuthMethod] = useState<AuthMethod>('apiKey');
  const [elasticsearchApiKey, setElasticsearchApiKey] = useState('');
  const [elasticsearchUsername, setElasticsearchUsername] = useState('');
  const [elasticsearchPassword, setElasticsearchPassword] = useState('');
  // The API never returns a saved credential, only the masked marker. The
  // fields stay empty with a "saved" placeholder; leaving one blank sends the
  // marker back so the saved value is kept, and typing replaces it.
  const [hasSavedApiKey, setHasSavedApiKey] = useState(false);
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [indexPrefix, setIndexPrefix] = useState('breeze-logs');

  // The readable fields as loaded or saved, in the order of `formState`.
  const [storedForm, setStoredForm] = useState('');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  // Set while the stored settings were not read. No form then: the PATCH writes
  // the whole set-up, so Save over unread values would switch forwarding off.
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const formState = JSON.stringify([enabled, elasticsearchUrl, indexPrefix, authMethod, elasticsearchUsername]);
  useReportDirty(
    !loading && loadError === null
      && (formState !== storedForm || elasticsearchApiKey !== '' || elasticsearchPassword !== ''),
    onDirty,
  );

  const load = useCallback(async () => {
    // An answer for the organization shown before must not fill this form.
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setLoadError(null);
      setError(undefined);
      const response = await fetchWithAuth(`/agents/org/${orgId}/settings/log-forwarding`);
      if (seq !== loadSeq.current) return;
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      const data = await response.json().catch(() => null);
      if (seq !== loadSeq.current) return;
      if (!response.ok) throw new Error(extractApiError(data, stableT('orgEventLogSettings.errors.load')));
      if (!data?.settings) throw new Error(stableT('orgEventLogSettings.errors.load'));
      const lf = data.settings.logForwarding as LogForwardingData | undefined;
      const url = lf?.elasticsearchUrl || '';
      const prefix = lf?.indexPrefix || 'breeze-logs';
      const username = lf?.elasticsearchUsername || '';
      const method: AuthMethod = username ? 'basic' : 'apiKey';
      setStoredForm(JSON.stringify([lf?.enabled ?? false, url, prefix, method, username]));
      setEnabled(lf?.enabled ?? false);
      setElasticsearchUrl(url);
      setIndexPrefix(prefix);
      setHasSavedApiKey(isMaskedSecret(lf?.elasticsearchApiKey));
      setHasSavedPassword(isMaskedSecret(lf?.elasticsearchPassword));
      setElasticsearchApiKey('');
      setElasticsearchPassword('');
      setElasticsearchUsername(username);
      setAuthMethod(method);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(err instanceof Error ? err.message : stableT('orgEventLogSettings.errors.load'));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [orgId, stableT]);

  useEffect(() => {
    void load();
    return () => { loadSeq.current++; };
  }, [load]);

  const markDirty = () => {
    onDirty?.();
  };

  const handleSave = async () => {
    setSaving(true);
    onSaving?.();
    setError(undefined);

    try {
      const body: Record<string, unknown> = {
        enabled,
        elasticsearchUrl,
        indexPrefix,
      };

      if (authMethod === 'apiKey') {
        body.elasticsearchApiKey = elasticsearchApiKey || (hasSavedApiKey ? MASKED_SECRET : '');
      } else {
        body.elasticsearchUsername = elasticsearchUsername;
        body.elasticsearchPassword = elasticsearchPassword || (hasSavedPassword ? MASKED_SECRET : '');
      }

      const response = await fetchWithAuth(`/agents/org/${orgId}/settings/log-forwarding`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(extractApiError(data, t('orgEventLogSettings.errors.saveForwarding')));
      }

      setStoredForm(formState);
      const saved = await response.json().catch(() => ({}));
      const savedForwarding = saved?.settings?.logForwarding as LogForwardingData | undefined;
      if (savedForwarding) {
        setHasSavedApiKey(isMaskedSecret(savedForwarding.elasticsearchApiKey));
        setHasSavedPassword(isMaskedSecret(savedForwarding.elasticsearchPassword));
        // Clears what was sent; a value typed while the save ran stays.
        setElasticsearchApiKey(current => (current === elasticsearchApiKey ? '' : current));
        setElasticsearchPassword(current => (current === elasticsearchPassword ? '' : current));
      }

      showToast({ message: t('orgEventLogSettings.toasts.saved'), type: 'success' });
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('orgEventLogSettings.errors.save'));
    } finally {
      setSaving(false);
    }
  };

  if (loading || loadError !== null) {
    return (
      <StateRegion key="region" label={t('orgEventLogSettings.title')}>
        {loading ? (
          <div className="flex items-center justify-center py-12" data-state-loading="">
            <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          </div>
        ) : (
          <ErrorState
            title={t('orgEventLogSettings.errors.loadForwarding')}
            message={loadError ?? undefined}
            onRetry={() => void load()}
            testId="org-log-forwarding-load-error"
          />
        )}
      </StateRegion>
    );
  }

  return (
    <StateRegion key="region" label={t('orgEventLogSettings.title')} className="space-y-6">
    <PermissionFieldset allowed={allowed} className="space-y-6">
      {/* Log Forwarding Section */}
      <section className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Database className="h-5 w-5" />
              <h2 className="text-lg font-semibold">{t('orgEventLogSettings.title')}</h2>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('orgEventLogSettings.description')}
            </p>
          </div>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || allFieldsLocked}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            {saving ? t('common:states.saving') : t('orgEventLogSettings.save')}
          </button>
        </div>

        {error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        ) : null}

        {/* Enable toggle */}
        <label className={`flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm ${isLocked('enabled') ? 'opacity-60' : ''}`}>
          <div>
            <p className="font-medium">{t('orgEventLogSettings.enable.title')}</p>
            <p className="text-xs text-muted-foreground">
              {t('orgEventLogSettings.enable.description')}
            </p>
            {isLocked('enabled') && (
              <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
            )}
          </div>
          <input
            type="checkbox"
            checked={enabled}
            disabled={isLocked('enabled')}
            onChange={event => {
              setEnabled(event.target.checked);
              markDirty();
            }}
            className="h-4 w-4"
          />
        </label>

        {/* Connection fields — only shown when enabled */}
        {enabled ? (
          <div className="space-y-4">
            <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Link className="h-4 w-4" />
                {t('orgEventLogSettings.connection.title')}
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t('orgEventLogSettings.connection.endpointUrl')}</label>
                <input
                  type="text"
                  value={elasticsearchUrl}
                  disabled={isLocked('elasticsearchUrl')}
                  onChange={event => {
                    setElasticsearchUrl(event.target.value);
                    markDirty();
                  }}
                  placeholder={t('orgEventLogSettings.connection.endpointPlaceholder')}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('elasticsearchUrl') ? 'opacity-60' : ''}`}
                />
                <p className="text-xs text-muted-foreground">
                  {t('orgEventLogSettings.connection.endpointDescription')}
                </p>
                {isLocked('elasticsearchUrl') && (
                  <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
                )}
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">{t('orgEventLogSettings.connection.indexPrefix')}</label>
                <input
                  type="text"
                  value={indexPrefix}
                  disabled={isLocked('indexPrefix')}
                  onChange={event => {
                    setIndexPrefix(event.target.value);
                    markDirty();
                  }}
                  placeholder={t('orgEventLogSettings.connection.indexPlaceholder')}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('indexPrefix') ? 'opacity-60' : ''}`}
                />
                <p className="text-xs text-muted-foreground">
                  {t('orgEventLogSettings.connection.indexDescription', {
                    index: indexPrefix ? `${indexPrefix}-YYYY.MM.DD` : 'breeze-logs-YYYY.MM.DD',
                  })}
                </p>
                {isLocked('indexPrefix') && (
                  <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
                )}
              </div>
            </div>

            <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Key className="h-4 w-4" />
                {t('orgEventLogSettings.authentication.title')}
              </div>

              <div className="flex gap-4">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="authMethod"
                    checked={authMethod === 'apiKey'}
                    onChange={() => {
                      setAuthMethod('apiKey');
                      markDirty();
                    }}
                    className="h-4 w-4"
                  />
                  {t('orgEventLogSettings.authentication.apiKey')}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="authMethod"
                    checked={authMethod === 'basic'}
                    onChange={() => {
                      setAuthMethod('basic');
                      markDirty();
                    }}
                    className="h-4 w-4"
                  />
                  {t('orgEventLogSettings.authentication.usernamePassword')}
                </label>
              </div>

              {authMethod === 'apiKey' ? (
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t('orgEventLogSettings.authentication.apiKey')}</label>
                  <input
                    type="password"
                    value={elasticsearchApiKey}
                    disabled={isLocked('elasticsearchApiKey')}
                    onChange={event => {
                      setElasticsearchApiKey(event.target.value);
                      markDirty();
                    }}
                    placeholder={hasSavedApiKey
                      ? t('orgEventLogSettings.authentication.savedSecretPlaceholder')
                      : t('orgEventLogSettings.authentication.apiKeyPlaceholder')}
                    autoComplete="new-password"
                    className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('elasticsearchApiKey') ? 'opacity-60' : ''}`}
                  />
                  {isLocked('elasticsearchApiKey') && (
                    <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
                  )}
                </div>
              ) : (
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <label className="text-sm font-medium">{t('orgEventLogSettings.authentication.username')}</label>
                    <input
                      type="text"
                      value={elasticsearchUsername}
                      disabled={isLocked('elasticsearchUsername')}
                      onChange={event => {
                        setElasticsearchUsername(event.target.value);
                        markDirty();
                      }}
                      placeholder={t('orgEventLogSettings.authentication.usernamePlaceholder')}
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('elasticsearchUsername') ? 'opacity-60' : ''}`}
                    />
                    {isLocked('elasticsearchUsername') && (
                      <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
                    )}
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium">{t('orgEventLogSettings.authentication.password')}</label>
                    <input
                      type="password"
                      value={elasticsearchPassword}
                      disabled={isLocked('elasticsearchPassword')}
                      onChange={event => {
                        setElasticsearchPassword(event.target.value);
                        markDirty();
                      }}
                      placeholder={hasSavedPassword
                        ? t('orgEventLogSettings.authentication.savedSecretPlaceholder')
                        : t('orgEventLogSettings.authentication.passwordPlaceholder')}
                      autoComplete="new-password"
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('elasticsearchPassword') ? 'opacity-60' : ''}`}
                    />
                    {isLocked('elasticsearchPassword') && (
                      <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
                    )}
                  </div>
                </div>
              )}

              <p className="text-xs text-muted-foreground">
                {t('orgEventLogSettings.authentication.credentialsDescription')}
              </p>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('orgEventLogSettings.disabledDescription')}
          </p>
        )}
      </section>

      {/* Event Log Collection Info */}
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-5 w-5 text-muted-foreground" />
          <div className="space-y-2">
            <h3 className="text-base font-semibold">{t('orgEventLogSettings.collection.title')}</h3>
            <p className="text-sm text-muted-foreground">
              {t('orgEventLogSettings.collection.description')}
            </p>
            <a
              href="/configuration-policies"
              className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            >
              <ScrollText className="h-4 w-4" />
              {t('orgEventLogSettings.collection.link')}
            </a>
          </div>
        </div>
      </section>
    </PermissionFieldset>
    </StateRegion>
  );
}
