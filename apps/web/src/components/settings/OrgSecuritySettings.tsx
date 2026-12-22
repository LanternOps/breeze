import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Lock, Save, ShieldCheck, ShieldOff, Timer, Fingerprint } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { SESSION_TIMEOUT_MAX_MINUTES } from '../../lib/sessionTimeout';
import { useSettingsDraft, type SettingsPatch } from './useSettingsDraft';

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
  onDirty?: () => void;
  /** Saves the edited fields; `false` when they were not stored. */
  onSave?: (changes: SettingsPatch<SecurityData>) => Promise<boolean> | boolean | void;
  /** The mTLS policy saves through its own route, so it is reported by itself. */
  onMtlsDirty?: () => void;
  onMtlsSaving?: () => void;
  onMtlsSaved?: () => void;
  locked?: string[];
  /** The merged values: a field the partner locked shows the one in force. */
  effective?: SecurityData;
};

// Shown where nothing is stored. The two MFA fields are what the server applies
// then (services/mfaPolicy.ts).
const defaultSecurity: SecurityData = {
  minLength: 12,
  complexity: 'standard',
  expirationDays: 90,
  requireMfa: false,
  allowedMethods: { totp: true, sms: true },
  sessionTimeout: 60,
  maxSessions: 3,
  ipAllowlist: ''
};

export default function OrgSecuritySettings({ orgId, security, mtls, onDirty, onSave, onMtlsDirty, onMtlsSaving, onMtlsSaved, locked, effective }: OrgSecuritySettingsProps) {
  const { t } = useTranslation('settings');
  const isLocked = (field: string) => locked?.includes(`security.${field}`) ?? false;

  const form = useSettingsDraft<SecurityData>(security, defaultSecurity, onDirty);
  const shown: SecurityData = {
    ...form.shown,
    ...Object.fromEntries(Object.entries(effective ?? {}).filter(([field, value]) => isLocked(field) && value !== undefined)),
  };
  const { minLength, complexity, expirationDays, requireMfa, maxSessions, ipAllowlist } = shown;
  // A method that is not named is allowed, also in the partner's own rule.
  const allowedMethods = { ...defaultSecurity.allowedMethods!, ...shown.allowedMethods };
  // #6111 — the org record is read raw: a legacy value above the ceiling shows as the ceiling.
  const sessionTimeout = Math.min(SESSION_TIMEOUT_MAX_MINUTES, shown.sessionTimeout ?? 60);

  // mTLS state
  const [certLifetimeDays, setCertLifetimeDays] = useState(mtls?.certLifetimeDays ?? 90);
  const [expiredCertPolicy, setExpiredCertPolicy] = useState<'auto_reissue' | 'quarantine'>(mtls?.expiredCertPolicy ?? 'auto_reissue');
  const [mtlsSaving, setMtlsSaving] = useState(false);
  const [mtlsError, setMtlsError] = useState<string>();
  const [mtlsSuccess, setMtlsSuccess] = useState(false);

  const handleSave = () => form.save((changes) => onSave?.({
    // The partner can lock a field after it was edited here; sent along, it
    // would get the whole save refused.
    ...Object.fromEntries(Object.entries(changes).filter(([field]) => !isLocked(field))),
    // A cleared input reads as 0; the API rejects <1 and >720, so fall back to
    // the default / clamp rather than submit a value that fails the whole save.
    ...(typeof changes.sessionTimeout === 'number' && !isLocked('sessionTimeout')
      ? { sessionTimeout: Math.min(SESSION_TIMEOUT_MAX_MINUTES, Math.max(1, changes.sessionTimeout || 60)) }
      : {}),
  }));

  const handleMtlsSave = async () => {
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
          disabled={!form.hasEdits}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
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
          <div className="grid gap-4 md:grid-cols-3">
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('orgSecuritySettings.password.minLength')}</label>
              <input
                type="number"
                min={8}
                max={32}
                value={minLength}
                disabled={isLocked('minLength')}
                onChange={event => {
                  form.edit({ minLength: Number(event.target.value) });
                }}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('minLength') ? 'opacity-60' : ''}`}
              />
              {isLocked('minLength') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('orgSecuritySettings.password.complexity')}</label>
              <select
                value={complexity}
                disabled={isLocked('complexity')}
                onChange={event => {
                  form.edit({ complexity: event.target.value });
                }}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('complexity') ? 'opacity-60' : ''}`}
              >
                <option value="standard">{t('orgSecuritySettings.password.complexityOptions.standard')}</option>
                <option value="strict">{t('orgSecuritySettings.password.complexityOptions.strict')}</option>
                <option value="passphrase">{t('orgSecuritySettings.password.complexityOptions.passphrase')}</option>
              </select>
              {isLocked('complexity') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('orgSecuritySettings.password.expirationDays')}</label>
              <input
                type="number"
                min={30}
                max={365}
                value={expirationDays}
                disabled={isLocked('expirationDays')}
                onChange={event => {
                  form.edit({ expirationDays: Number(event.target.value) });
                }}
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
              <label className="text-sm font-medium">{t('orgSecuritySettings.sessions.timeout')}</label>
              <input
                type="number"
                min={15}
                max={SESSION_TIMEOUT_MAX_MINUTES}
                value={sessionTimeout}
                disabled={isLocked('sessionTimeout')}
                onChange={event => {
                  form.edit({ sessionTimeout: Number(event.target.value) });
                }}
                className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('sessionTimeout') ? 'opacity-60' : ''}`}
              />
              {isLocked('sessionTimeout') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgSecuritySettings.managedByPartner')}</span>
              )}
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('orgSecuritySettings.sessions.maxSessions')}</label>
              <input
                type="number"
                min={1}
                max={10}
                value={maxSessions}
                disabled={isLocked('maxSessions')}
                onChange={event => {
                  form.edit({ maxSessions: Number(event.target.value) });
                }}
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
          <div className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="h-4 w-4" />
            {t('orgSecuritySettings.ipAllowlist.title')}
          </div>
          <textarea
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
          <p className="text-xs text-muted-foreground">
            {t('orgSecuritySettings.ipAllowlist.description')}
          </p>
        </div>
      </div>

      {/* Divider */}
      <div className="border-t" />

      {/* mTLS Certificate Policy */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold">{t('orgSecuritySettings.mtls.title')}</h3>
          <p className="text-sm text-muted-foreground">
            {t('orgSecuritySettings.mtls.description')}
          </p>
        </div>
        <button
          type="button"
          onClick={handleMtlsSave}
          disabled={mtlsSaving}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {mtlsSaving ? t('common:states.saving') : t('orgSecuritySettings.mtls.actions.save')}
        </button>
      </div>

      {mtlsError ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {mtlsError}
        </div>
      ) : null}

      {mtlsSuccess ? (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
          {t('orgSecuritySettings.mtls.saved')}
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Fingerprint className="h-4 w-4" />
            {t('orgSecuritySettings.mtls.lifetime.title')}
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{t('orgSecuritySettings.mtls.lifetime.label')}</label>
            <input
              type="number"
              min={1}
              max={365}
              value={certLifetimeDays}
              onChange={event => {
                const val = Number(event.target.value);
                setCertLifetimeDays(Math.max(1, Math.min(365, val || 90)));
                onMtlsDirty?.();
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
            <label className="text-sm font-medium">{t('orgSecuritySettings.mtls.expiredPolicy.label')}</label>
            <select
              value={expiredCertPolicy}
              onChange={event => {
                setExpiredCertPolicy(event.target.value as 'auto_reissue' | 'quarantine');
                onMtlsDirty?.();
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
    </section>
  );
}
