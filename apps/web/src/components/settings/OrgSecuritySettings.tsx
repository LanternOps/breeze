import { useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Lock, Save, ShieldCheck, ShieldOff, Timer, Fingerprint } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { SESSION_TIMEOUT_MAX_MINUTES } from '../../lib/sessionTimeout';
import { useSettingsDraft, type SettingsPatch } from './useSettingsDraft';
import { useReportDirty } from './useReportDirty';
import PermissionFieldset, { useMayChangeAgentRules, useMayChangeOrganization } from './PermissionFieldset';

type SecurityData = {
  minLength?: number;
  complexity?: string;
  expirationDays?: number;
  requireMfa?: boolean;
  allowedMethods?: { totp?: boolean; sms?: boolean };
  sessionTimeout?: number;
  maxSessions?: number;
  ipAllowlist?: string;
};

type MtlsSettings = {
  certLifetimeDays?: number;
  expiredCertPolicy?: 'auto_reissue' | 'quarantine';
};

type OrgSecuritySettingsProps = {
  /** The org being edited — the settings page's, never the header switcher's. */
  orgId: string;
  security?: SecurityData;
  mtls?: MtlsSettings;
  onDirty?: (dirty?: boolean) => void;
  /** Saves the edited fields; `false` when they were not stored. */
  onSave?: (changes: SettingsPatch<SecurityData>) => Promise<boolean> | boolean | void;
  /** The mTLS policy saves through its own route, so it is reported by itself. */
  onMtlsDirty?: (dirty?: boolean) => void;
  onMtlsSaving?: () => void;
  onMtlsSaved?: () => void;
  locked?: string[];
  /** The merged values: a field the partner locked shows the one in force. */
  effective?: SecurityData;
};

// What the server applies where nothing is stored (services/mfaPolicy.ts). The
// password and session limits have no such value, so they show "Not set".
const defaultSecurity: SecurityData = {
  requireMfa: false,
  allowedMethods: { totp: true, sms: true },
  ipAllowlist: ''
};

