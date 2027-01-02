import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Database, Save, Key, Link, ScrollText, Info } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { extractApiError } from '@/lib/apiError';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { useStableT } from '@/lib/i18n/useStableT';
import { useReportDirty } from './useReportDirty';
import { MASKED_SECRET, isMaskedSecret } from '@/lib/redactedSecret';
import PermissionFieldset from './PermissionFieldset';

export type LogForwardingData = {
  enabled: boolean;
  elasticsearchUrl: string;
  elasticsearchApiKey?: string;
  elasticsearchUsername?: string;
  elasticsearchPassword?: string;
  indexPrefix: string;
};

type AuthMethod = 'apiKey' | 'basic';

/** What was thrown here. A lost connection is a `TypeError` with the browser's own English text. */
const ownMessage = (err: unknown): string | undefined =>
  err instanceof Error && !(err instanceof TypeError) ? err.message : undefined;

type OrgEventLogSettingsProps = {
  /** The org being edited — the settings page's, never the header switcher's. */
  orgId: string;
  onDirty?: (dirty?: boolean) => void;
  /** Fired as a save starts: an edit made after it is not part of that save. */
  onSaving?: () => void;
  /** Fired after log forwarding saved through its own route. */
  onSaved?: () => void;
  locked?: string[];
  /** The partner's event log settings in force; used only while `enabled` is locked. Credentials are masked. */
  effective?: Partial<LogForwardingData>;
  /** The partner's settings were not read, so it is not known whose destination is in force. */
  partnerUnread?: boolean;
  /** They are being read right now. */
  partnerLoading?: boolean;
  onRetryPartner?: () => void;
  /** Whether this person's session can open Partner settings. Without it, a partner's destination is not described. */
  canOpenPartnerSettings?: boolean;
  /** False for a person who may only look: the fields are locked, Retry is not. */
  allowed?: boolean;
};

