import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { surfaceSyncWarning } from './syncWarning';
import { navigateTo } from '@/lib/navigation';
import { Dialog } from '../shared/Dialog';
import { useUnsavedForm } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { useFleetOrgOwner } from '@/hooks/useFleetOrgOwner';

/**
 * Supported provider IDs. Mirrors the wire-format `dns_provider` enum,
 * but only lists providers that have working sync (umbrella, cloudflare,
 * dnsfilter, pihole, adguard_home). opendns and quad9 exist in the enum
 * but throw "not yet supported" server-side, so we hide them from the
 * picker rather than showing broken options. See
 * apps/api/src/services/dnsProviders/index.ts.
 */
type SupportedProvider =
  | 'umbrella'
  | 'cloudflare'
  | 'dnsfilter'
  | 'pihole'
  | 'adguard_home';

interface ProviderFieldSpec {
  labelKey: string;
  helpTextKey: string;
  // secret: true masks the field (bearer tokens, API keys); omit for identifiers.
  apiKey: { labelKey: string; placeholderKey: string; secret?: boolean };
  apiSecret?: { labelKey: string; placeholderKey: string };
  configFields?: Array<{
    key: 'organizationId' | 'accountId' | 'apiEndpoint' | 'policyId';
    labelKey: string;
    placeholderKey: string;
    type?: 'text' | 'url';
  }>;
}

const PROVIDERS: Record<SupportedProvider, ProviderFieldSpec> = {
  umbrella: {
    labelKey: 'providers.umbrella.label',
    helpTextKey: 'providers.umbrella.helpText',
    apiKey: { labelKey: 'fields.apiKey', placeholderKey: 'providers.umbrella.apiKeyPlaceholder' },
    apiSecret: { labelKey: 'fields.apiSecret', placeholderKey: 'providers.umbrella.apiSecretPlaceholder' },
    configFields: [
      { key: 'organizationId', labelKey: 'fields.organizationId', placeholderKey: 'providers.umbrella.organizationIdPlaceholder' },
    ],
  },
  cloudflare: {
    labelKey: 'providers.cloudflare.label',
    helpTextKey: 'providers.cloudflare.helpText',
    apiKey: { labelKey: 'fields.apiToken', placeholderKey: 'providers.cloudflare.apiTokenPlaceholder', secret: true },
    configFields: [
      { key: 'accountId', labelKey: 'fields.accountId', placeholderKey: 'providers.cloudflare.accountIdPlaceholder' },
    ],
  },
  dnsfilter: {
    labelKey: 'providers.dnsfilter.label',
    helpTextKey: 'providers.dnsfilter.helpText',
    apiKey: { labelKey: 'fields.apiKey', placeholderKey: 'providers.dnsfilter.apiKeyPlaceholder', secret: true },
    configFields: [
      // #12699 — DNSFilter's API takes an integer organization_id and keeps
      // block/allow domains on a policy; it has no account ids.
      { key: 'organizationId', labelKey: 'fields.organizationIdOptional', placeholderKey: 'providers.dnsfilter.organizationIdPlaceholder' },
      { key: 'policyId', labelKey: 'fields.policyIdOptional', placeholderKey: 'providers.dnsfilter.policyIdPlaceholder' },
    ],
  },
  pihole: {
    labelKey: 'providers.pihole.label',
    helpTextKey: 'providers.pihole.helpText',
    apiKey: { labelKey: 'fields.apiKey', placeholderKey: 'providers.pihole.apiKeyPlaceholder', secret: true },
    configFields: [
      { key: 'apiEndpoint', labelKey: 'fields.apiEndpoint', placeholderKey: 'providers.pihole.apiEndpointPlaceholder', type: 'url' },
    ],
  },
  adguard_home: {
    labelKey: 'providers.adguardHome.label',
    helpTextKey: 'providers.adguardHome.helpText',
    apiKey: { labelKey: 'fields.httpBasicUsername', placeholderKey: 'providers.adguardHome.usernamePlaceholder' },
    apiSecret: { labelKey: 'fields.httpBasicPassword', placeholderKey: 'providers.adguardHome.passwordPlaceholder' },
    configFields: [
      { key: 'apiEndpoint', labelKey: 'fields.apiEndpoint', placeholderKey: 'providers.adguardHome.apiEndpointPlaceholder', type: 'url' },
    ],
  },
};

type PiholeVersion = 'v5' | 'v6';

type ConfigPayload = {
  organizationId?: string;
  accountId?: string;
  apiEndpoint?: string;
  policyId?: string;
  piholeVersion?: PiholeVersion;
};