export default function OrgSecuritySettings({ orgId, security, mtls, onDirty, onSave, onMtlsDirty, onMtlsSaving, onMtlsSaved, locked, effective }: OrgSecuritySettingsProps) {
  const { t } = useTranslation('settings');
  const mayChangeOrg = useMayChangeOrganization();
  const mayChangeAgentRules = useMayChangeAgentRules();
  const isLocked = (field: string) => locked?.includes(`security.${field}`) ?? false;

  const form = useSettingsDraft<SecurityData>(security, defaultSecurity, onDirty);
  const shown: SecurityData = {
    ...form.shown,
    ...Object.fromEntries(Object.entries(effective ?? {}).filter(([field, value]) => isLocked(field) && value !== undefined)),
  };
  const { complexity, requireMfa, ipAllowlist } = shown;
  // A method that is not named is allowed, also in the partner's own rule.
  const allowedMethods = { ...defaultSecurity.allowedMethods!, ...shown.allowedMethods };
  // #6111 — the org record is read raw: a legacy value above the ceiling shows as the ceiling.
  const sessionTimeout = shown.sessionTimeout === undefined ? undefined : Math.min(SESSION_TIMEOUT_MAX_MINUTES, shown.sessionTimeout);

  /** A limit that may be unset: an emptied input removes the stored value. */
  const limitInput = (value: number | undefined, change: (next: number | null) => SettingsPatch<SecurityData>) => ({
    type: 'number',
    value: value ?? '',
    placeholder: t('orgSecuritySettings.notSet'),
    onChange: (event: ChangeEvent<HTMLInputElement>) => form.edit(change(event.target.value === '' ? null : Number(event.target.value))),
  });

  // mTLS state
  const [savedMtls, setSavedMtls] = useState({ days: mtls?.certLifetimeDays ?? 90, policy: mtls?.expiredCertPolicy ?? 'auto_reissue' });
  const [certLifetimeDays, setCertLifetimeDays] = useState(savedMtls.days);
  const [expiredCertPolicy, setExpiredCertPolicy] = useState<'auto_reissue' | 'quarantine'>(savedMtls.policy);
  useReportDirty(form.hasEdits, onDirty);
  useReportDirty(certLifetimeDays !== savedMtls.days || expiredCertPolicy !== savedMtls.policy, onMtlsDirty);
  const [mtlsSaving, setMtlsSaving] = useState(false);
  const [mtlsError, setMtlsError] = useState<string>();
  const [mtlsSuccess, setMtlsSuccess] = useState(false);

  const store = () => form.save((changes) => onSave?.({
    // The partner can lock a field after it was edited here; sent along, it
    // would get the whole save refused.
    ...Object.fromEntries(Object.entries(changes).filter(([field]) => !isLocked(field))),
    // The API rejects <1 and >720, which would fail the whole save.
    ...(typeof changes.sessionTimeout === 'number' && !isLocked('sessionTimeout')
      ? { sessionTimeout: changes.sessionTimeout < 1 ? null : Math.min(SESSION_TIMEOUT_MAX_MINUTES, changes.sessionTimeout) }
      : {}),
  }));
  const [saving, setSaving] = useState(false);
  const saveOff = !form.hasEdits || saving;
  const handleSave = async () => {
    if (saveOff) return;
    setSaving(true);
    try {
      await store();
    } finally {
      setSaving(false);
    }
  };

  const handleMtlsSave = async () => {
    if (mtlsSaving) return;
    setMtlsSaving(true);
    onMtlsSaving?.();
    setMtlsError(undefined);
    setMtlsSuccess(false);

    try {
      const response = await fetchWithAuth(`/agents/org/${orgId}/settings/mtls`, {
        method: 'PATCH',
        body: JSON.stringify({
          certLifetimeDays,
          expiredCertPolicy,
        }),
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || t('orgSecuritySettings.mtls.errors.save'));
      }

      setSavedMtls({ days: certLifetimeDays, policy: expiredCertPolicy });
      setMtlsSuccess(true);
      setTimeout(() => setMtlsSuccess(false), 3000);
      onMtlsSaved?.();
    } catch (err) {
      setMtlsError(err instanceof Error ? err.message : t('orgSecuritySettings.mtls.errors.save'));
    } finally {
      setMtlsSaving(false);
    }
  };

  return (
    <section className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
      <PermissionFieldset allowed={mayChangeOrg} className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('orgSecuritySettings.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('orgSecuritySettings.description')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleSave()}
          // Not `disabled`, which would drop the focus once it has saved.
          aria-disabled={saveOff || undefined}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {t('orgSecuritySettings.actions.save')}
        </button>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Lock className="h-4 w-4" />
            {t('orgSecuritySettings.password.title')}
          </div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-4">
            <div className="space-y-2">
              <label htmlFor="org-security-min-length" className="text-sm font-medium">{t('orgSecuritySettings.password.minLength')}</label>
              <input
                id="org-security-min-length"
                {...limitInput(shown.minLength, next => ({ minLength: next }))}
                min={8}
                max={32}
                disabled={isLocked('minLength')}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('minLength') ? 'opacity-60' : ''}`}
              />
              {isLocked('minLength') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
            <div className="space-y-2">
              <label htmlFor="org-security-complexity" className="text-sm font-medium">{t('orgSecuritySettings.password.complexity')}</label>
              <select
                id="org-security-complexity"
                value={complexity ?? ''}
                disabled={isLocked('complexity')}
                onChange={event => {
                  form.edit({ complexity: event.target.value || null });
                }}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('complexity') ? 'opacity-60' : ''}`}
              >
                <option value="">{t('orgSecuritySettings.notSet')}</option>
                <option value="standard">{t('orgSecuritySettings.password.complexityOptions.standard')}</option>
                <option value="strict">{t('orgSecuritySettings.password.complexityOptions.strict')}</option>
                <option value="passphrase">{t('orgSecuritySettings.password.complexityOptions.passphrase')}</option>
              </select>
              {isLocked('complexity') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
            <div className="space-y-2">
              <label htmlFor="org-security-expiration-days" className="text-sm font-medium">{t('orgSecuritySettings.password.expirationDays')}</label>
              <input
                id="org-security-expiration-days"
                {...limitInput(shown.expirationDays, next => ({ expirationDays: next }))}
                min={30}
                max={365}
                disabled={isLocked('expirationDays')}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('expirationDays') ? 'opacity-60' : ''}`}
              />
              {isLocked('expirationDays') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('orgSecuritySettings.password.description')}
          </p>
        </div>

        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            {requireMfa ? <ShieldCheck className="h-4 w-4" /> : <ShieldOff className="h-4 w-4" />}
            {t('orgSecuritySettings.mfa.title')}
          </div>
          <label className={`flex items-center justify-between gap-4 text-sm ${isLocked('requireMfa') ? 'opacity-60' : ''}`}>
            <span>{t('orgSecuritySettings.mfa.requireAll')}</span>
            <input
              type="checkbox"
              checked={requireMfa}
              disabled={isLocked('requireMfa')}
              onChange={event => {
                form.edit({ requireMfa: event.target.checked });
              }}
              className="h-4 w-4"
            />
          </label>
          {isLocked('requireMfa') && (
            <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
          )}
          <div className={`space-y-2 ${isLocked('allowedMethods') ? 'opacity-60' : ''}`}>
            <p className="text-xs font-medium uppercase text-muted-foreground">{t('orgSecuritySettings.mfa.allowedMethods')}</p>
            <label className="flex items-center justify-between gap-4 text-sm">
              <span>{t('orgSecuritySettings.mfa.totp')}</span>
              <input
                type="checkbox"
                checked={allowedMethods.totp}
                disabled={isLocked('allowedMethods')}
                onChange={event => {
                  form.edit({ allowedMethods: { totp: event.target.checked } });
                }}
                className="h-4 w-4"
              />
            </label>
            <label className="flex items-center justify-between gap-4 text-sm">
              <span>{t('orgSecuritySettings.mfa.sms')}</span>
              <input
                type="checkbox"
                checked={allowedMethods.sms}
                disabled={isLocked('allowedMethods')}
                onChange={event => {
                  form.edit({ allowedMethods: { sms: event.target.checked } });
                }}
                className="h-4 w-4"
              />
            </label>
          </div>
          {isLocked('allowedMethods') && (
            <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
          )}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Timer className="h-4 w-4" />
            {t('orgSecuritySettings.sessions.title')}
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="org-security-session-timeout" className="text-sm font-medium">{t('orgSecuritySettings.sessions.timeout')}</label>
              <input
                id="org-security-session-timeout"
                {...limitInput(sessionTimeout, next => ({ sessionTimeout: next }))}
                min={15}
                max={SESSION_TIMEOUT_MAX_MINUTES}
                disabled={isLocked('sessionTimeout')}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('sessionTimeout') ? 'opacity-60' : ''}`}
              />
              {isLocked('sessionTimeout') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
            <div className="space-y-2">
              <label htmlFor="org-security-max-sessions" className="text-sm font-medium">{t('orgSecuritySettings.sessions.maxSessions')}</label>
              <input
                id="org-security-max-sessions"
                {...limitInput(shown.maxSessions, next => ({ maxSessions: next }))}
                min={1}
                max={10}
                disabled={isLocked('maxSessions')}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('maxSessions') ? 'opacity-60' : ''}`}
              />
              {isLocked('maxSessions') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('orgSecuritySettings.sessions.description')}
          </p>
        </div>

        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <label htmlFor="org-security-ip-allowlist" className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="h-4 w-4" />
            {t('orgSecuritySettings.ipAllowlist.title')}
          </label>
          <textarea
            id="org-security-ip-allowlist"
            aria-describedby="org-security-ip-allowlist-help"
            value={ipAllowlist}
            disabled={isLocked('ipAllowlist')}
            onChange={event => {
              form.edit({ ipAllowlist: event.target.value });
            }}
            rows={5}
            className={`w-full rounded-md border bg-background px-3 py-2 text-sm ${isLocked('ipAllowlist') ? 'opacity-60' : ''}`}
            placeholder={t('orgSecuritySettings.ipAllowlist.placeholder')}
          />
          {isLocked('ipAllowlist') && (
            <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
          )}
          <p id="org-security-ip-allowlist-help" className="text-xs text-muted-foreground">
            {t('orgSecuritySettings.ipAllowlist.description')}
          </p>
        </div>
      </div>

      </PermissionFieldset>

      {/* Divider */}
      <div className="border-t" />

      <PermissionFieldset allowed={mayChangeAgentRules} className="space-y-6">
      {/* mTLS Certificate Policy */}
      <div>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold">{t('orgSecuritySettings.mtls.title')}</h3>
          <p className="text-sm text-muted-foreground">
            {t('orgSecuritySettings.mtls.description')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleMtlsSave()}
          aria-disabled={mtlsSaving || undefined}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {mtlsSaving ? t('common:states.saving') : t('orgSecuritySettings.mtls.actions.save')}
        </button>
      </div>

      {/* Both are there before their text, so that it is read out. */}
      <div role="alert">
        {mtlsError ? (
          <div className="mt-6 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {mtlsError}
          </div>
        ) : null}
      </div>
      <div role="status">
        {mtlsSuccess ? (
          <div className="mt-6 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
            {t('orgSecuritySettings.mtls.saved')}
          </div>
        ) : null}
      </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Fingerprint className="h-4 w-4" />
            {t('orgSecuritySettings.mtls.lifetime.title')}
          </div>
          <div className="space-y-2">
            <label htmlFor="org-security-cert-lifetime" className="text-sm font-medium">{t('orgSecuritySettings.mtls.lifetime.label')}</label>
            <input
              id="org-security-cert-lifetime"
              type="number"
              min={1}
              max={365}
              value={certLifetimeDays}
              onChange={event => {
                const val = Number(event.target.value);
                setCertLifetimeDays(Math.max(1, Math.min(365, val || 90)));
              }}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {t('orgSecuritySettings.mtls.lifetime.description')}
          </p>
        </div>

        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="h-4 w-4" />
            {t('orgSecuritySettings.mtls.expiredPolicy.title')}
          </div>
          <div className="space-y-2">
            <label htmlFor="org-security-expired-policy" className="text-sm font-medium">{t('orgSecuritySettings.mtls.expiredPolicy.label')}</label>
            <select
              id="org-security-expired-policy"
              value={expiredCertPolicy}
              onChange={event => {
                setExpiredCertPolicy(event.target.value as 'auto_reissue' | 'quarantine');
              }}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="auto_reissue">{t('orgSecuritySettings.mtls.expiredPolicy.autoReissue')}</option>
              <option value="quarantine">{t('orgSecuritySettings.mtls.expiredPolicy.quarantine')}</option>
            </select>
          </div>
          <p className="text-xs text-muted-foreground">
            {expiredCertPolicy === 'auto_reissue'
              ? t('orgSecuritySettings.mtls.expiredPolicy.autoReissueDescription')
              : t('orgSecuritySettings.mtls.expiredPolicy.quarantineDescription')}
          </p>
        </div>
      </div>
      </PermissionFieldset>
    </section>
  );
}
