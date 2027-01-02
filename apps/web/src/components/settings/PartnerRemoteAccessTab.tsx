import { useCallback } from 'react';
import { Plus, Trash2, MonitorPlay, Eye, EyeOff, Globe } from 'lucide-react';
import { useState } from 'react';
import { isAllowedLauncherScheme, tunnelOriginOptInFromSettings } from '@breeze/shared';
import type {
  InheritableRemoteAccessSettings,
  PartnerNetworkProxySettings,
  RemoteAccessProvider,
} from '@breeze/shared';
import { Trans, useTranslation } from 'react-i18next';
import '@/lib/i18n';
import SettingBadge from './partnerSettings/SettingBadge';
import InheritanceLine from './partnerSettings/InheritanceLine';
import FieldError from './partnerSettings/FieldError';
import { invalidProviderFields, providerFieldId } from './partnerSettings/partnerFieldLimits';
import { randomUuid } from '@/lib/randomUuid';
import MaturityBadge from '../shared/MaturityBadge';
import { useFormLocked } from './partnerSettings/formLock';

const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.\-]*:/;

// Inline validation for a provider's URL template. Mirrors the server guard
// (orgs.ts: allowed scheme + the {id} placeholder) so a partner admin sees a
// problem immediately instead of only on save. See #714/#680.
export function urlTemplateError(template: string, translate?: (key: string) => string): string | null {
  const message = (key: string, fallback: string) => translate?.(key) ?? fallback;
  if (template.length === 0) return null;
  if (!SCHEME_PREFIX.test(template)) {
    return message('partnerRemoteAccess.errors.schemeRequired', 'URL template must start with a scheme followed by a colon (e.g. rustdesk:, https:)');
  }
  if (!isAllowedLauncherScheme(template)) {
    return message('partnerRemoteAccess.errors.schemeBlocked', 'That URL scheme is not permitted — javascript:, data:, vbscript:, file:, about:, chrome:, jar:, blob:, view-source: and filesystem: are blocked.');
  }
  if (!template.includes('{id}')) {
    return message('partnerRemoteAccess.errors.idRequired', 'URL template must include the {id} placeholder for the per-device value.');
  }
  return null;
}

type Props = {
  data: InheritableRemoteAccessSettings;
  /** What is stored now, to tell a changed field from an old one. */
  saved?: InheritableRemoteAccessSettings;
  onChange: (data: InheritableRemoteAccessSettings) => void;
  /** `settings.networkProxy` (#8155). Partner-only; saved by the page Save. */
  networkProxy: PartnerNetworkProxySettings;
  onNetworkProxyChange: (data: PartnerNetworkProxySettings) => void;
};

function makeProviderId(): string {
  // randomUuid gives a 122-bit-entropy id on any origin, including plain HTTP
  // (#12802); Math.random().toString(36).slice(2,10) gave
  // ~48 bits and is collidable on large provider lists (issue #714).
  return `provider-${randomUuid()}`;
}

function emptyProvider(): RemoteAccessProvider {
  return {
    id: makeProviderId(),
    name: '',
    urlTemplate: '',
    customFieldKey: '',
    password: '',
    enabled: true,
  };
}