export default function OrgEventLogSettings({ orgId, onDirty, onSaving, onSaved, locked, effective, partnerUnread = false, partnerLoading = false, onRetryPartner, canOpenPartnerSettings = false, allowed = true }: OrgEventLogSettingsProps) {
  const { t } = useTranslation('settings');
  // Effects use the stable translator so a locale change does not re-run them
  // (#3632); JSX keeps the plain `t` so rendered text still re-translates.
  const stableT = useStableT(t);
  const id = useId();
  // A destination is used as a whole: while the partner's is in force, nothing of
  // the organization's own is, so no field can be changed here.
  const partnerManaged = locked?.includes('eventLogs.enabled') ?? false;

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
    !partnerManaged && !partnerUnread && !loading && loadError === null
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
      setLoadError(ownMessage(err) ?? stableT('orgEventLogSettings.errors.load'));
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
    if (saving) return;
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
      setError(ownMessage(err) ?? t('orgEventLogSettings.errors.save'));
    } finally {
      setSaving(false);
    }
  };

  // What the fields show: the partner's destination while it is in force, as the
  // Security tab shows a locked value, else the organization's own.
  const shown = partnerManaged
    ? {
        enabled: effective?.enabled ?? true,
        elasticsearchUrl: effective?.elasticsearchUrl ?? '',
        indexPrefix: effective?.indexPrefix || 'breeze-logs',
        authMethod: (effective?.elasticsearchUsername && !effective.elasticsearchApiKey ? 'basic' : 'apiKey') as AuthMethod,
        elasticsearchApiKey: '',
        elasticsearchUsername: effective?.elasticsearchUsername ?? '',
        elasticsearchPassword: '',
      }
    : { enabled, elasticsearchUrl, indexPrefix, authMethod, elasticsearchApiKey, elasticsearchUsername, elasticsearchPassword };
  const secretPlaceholder = (ownSaved: boolean, partnerValue: string | undefined, empty: string): string => {
    if (!partnerManaged) return ownSaved ? t('orgEventLogSettings.authentication.savedSecretPlaceholder') : empty;
    return partnerValue
      ? t('orgEventLogSettings.authentication.partnerSecretPlaceholder')
      : t('orgEventLogSettings.authentication.notSet');
  };
  // The partner's destination is shared, so each organization has indices of its own there.
  const indexName = partnerManaged ? `${shown.indexPrefix}-org-${orgId}` : shown.indexPrefix || 'breeze-logs';

  if (partnerUnread) {
    return (
      <StateRegion key="region" label={t('orgEventLogSettings.title')}>
        {partnerLoading
          ? <LoadingState layout="block" testId="org-event-logs-partner-loading" />
          : <ErrorState title={t('orgEventLogSettings.errors.loadPartner')} onRetry={onRetryPartner} testId="org-event-logs-partner-error" />}
      </StateRegion>
    );
  }

  // A person of the organization needs to know that it is done for them, not where to.
  if (partnerManaged && !canOpenPartnerSettings) {
    return (
      <StateRegion key="region" label={t('orgEventLogSettings.title')}>
        <section className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2">
            <Database className="h-5 w-5" aria-hidden="true" />
            <h2 className="text-lg font-semibold">{t('orgEventLogSettings.title')}</h2>
          </div>
          <p className="mt-2 text-sm" data-testid="org-event-logs-provider-note">{t('orgEventLogSettings.providerForwards')}</p>
        </section>
      </StateRegion>
    );
  }

  // The organization's own settings are not used while the partner's are in force: nothing waits for them.
  if (!partnerManaged && (loading || loadError !== null)) {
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
            disabled={partnerManaged}
            // `disabled` would drop the focus while it saves.
            aria-disabled={saving || undefined}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            {saving ? t('common:states.saving') : t('orgEventLogSettings.save')}
          </button>
        </div>

        {error ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        ) : null}

        {partnerManaged && (
          <div role="note" data-testid="org-event-logs-partner-note" className="rounded-md border bg-muted/40 px-4 py-3 text-sm">
            <p>{t('orgEventLogSettings.partnerInForce')}</p>
            <a href="/settings/partner#event-logs" className="mt-1 inline-block font-medium text-primary hover:underline">
              {t('orgEventLogSettings.openPartnerSettings')}
            </a>
          </div>
        )}

        {/* Enable toggle */}
        <label className={`flex items-center justify-between gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm ${partnerManaged ? 'opacity-60' : ''}`}>
          <div>
            <p className="font-medium">{t('orgEventLogSettings.enable.title')}</p>
            <p className="text-xs text-muted-foreground">
              {t('orgEventLogSettings.enable.description')}
            </p>
            {partnerManaged && (
              <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgEventLogSettings.managedByPartner')}</span>
            )}
          </div>
          <input
            type="checkbox"
            checked={shown.enabled}
            disabled={partnerManaged}
            onChange={event => {
              setEnabled(event.target.checked);
              markDirty();
            }}
            className="h-4 w-4"
          />
        </label>

        {/* Connection fields — only shown when enabled */}
        {shown.enabled ? (
          <div className="space-y-4">
            <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Link className="h-4 w-4" />
                {t('orgEventLogSettings.connection.title')}
              </div>
              <div className="space-y-2">
                <label htmlFor={`${id}-url`} className="text-sm font-medium">{t('orgEventLogSettings.connection.endpointUrl')}</label>
                <input
                  type="text"
                  value={shown.elasticsearchUrl}
                  id={`${id}-url`}
                  aria-describedby={`${id}-url-help`}
                  disabled={partnerManaged}
                  onChange={event => {
                    setElasticsearchUrl(event.target.value);
                    markDirty();
                  }}
                  placeholder={t('orgEventLogSettings.connection.endpointPlaceholder')}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${partnerManaged ? 'opacity-60' : ''}`}
                />
                <p id={`${id}-url-help`} className="text-xs text-muted-foreground">
                  {t('orgEventLogSettings.connection.endpointDescription')}
                </p>
              </div>

              <div className="space-y-2">
                <label htmlFor={`${id}-index`} className="text-sm font-medium">{t('orgEventLogSettings.connection.indexPrefix')}</label>
                <input
                  type="text"
                  value={shown.indexPrefix}
                  id={`${id}-index`}
                  aria-describedby={`${id}-index-help`}
                  disabled={partnerManaged}
                  onChange={event => {
                    setIndexPrefix(event.target.value);
                    markDirty();
                  }}
                  placeholder={t('orgEventLogSettings.connection.indexPlaceholder')}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${partnerManaged ? 'opacity-60' : ''}`}
                />
                <p id={`${id}-index-help`} className="text-xs text-muted-foreground">
                  {t('orgEventLogSettings.connection.indexDescription', {
                    index: `${indexName}-YYYY.MM.DD`,
                  })}
                </p>
              </div>
            </div>

            <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Key className="h-4 w-4" />
                <span id={`${id}-authentication`}>{t('orgEventLogSettings.authentication.title')}</span>
              </div>

              <div role="radiogroup" aria-labelledby={`${id}-authentication`} className="flex gap-4">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="authMethod"
                    checked={shown.authMethod === 'apiKey'}
                    disabled={partnerManaged}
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
                    checked={shown.authMethod === 'basic'}
                    disabled={partnerManaged}
                    onChange={() => {
                      setAuthMethod('basic');
                      markDirty();
                    }}
                    className="h-4 w-4"
                  />
                  {t('orgEventLogSettings.authentication.usernamePassword')}
                </label>
              </div>

              {shown.authMethod === 'apiKey' ? (
                <div className="space-y-2">
                  <label htmlFor={`${id}-api-key`} className="text-sm font-medium">{t('orgEventLogSettings.authentication.apiKey')}</label>
                  <input
                    type="password"
                    value={shown.elasticsearchApiKey}
                    id={`${id}-api-key`}
                    disabled={partnerManaged}
                    onChange={event => {
                      setElasticsearchApiKey(event.target.value);
                      markDirty();
                    }}
                    placeholder={secretPlaceholder(hasSavedApiKey, effective?.elasticsearchApiKey, t('orgEventLogSettings.authentication.apiKeyPlaceholder'))}
                    autoComplete="new-password"
                    className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${partnerManaged ? 'opacity-60' : ''}`}
                  />
                </div>
              ) : (
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <label htmlFor={`${id}-username`} className="text-sm font-medium">{t('orgEventLogSettings.authentication.username')}</label>
                    <input
                      type="text"
                      value={shown.elasticsearchUsername}
                      id={`${id}-username`}
                      disabled={partnerManaged}
                      onChange={event => {
                        setElasticsearchUsername(event.target.value);
                        markDirty();
                      }}
                      placeholder={t('orgEventLogSettings.authentication.usernamePlaceholder')}
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${partnerManaged ? 'opacity-60' : ''}`}
                    />
                  </div>
                  <div className="space-y-2">
                    <label htmlFor={`${id}-password`} className="text-sm font-medium">{t('orgEventLogSettings.authentication.password')}</label>
                    <input
                      type="password"
                      value={shown.elasticsearchPassword}
                      id={`${id}-password`}
                      disabled={partnerManaged}
                      onChange={event => {
                        setElasticsearchPassword(event.target.value);
                        markDirty();
                      }}
                      placeholder={secretPlaceholder(hasSavedPassword, effective?.elasticsearchPassword, t('orgEventLogSettings.authentication.passwordPlaceholder'))}
                      autoComplete="new-password"
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${partnerManaged ? 'opacity-60' : ''}`}
                    />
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
