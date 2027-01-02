import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Dialog } from '../shared/Dialog';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { surfaceSyncWarning } from './syncWarning';
import { navigateTo } from '@/lib/navigation';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion, useRead } from '../shared/states';
import { readListBody, rowsIn } from '../security/readListBody';
import { useUnsavedForm } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { domainsProblem, parseDomains, providerLabel } from './dnsView';

type PolicyType = 'blocklist' | 'allowlist';

interface IntegrationOption {
  id: string;
  orgId?: string;
  name: string;
  provider: string;
}

interface AddDnsPolicyModalProps {
  onClose: () => void;
  onCreated: () => void;
}

export default function AddDnsPolicyModal({ onClose, onCreated }: AddDnsPolicyModalProps) {
  const { t } = useTranslation('security');
  const integrationsRead = useRead('/dns-security/integrations', async (url, signal) => {
    const body = await readListBody<{ data?: IntegrationOption[]; integrations?: IntegrationOption[] }>(
      await fetchWithAuth(url, { signal }),
    );
    return rowsIn(body.data ?? body.integrations);
  });
  const integrations = integrationsRead.data;
  const [chosenId, setIntegrationId] = useState('');
  // With one organization in view the header says whose the policy will be. Otherwise the list
  // says it, and of several integrations the person chooses: the first could be another customer's.
  const { scope } = useOrgScope();
  const oneOrganization = scope === 'org';
  const organizations = useOrgStore((s) => s.organizations);
  // Their names come from another read: no choice before it has ended.
  const namesPending = useOrgStore((s) => !s.organizationsLoaded && s.organizationsFailure === null) && scope === 'all';
  const starting = oneOrganization || integrations?.length === 1 ? integrations?.[0]?.id : undefined;
  // One that a later read no longer holds is not chosen any more.
  const integrationId = integrations?.find((it) => it.id === chosenId)?.id ?? starting ?? '';
  const optionLabel = (it: IntegrationOption) => {
    const label = `${it.name} (${providerLabel(it.provider, t)})`;
    if (oneOrganization) return label;
    return `${organizations.find((org) => org.id === it.orgId)?.name ?? t('common:stateParts.missing.unknown')} · ${label}`;
  };
  const [name, setName] = useState('');
  const [type, setType] = useState<PolicyType>('blocklist');
  const [description, setDescription] = useState('');
  const [domainsText, setDomainsText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = [name, description, domainsText].some((text) => text.trim() !== '');
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty,
    busy: submitting,
    onClose,
  });

  const integrationFieldId = useId();
  const nameFieldId = useId();
  const typeFieldId = useId();
  const descFieldId = useId();
  const domainsFieldId = useId();

  // The integrations come after the window has opened on the name, the first field there was.
  // Nobody who pressed a key or a field since is moved: letters typed in the list choose in it.
  const integrationField = useRef<HTMLSelectElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const touched = useRef(false);
  const toChoose = integrations !== null && integrations.length > 0 && !namesPending && integrationId === '';
  useEffect(() => {
    if (toChoose && !touched.current && nameField.current?.value === '' && document.activeElement === nameField.current) integrationField.current?.focus();
  }, [toChoose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!integrationId) {
      setError(t('dnsSecurityAddDnsPolicyModal.messages.pickIntegrationFirst'));
      return;
    }
    const names = parseDomains(domainsText);
    const problem = domainsProblem(names, t);
    setError(problem);
    if (problem) return;
    const domains = names.map((domain) => ({ domain }));
    setSubmitting(true);

    try {
      const result = await runAction({
        request: () => fetchWithAuth('/dns-security/policies', {
          method: 'POST',
          body: JSON.stringify({
            integrationId,
            name: name.trim(),
            description: description.trim() || undefined,
            type,
            domains: domains.length > 0 ? domains : undefined,
            isActive: true,
          }),
        }),
        errorFallback: t('dnsSecurityAddDnsPolicyModal.messages.createFailed'),
        successMessage: t('dnsSecurityAddDnsPolicyModal.messages.createSuccess', { name }),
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
        setError(err instanceof Error ? err.message : t('dnsSecurityAddDnsPolicyModal.messages.networkError'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onClose={requestClose}
      title={t('dnsSecurityAddDnsPolicyModal.title')}
      maxWidth="lg"
      className="p-6 max-h-[90vh] overflow-y-auto"
    >
      <div className="relative">
        <h2 className="text-lg font-semibold">{t('dnsSecurityAddDnsPolicyModal.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('dnsSecurityAddDnsPolicyModal.description')}
        </p>

        <form onSubmit={handleSubmit} onKeyDownCapture={() => { touched.current = true; }} onPointerDownCapture={() => { touched.current = true; }} className="mt-4 space-y-4">
          <div>
            <label htmlFor={integrationFieldId} className="mb-1 block text-sm font-medium">
              {t('dnsSecurityAddDnsPolicyModal.fields.integration')}
            </label>
            <StateRegion label={t('dnsSecurityAddDnsPolicyModal.fields.integration')}>
            {integrationsRead.error?.kind === 'forbidden' ? (
              <p role="alert" className="text-xs text-destructive" data-testid="dns-policy-integrations-denied">
                {t('dnsSecurityAddDnsPolicyModal.messages.integrationsDenied')}
              </p>
            ) : integrationsRead.error ? (
              <ReadFailed
                message={t('dnsSecurityAddDnsPolicyModal.messages.loadIntegrationsFailed')}
                onRetry={integrationsRead.reload}
                testId="dns-policy-integrations-failed"
                retryTestId="dns-policy-integrations-retry"
              />
            ) : integrations === null || (namesPending && integrations.length > 0) ? (
              <p className="text-xs text-muted-foreground" data-state-loading="">{t('dnsSecurityAddDnsPolicyModal.loadingIntegrations')}</p>
            ) : integrations.length === 0 ? (
              <p className="text-xs text-destructive">
                {t('dnsSecurityAddDnsPolicyModal.noIntegrations')}
              </p>
            ) : (
              <select
                ref={integrationField}
                id={integrationFieldId}
                value={integrationId}
                onChange={(e) => setIntegrationId(e.target.value)}
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              >
                {!starting && (
                  <option value="" disabled>{t('dnsSecurityAddDnsPolicyModal.messages.pickIntegrationFirst')}</option>
                )}
                {integrations.map((it) => (
                  <option key={it.id} value={it.id}>{optionLabel(it)}</option>
                ))}
              </select>
            )}
            </StateRegion>
          </div>

          <div>
            <label htmlFor={nameFieldId} className="mb-1 block text-sm font-medium">
              {t('dnsSecurityAddDnsPolicyModal.fields.policyName')}
            </label>
            <input
              ref={nameField}
              id={nameFieldId}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={200}
              required
              placeholder={t('dnsSecurityAddDnsPolicyModal.placeholders.policyName')}
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor={typeFieldId} className="mb-1 block text-sm font-medium">
              {t('dnsSecurityAddDnsPolicyModal.fields.type')}
            </label>
            <select
              id={typeFieldId}
              value={type}
              onChange={(e) => setType(e.target.value as PolicyType)}
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            >
              <option value="blocklist">{t('dnsSecurityAddDnsPolicyModal.policyTypes.blocklist')}</option>
              <option value="allowlist">{t('dnsSecurityAddDnsPolicyModal.policyTypes.allowlist')}</option>
            </select>
          </div>

          <div>
            <label htmlFor={descFieldId} className="mb-1 block text-sm font-medium">
              {t('dnsSecurityAddDnsPolicyModal.fields.descriptionOptional')}
            </label>
            <textarea
              id={descFieldId}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={2000}
              rows={2}
              className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
            />
          </div>

          <div>
            <label htmlFor={domainsFieldId} className="mb-1 block text-sm font-medium">
              {t('dnsSecurityAddDnsPolicyModal.fields.initialDomainsOptional')}
              <span className="ml-1 font-normal text-muted-foreground">
                {t('dnsSecurityAddDnsPolicyModal.initialDomainsHelp')}
              </span>
            </label>
            <textarea
              id={domainsFieldId}
              value={domainsText}
              onChange={(e) => setDomainsText(e.target.value)}
              rows={4}
              placeholder={t('dnsSecurityAddDnsPolicyModal.placeholders.domains')}
              className="w-full rounded-md border bg-background px-2 py-1.5 font-mono text-xs"
            />
          </div>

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
              {t('dnsSecurityAddDnsPolicyModal.actions.cancel')}
            </button>
            <button
              type="submit"
              disabled={submitting || !name.trim() || !integrationId || namesPending}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {submitting
                ? t('dnsSecurityAddDnsPolicyModal.actions.creating')
                : t('dnsSecurityAddDnsPolicyModal.actions.createPolicy')}
            </button>
          </div>
        </form>
      </div>
      {discardDialog}
    </Dialog>
  );
}