export default function PartnerRemoteAccessTab({ data, saved, onChange, networkProxy, onNetworkProxyChange }: Props) {
  const { t } = useTranslation('settings');
  const locked = useFormLocked();
  // Same resolver as the API (isTunnelOriginEnabledForOrg), so an unset value
  // shows the platform default the server actually applies.
  const dedicatedOrigin = tunnelOriginOptInFromSettings({ networkProxy });
  const providers = data.providers ?? [];
  const defaultProviderId = data.defaultProviderId ?? '';
  const [revealPassword, setRevealPassword] = useState<Record<string, boolean>>({});

  const updateProvider = useCallback(
    (idx: number, patch: Partial<RemoteAccessProvider>) => {
      const next = [...providers];
      next[idx] = { ...next[idx], ...patch };
      onChange({ ...data, providers: next });
    },
    [providers, data, onChange],
  );

  const addProvider = () => {
    // Don't auto-promote the new provider to default — adding a provider
    // shouldn't silently switch the partner off the built-in launcher.
    // The user picks the default explicitly via the radio.
    onChange({ ...data, providers: [...providers, emptyProvider()] });
  };

  const removeProvider = (idx: number) => {
    const removed = providers[idx];
    const next = providers.filter((_, i) => i !== idx);
    // If we removed the current default, fall back to built-in (empty default)
    // rather than silently picking another provider.
    const nextDefault = removed.id === defaultProviderId ? '' : defaultProviderId;
    onChange({ ...data, providers: next, defaultProviderId: nextDefault });
  };

  const setDefault = (id: string) => {
    onChange({ ...data, defaultProviderId: id });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <MonitorPlay className="h-5 w-5 text-muted-foreground" />
            <h3 className="text-sm font-semibold">{t('partnerRemoteAccess.title')}</h3>
            <SettingBadge fieldId="remoteAccessProviders.providers" />
          </div>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            <Trans i18nKey="partnerRemoteAccess.description" t={t} components={{ connect: <span className="font-medium" /> }} />
          </p>
          <InheritanceLine fieldId="remoteAccessProviders.providers" />
        </div>
        <button
          disabled={locked}
          type="button"
          onClick={addProvider}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted"
        >
          <Plus className="h-4 w-4" />
          {t('partnerRemoteAccess.addProvider')}
        </button>
      </div>

      {/* Built-in option — selecting this falls the Connect Desktop button
          back to Breeze's bundled WebRTC desktop session. Always present so
          users can return to the default once they've added providers. */}
      <div
        data-list-row
        className={`rounded-lg border p-4 ${!defaultProviderId ? 'border-primary bg-primary/5' : ''}`}
      >
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            disabled={locked}
            type="radio"
            name="defaultProvider"
            checked={!defaultProviderId}
            onChange={() => onChange({ ...data, defaultProviderId: '' })}
            className="h-4 w-4"
          />
          {t('partnerRemoteAccess.builtIn')}
        </label>
        <p className="mt-1 ml-6 text-xs text-muted-foreground">
          {t('partnerRemoteAccess.builtInDescription')}
        </p>
      </div>

      {providers.length === 0 ? (
        <div className="rounded-md border border-dashed bg-muted/40 p-6 text-center text-sm text-muted-foreground">
          <Trans i18nKey="partnerRemoteAccess.empty" t={t} components={{ add: <span className="font-medium" /> }} />
        </div>
      ) : (
        <div className="space-y-3">
          {providers.map((p, idx) => {
            const templateError = urlTemplateError(p.urlTemplate, t);
            const isDefault = p.id === defaultProviderId;
            // An empty field names what is missing; the page cannot save until it is filled.
            const wrong = invalidProviderFields(p, saved?.providers?.find((was) => was.id === p.id));
            const urlError = templateError ?? (wrong.includes('url')
              ? (p.urlTemplate === '' ? t('partnerRemoteAccess.errors.required') : t('partnerRemoteAccess.errors.tooLong', { max: 2000 }))
              : null);
            const textError = (field: 'name' | 'field', value: string) => (!wrong.includes(field) ? null
              : value.trim() === '' ? t('partnerRemoteAccess.errors.required') : t('partnerRemoteAccess.errors.tooLong', { max: 100 }));
            const nameError = textError('name', p.name);
            const keyError = textError('field', p.customFieldKey);
            const nameId = providerFieldId(p.id, 'name');
            const urlId = providerFieldId(p.id, 'url');
            const keyId = providerFieldId(p.id, 'field');
            const passwordId = providerFieldId(p.id, 'password');
            return (
              <div
                key={p.id}
                data-list-row
                className={`rounded-lg border p-4 ${isDefault ? 'border-primary bg-primary/5' : ''}`}
              >
                <div className="mb-3 flex items-center gap-3">
                  <label className="flex items-center gap-2 text-sm font-medium">
                    <input
                      disabled={locked}
                      type="radio"
                      name="defaultProvider"
                      checked={isDefault}
                      onChange={() => setDefault(p.id)}
                      className="h-4 w-4"
                    />
                    {t('partnerRemoteAccess.default')}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      disabled={locked}
                      type="checkbox"
                      checked={p.enabled}
                      onChange={(e) => updateProvider(idx, { enabled: e.target.checked })}
                      className="h-4 w-4 rounded border"
                    />
                    {t('common:states.enabled')}
                  </label>
                  <div className="ml-auto" />
                  <button
                    disabled={locked}
                    type="button"
                    onClick={() => removeProvider(idx)}
                    title={t('partnerRemoteAccess.removeProvider')}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={nameId}>{t('partnerRemoteAccess.displayName')}</label>
                    <input
                      disabled={locked}
                      id={nameId}
                      aria-invalid={nameError ? true : undefined}
                      aria-describedby={nameError ? `${nameId}-error` : undefined}
                      type="text"
                      value={p.name}
                      placeholder={t('partnerRemoteAccess.displayNamePlaceholder')}
                      onChange={(e) => updateProvider(idx, { name: e.target.value })}
                      className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                    />
                    {nameError && <FieldError id={`${nameId}-error`}>{nameError}</FieldError>}
                  </div>

                  <div className="space-y-1 sm:col-span-2">
                    <label className="text-sm font-medium" htmlFor={urlId}>{t('partnerRemoteAccess.urlTemplate')}</label>
                    <input
                      disabled={locked}
                      id={urlId}
                      aria-describedby={`${urlId}-note`}
                      aria-invalid={urlError ? true : undefined}
                      type="text"
                      value={p.urlTemplate}
                      placeholder={t('partnerRemoteAccess.urlPlaceholder')}
                      onChange={(e) => updateProvider(idx, { urlTemplate: e.target.value })}
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm font-mono ${urlError ? 'border-destructive' : ''}`}
                    />
                    {urlError ? (
                      <p id={`${urlId}-note`} className="text-xs text-destructive">{urlError}</p>
                    ) : (
                      <p id={`${urlId}-note`} className="text-xs text-muted-foreground">{t('partnerRemoteAccess.templateHint')}</p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={keyId}>{t('partnerRemoteAccess.customFieldKey')}</label>
                    <input
                      disabled={locked}
                      id={keyId}
                      aria-invalid={keyError ? true : undefined}
                      aria-describedby={keyError ? `${keyId}-error` : undefined}
                      type="text"
                      value={p.customFieldKey}
                      placeholder={t('partnerRemoteAccess.fieldPlaceholder')}
                      onChange={(e) => updateProvider(idx, { customFieldKey: e.target.value })}
                      className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                    />
                    {keyError && <FieldError id={`${keyId}-error`}>{keyError}</FieldError>}
                    <p className="text-xs text-muted-foreground">
                      <Trans i18nKey="partnerRemoteAccess.customFieldHelp" t={t} components={{ code: <code /> }} />
                    </p>
                  </div>

                  <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={passwordId}>
                      {t('partnerRemoteAccess.presetPassword')} <span className="text-muted-foreground font-normal">({t('common:labels.optional')})</span>
                    </label>
                    <div className="relative">
                      <input
                        disabled={locked}
                        id={passwordId}
                        type={revealPassword[p.id] ? 'text' : 'password'}
                        value={p.password ?? ''}
                        onChange={(e) => updateProvider(idx, { password: e.target.value })}
                        placeholder={t('partnerRemoteAccess.passwordPlaceholder')}
                        className="h-10 w-full rounded-md border bg-background px-3 pr-10 text-sm font-mono"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setRevealPassword((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                        }
                        className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted"
                        title={revealPassword[p.id] ? t('partnerRemoteAccess.hidePassword') : t('partnerRemoteAccess.showPassword')}
                      >
                        {revealPassword[p.id] ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('partnerRemoteAccess.passwordHelp')}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Network Proxy transport (#8155). Partner-wide by design: it picks how
          every session of this partner is served, so no org overrides it. It
          only takes effect where the region offers a dedicated origin. */}
      <div className="border-t pt-6">
        <div className="flex flex-wrap items-center gap-2">
          <Globe className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">{t('partnerRemoteAccess.networkProxy.title')}</h3>
          <SettingBadge fieldId="networkProxy.dedicatedTunnelOrigin" />
          <MaturityBadge feature="proxy_dedicated_origin" />
        </div>
        {/* A header-saved boolean is a checkbox; the switch look is reserved for
            autosave controls (spec §3.1). A partner-wide infrastructure choice
            must not flip on a misclick. */}
        <label className="mt-2 flex items-start gap-3">
          <input
            disabled={locked}
            type="checkbox"
            checked={dedicatedOrigin}
            aria-labelledby="partner-network-proxy-label"
            aria-describedby="partner-network-proxy-help"
            data-testid="partner-network-proxy-dedicated-origin"
            onChange={(e) => onNetworkProxyChange({ ...networkProxy, dedicatedTunnelOrigin: e.target.checked })}
            className="mt-1 h-4 w-4 shrink-0"
          />
          <span>
            <span id="partner-network-proxy-label" className="block text-sm font-medium">
              {t('partnerRemoteAccess.networkProxy.label')}
            </span>
            <span id="partner-network-proxy-help" className="mt-1 block text-xs text-muted-foreground">
              {t('partnerRemoteAccess.networkProxy.help')}
            </span>
          </span>
        </label>
        <div className="mt-1 pl-7">
          <InheritanceLine fieldId="networkProxy.dedicatedTunnelOrigin" />
        </div>
      </div>
    </div>
  );
}