/** DNS_SYNC_INTERVAL_MINUTES in apps/api/src/db/schema/dnsSecurity.ts; the sync job looks for due integrations every 15 minutes. */
const SYNC_INTERVAL = { min: 5, max: 1440, standard: 15, check: 15 };

interface AddDnsIntegrationModalProps {
  onClose: () => void;
  onCreated: () => void;
}

export default function AddDnsIntegrationModal({ onClose, onCreated }: AddDnsIntegrationModalProps) {
  const { t } = useTranslation('security');
  const [provider, setProvider] = useState<SupportedProvider>('cloudflare');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [config, setConfig] = useState<ConfigPayload>({});
  // Not in `config`: that is cleared with the provider, and this is the same for all of them.
  const [syncInterval, setSyncInterval] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // In the All-orgs view there is no injected `?orgId=`, so the create needs an
  // explicit owner org (server would otherwise 400 "orgId is required").
  const fleet = useFleetOrgOwner();

  const spec = PROVIDERS[provider];

  // Pi-hole v6 authenticates with an app password; v5 with the API token.
  const isPiholeV6 = provider === 'pihole' && config.piholeVersion === 'v6';
  const apiKeySpec = isPiholeV6
    ? { labelKey: 'fields.appPassword', placeholderKey: 'providers.pihole.appPasswordPlaceholder', secret: true }
    : spec.apiKey;

  const dirty = [name, description, apiKey, apiSecret, config.organizationId, config.accountId, config.apiEndpoint, config.policyId, syncInterval]
    .some((text) => text?.trim());
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: submitting, onClose });

  const updateConfig = (key: Exclude<keyof ConfigPayload, 'piholeVersion'>, value: string) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);

    if (fleet.needsOrgSelection) {
      setError(t('common:layout.orgRequired.title'));
      setSubmitting(false);
      return;
    }

    // Trim string-empty values so we don't send them — the server treats
    // empty strings as set, which breaks the provider-specific refinements
    // (e.g. cloudflare config.accountId empty string ≠ undefined).
    const trimmedConfig: ConfigPayload & { syncInterval?: number } = {};
    if (config.organizationId?.trim()) trimmedConfig.organizationId = config.organizationId.trim();
    if (config.accountId?.trim()) trimmedConfig.accountId = config.accountId.trim();
    if (config.apiEndpoint?.trim()) trimmedConfig.apiEndpoint = config.apiEndpoint.trim();
    if (config.policyId?.trim()) trimmedConfig.policyId = config.policyId.trim();
    if (syncInterval.trim()) trimmedConfig.syncInterval = Number(syncInterval);
    if (provider === 'pihole') trimmedConfig.piholeVersion = config.piholeVersion ?? 'v5';

    try {
      const result = await runAction({
        request: () => fetchWithAuth('/dns-security/integrations', {
          method: 'POST',
          body: JSON.stringify({
            orgId: fleet.bodyOrgId,
            provider,
            name: name.trim(),
            description: description.trim() || undefined,
            apiKey,
            apiSecret: apiSecret || undefined,
            config: Object.keys(trimmedConfig).length > 0 ? trimmedConfig : undefined,
            isActive: true,
          }),
        }),
        errorFallback: t('dnsSecurityAddDnsIntegrationModal.messages.createFailed'),
        successMessage: t('dnsSecurityAddDnsIntegrationModal.messages.createSuccess', {
          provider: t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${spec.labelKey}`),
          name,
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      surfaceSyncWarning(result);
      onCreated();
      onClose();
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : t('dnsSecurityAddDnsIntegrationModal.messages.networkError'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onClose={requestClose}
      title={t('dnsSecurityAddDnsIntegrationModal.title')}
      maxWidth="lg"
      className="p-6 max-h-[90vh] overflow-y-auto"
    >
      <div className="relative">
        <h2 className="text-lg font-semibold">{t('dnsSecurityAddDnsIntegrationModal.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('dnsSecurityAddDnsIntegrationModal.description')}
        </p>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {fleet.isFleetScope && (
            <Field label={t('common:labels.organization')}>
              {(id) => (
                <select
                  id={id}
                  value={fleet.orgId}
                  onChange={(e) => fleet.setOrgId(e.target.value)}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                >
                  <option value="" disabled>
                    {t('common:layout.org.noSelection')}
                  </option>
                  {fleet.organizations.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}

          <Field label={t('dnsSecurityAddDnsIntegrationModal.fields.provider')}>
            {(id) => (
              <>
                <select
                  id={id}
                  value={provider}
                  onChange={(e) => {
                    setProvider(e.target.value as SupportedProvider);
                    setConfig({}); // clear provider-specific fields when switching
                  }}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                >
                  {(Object.entries(PROVIDERS) as Array<[SupportedProvider, ProviderFieldSpec]>).map(
                    ([key, p]) => (
                      <option key={key} value={key}>
                        {t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${p.labelKey}`)}
                      </option>
                    ),
                  )}
                </select>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${spec.helpTextKey}`)}
                </p>
              </>
            )}
          </Field>

          <Field label={t('dnsSecurityAddDnsIntegrationModal.fields.displayName')}>
            {(id) => (
              <input
                id={id}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={200}
                required
                placeholder={t('dnsSecurityAddDnsIntegrationModal.placeholders.displayName')}
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              />
            )}
          </Field>

          <Field label={t('dnsSecurityAddDnsIntegrationModal.fields.descriptionOptional')}>
            {(id) => (
              <textarea
                id={id}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={2000}
                rows={2}
                placeholder={t('dnsSecurityAddDnsIntegrationModal.placeholders.description')}
                className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
              />
            )}
          </Field>

          {provider === 'pihole' && (
            <Field label={t('dnsSecurityAddDnsIntegrationModal.fields.piholeVersion')}>
              {(id) => (
                <>
                  <select
                    id={id}
                    value={config.piholeVersion ?? 'v5'}
                    onChange={(e) => setConfig((prev) => ({ ...prev, piholeVersion: e.target.value as PiholeVersion }))}
                    className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                  >
                    <option value="v5">{t('dnsSecurityAddDnsIntegrationModal.piholeVersions.v5')}</option>
                    <option value="v6">{t('dnsSecurityAddDnsIntegrationModal.piholeVersions.v6')}</option>
                  </select>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('dnsSecurityAddDnsIntegrationModal.providers.pihole.versionHelp')}
                  </p>
                </>
              )}
            </Field>
          )}

          <Field label={t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${apiKeySpec.labelKey}`)}>
            {(id) => (
              <input
                id={id}
                type={apiKeySpec.secret ? 'password' : 'text'}
                autoComplete={apiKeySpec.secret ? 'new-password' : 'off'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                required
                placeholder={t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${apiKeySpec.placeholderKey}`)}
                className="h-9 w-full rounded-md border bg-background px-2 text-sm font-mono"
              />
            )}
          </Field>

          {spec.apiSecret && (
            <Field label={t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${spec.apiSecret.labelKey}`)}>
              {(id) => (
                <input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  value={apiSecret}
                  onChange={(e) => setApiSecret(e.target.value)}
                  required
                  placeholder={t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${spec.apiSecret!.placeholderKey}`)}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm font-mono"
                />
              )}
            </Field>
          )}

          {spec.configFields?.map((field) => (
            <Field key={field.key} label={t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${field.labelKey}`)}>
              {(id) => (
                <input
                  id={id}
                  type={field.type ?? 'text'}
                  value={config[field.key] ?? ''}
                  onChange={(e) => updateConfig(field.key, e.target.value)}
                  placeholder={t(/* i18n-dynamic */ `dnsSecurityAddDnsIntegrationModal.${field.placeholderKey}`)}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                />
              )}
            </Field>
          ))}

          <Field label={t('dnsSecurityAddDnsIntegrationModal.fields.syncIntervalOptional')}>
            {(id) => (
              <>
                <input
                  id={id}
                  type="number"
                  min={SYNC_INTERVAL.min}
                  max={SYNC_INTERVAL.max}
                  step={1}
                  value={syncInterval}
                  onChange={(e) => setSyncInterval(e.target.value)}
                  aria-describedby={`${id}-hint`}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                />
                <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">
                  {t('dnsSecurityAddDnsIntegrationModal.fields.syncIntervalHint', SYNC_INTERVAL)}
                </p>
              </>
            )}
          </Field>

          {error && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={requestClose}
              className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              {t('dnsSecurityAddDnsIntegrationModal.actions.cancel')}
            </button>
            <button
              type="submit"
              disabled={submitting || !name.trim() || !apiKey.trim() || fleet.needsOrgSelection}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {submitting
                ? t('dnsSecurityAddDnsIntegrationModal.actions.adding')
                : t('dnsSecurityAddDnsIntegrationModal.actions.addIntegration')}
            </button>
          </div>
        </form>
      </div>
      {discardDialog}
    </Dialog>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  // Render-prop: gives the child the auto-generated `id` so the label's
  // htmlFor binding works for assistive tech AND for testing-library's
  // getByLabelText (which requires explicit for/id pairing or nested
  // form-control association — render-prop avoids the latter being
  // ambiguous when the Field also renders helper text).
  children: (id: string) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="block">
      <label htmlFor={id} className="mb-1 block text-sm font-medium">
        {label}
      </label>
      {children(id)}
    </div>
  );
}
