import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Trash2, ListChecks } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { surfaceSyncWarning } from './syncWarning';
import { navigateTo } from '@/lib/navigation';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { useCloseWhenSiteLimited, useSiteLimit } from '@/lib/siteLimit';
import { useHashParams } from '@/lib/useHashParams';
import { writeHashKeys } from '@/lib/hashParams';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { QuestionOrganization } from '../shared/QuestionOrganization';
import HashLink from '../shared/HashLink';
import { useListFocus } from '../shared/list/useListFocus';
import { ReadRegion, useRead } from '../shared/states';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { useUnsavedForm } from '../settings/unsavedForms';
import { readListBody, rowsIn } from '../security/readListBody';
import AddDnsPolicyModal from './AddDnsPolicyModal';
import { DnsListFilter, useDnsListFilter } from './DnsListFilter';
import { DNS_TABS, domainsProblem, parseDomains } from './dnsView';

type PolicyType = 'blocklist' | 'allowlist';

interface PolicyDomain {
  domain: string;
  reason?: string;
  addedAt?: string;
  addedBy?: string;
}

interface Policy {
  id: string;
  orgId: string;
  integrationId: string;
  integrationName: string;
  provider: string;
  name: string;
  description: string | null;
  type: PolicyType;
  domains: PolicyDomain[];
  categories: string[] | null;
  isActive: boolean;
  syncStatus: string | null;
  /** The last time a sync succeeded, also when the latest one failed. */
  lastSynced: string | null;
  /** Why the latest sync failed, in words the server cleared for the tenant. */
  syncError?: string | null;
}

const NO_ROWS: Policy[] = [];

/** Whether the policy, as it is now, reached the DNS provider. */
function PolicySyncState({ policy }: { policy: Policy }) {
  const { t } = useTranslation('security');
  const state =
    policy.syncStatus === 'synced' || policy.syncStatus === 'pending' || policy.syncStatus === 'error'
      ? policy.syncStatus
      : 'unknown';
  const lastSynced = policy.lastSynced
    ? t('dnsSecurityDnsSecurityPoliciesTab.sync.lastSynced', { time: formatDateTime(policy.lastSynced) })
    : t('dnsSecurityDnsSecurityPoliciesTab.sync.never');
  const chip = 'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium';
  return (
    <div
      className="mt-1 text-xs text-muted-foreground"
      data-testid={`dns-policy-sync-${policy.id}`}
      data-sync-state={state}
    >
      {state === 'synced' &&
        (policy.lastSynced
          ? t('dnsSecurityDnsSecurityPoliciesTab.sync.syncedAt', { time: formatDateTime(policy.lastSynced) })
          : t('dnsSecurityDnsSecurityPoliciesTab.sync.synced'))}
      {state === 'unknown' && t('dnsSecurityDnsSecurityPoliciesTab.sync.unknown')}
      {(state === 'pending' || state === 'error') && (
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid={`dns-policy-sync-chip-${policy.id}`}
            className={`${chip} ${
              state === 'error'
                ? 'border-destructive/30 bg-destructive/15 text-destructive-ink'
                : 'border-warning/30 bg-warning/15 text-warning-ink'
            }`}
          >
            {state === 'error'
              ? t('dnsSecurityDnsSecurityPoliciesTab.sync.failed')
              : t('dnsSecurityDnsSecurityPoliciesTab.sync.pending')}
          </span>
          <span>{lastSynced}</span>
        </div>
      )}
      {state === 'error' && policy.syncError && (
        <p className="mt-1 break-words">
          {t('dnsSecurityDnsSecurityPoliciesTab.sync.reason', { reason: policy.syncError })}
        </p>
      )}
    </div>
  );
}

export default function DnsSecurityPoliciesTab() {
  const { t } = useTranslation('security');
  const [showAddModal, setShowAddModal] = useState(false);
  const siteLimited = useSiteLimit() === 'limited';
  const mayChange = usePermissions().can('organizations', 'write') && !siteLimited;
  const showOrg = useShowRowOrganization();
  // The open policy is in the address: `#policies&policy=<id>`.
  const address = useHashParams(DNS_TABS);
  const [params, setParams] = address;
  const expandedId = params?.policy?.[0] ?? null;
  // What was typed stays with its policy, also while another one is open.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  useUnsavedForm(mayChange && Object.values(drafts).some((text) => text.trim() !== ''));
  const setDraft = (policyId: string, text: string) => setDrafts((prev) => ({ ...prev, [policyId]: text }));
  const [problem, setProblem] = useState<{ policyId: string; text: string } | null>(null);
  const [removing, setRemoving] = useState<{ policy: Policy; domain: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [changedId, setChangedId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, t('dnsSecurityDnsSecurityPoliciesTab.title'));
  useCloseWhenSiteLimited(siteLimited, showAddModal || removing !== null || problem !== null || Object.keys(drafts).length > 0, () => {
    setShowAddModal(false);
    setRemoving(null);
    setProblem(null);
    setDrafts({});
  });

  const read = useRead(
    '/dns-security/policies',
    async (url, signal) => rowsIn((await readListBody<{ data?: Policy[] }>(await fetchWithAuth(url, { signal }))).data),
    { keepOnFailure: (rows) => rows.length > 0 },
  );
  const filter = useDnsListFilter(address, read.data ?? NO_ROWS, (policy) => policy.syncStatus === 'error'
    // A change makes it wait for its sync: it stays until it is closed, with what is typed into it.
    || (policy.id === changedId && policy.id === expandedId));

  /**
   * Apply add/remove changes to a policy's domain list. Both inputs are
   * arrays so a single PATCH can do bulk paste + bulk delete atomically.
   * Answers whether the server took them.
   */
  const patchDomains = async (
    policyId: string,
    delta: { add?: PolicyDomain[]; remove?: string[] }
  ): Promise<boolean> => {
    setBusy(true);
    try {
      const result = await runAction({
        request: () => fetchWithAuth(`/dns-security/policies/${policyId}/domains`, {
          method: 'PATCH',
          body: JSON.stringify(delta),
        }),
        errorFallback: t('dnsSecurityDnsSecurityPoliciesTab.messages.updateDomainsFailed'),
        successMessage: t('dnsSecurityDnsSecurityPoliciesTab.messages.domainsUpdated'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      surfaceSyncWarning(result);
      setChangedId(policyId);
      read.reload();
      return true;
    } catch (err) {
      // runAction already surfaced a toast, or the login page takes over.
      if (!(err instanceof ActionError)) throw err;
      return false;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Add domains from the editor. Accepts a single domain OR a bulk paste
   * (newline / comma / whitespace separated), less what the list already
   * holds. What cannot be sent is said, and the text stays until it is saved.
   */
  const handleAddDomains = async (policy: Policy) => {
    const typed = drafts[policy.id] ?? '';
    const existing = new Set(policy.domains.map((d) => d.domain.toLowerCase()));
    const incoming = parseDomains(typed).filter((domain) => !existing.has(domain));
    const text = incoming.length === 0 ? t('dnsSecurityDnsSecurityPoliciesTab.problems.allListed') : domainsProblem(incoming, t);
    setProblem(text ? { policyId: policy.id, text } : null);
    if (text) return;
    if (!(await patchDomains(policy.id, { add: incoming.map((domain) => ({ domain })) }))) return;
    // Text typed while the request ran was not part of it.
    setDrafts((prev) => (prev[policy.id] === typed ? { ...prev, [policy.id]: '' } : prev));
  };

  const removeDomain = async () => {
    if (removing && (await patchDomains(removing.policy.id, { remove: [removing.domain] }))) setRemoving(null);
  };

  return (
    <div ref={rootRef} className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-medium">{t('dnsSecurityDnsSecurityPoliciesTab.title')}</h2>
        {mayChange && (
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" />
            {t('dnsSecurityDnsSecurityPoliciesTab.actions.newPolicy')}
          </button>
        )}
      </div>

      <ReadRegion
        read={read}
        label={t('dnsSecurityDnsSecurityPoliciesTab.title')}
        errorTitle={t('dnsSecurityDnsSecurityPoliciesTab.messages.loadFailed')}
        layout="rows"
        testId="dns-policies"
      >
        {(policies) => policies.length === 0 ? (
        <div className="rounded-md border border-dashed bg-card px-4 py-8 text-center">
          <ListChecks className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="mt-2 text-sm font-medium">{t('dnsSecurityDnsSecurityPoliciesTab.empty.title')}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('dnsSecurityDnsSecurityPoliciesTab.empty.description')}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <DnsListFilter filter={filter} list="policies" />
          {filter.found.map((policy) => {
            const isExpanded = expandedId === policy.id;
            return (
              <div key={policy.id} data-focus-row={policy.id} className="rounded-md border bg-card">
                <div className="px-4 pb-3 hover:bg-muted/30">
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() => setParams({ policy: isExpanded ? null : policy.id })}
                    className="flex w-full items-center justify-between gap-3 pt-3 text-left"
                  >
                    <span className="min-w-0 break-words text-sm font-medium">
                      {policy.name}{' '}
                      <span
                        className={`ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                          policy.type === 'blocklist'
                            ? 'bg-destructive/15 text-destructive-ink'
                            : 'bg-success/15 text-success-ink'
                        }`}
                      >
                        {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityPoliciesTab.policyTypes.${policy.type}`)}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {isExpanded
                        ? t('dnsSecurityDnsSecurityPoliciesTab.actions.hide')
                        : mayChange
                          ? t('dnsSecurityDnsSecurityPoliciesTab.actions.editDomains')
                          : t('dnsSecurityDnsSecurityPoliciesTab.actions.showDomains')}
                    </span>
                  </button>
                  <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                    {showOrg && <><RowOrganization orgId={policy.orgId} /><span aria-hidden="true">·</span></>}
                    <HashLink
                      hash={writeHashKeys('#integrations', { integration: [policy.integrationId] }, DNS_TABS)}
                      className="hover:text-foreground hover:underline"
                    >
                      {policy.integrationName}
                    </HashLink>
                    <span aria-hidden="true">·</span>
                    <span>{t('dnsSecurityDnsSecurityPoliciesTab.domainCount', { count: policy.domains.length })}</span>
                  </div>
                  <PolicySyncState policy={policy} />
                </div>

                {isExpanded && (
                  <div className="border-t px-4 py-3 space-y-3">
                    {policy.domains.length === 0 ? (
                      <p className="text-xs text-muted-foreground italic">{t('dnsSecurityDnsSecurityPoliciesTab.noDomains')}</p>
                    ) : (
                      <ul className="space-y-1 max-h-64 overflow-y-auto rounded border bg-muted/20 p-2 text-sm">
                        {policy.domains.map((d) => (
                          <li key={d.domain} className="flex items-center justify-between gap-2 px-2 py-1">
                            <span className="min-w-0 break-all font-mono text-xs">{d.domain}</span>
                            {mayChange && <button
                              type="button"
                              onClick={() => setRemoving({ policy, domain: d.domain })}
                              disabled={busy}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-destructive hover:bg-destructive/10 disabled:opacity-50"
                              aria-label={t('dnsSecurityDnsSecurityPoliciesTab.actions.removeDomain', { domain: d.domain })}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>}
                          </li>
                        ))}
                      </ul>
                    )}

                    {mayChange && <div className="space-y-1">
                      <label className="block text-xs font-medium" htmlFor={`add-domains-${policy.id}`}>
                        {t('dnsSecurityDnsSecurityPoliciesTab.fields.addDomains')}
                        <span className="ml-1 font-normal text-muted-foreground">
                          {t('dnsSecurityDnsSecurityPoliciesTab.addDomainsHelp')}
                        </span>
                      </label>
                      <textarea
                        id={`add-domains-${policy.id}`}
                        rows={3}
                        value={drafts[policy.id] ?? ''}
                        onChange={(e) => setDraft(policy.id, e.target.value)}
                        placeholder={t('dnsSecurityDnsSecurityPoliciesTab.placeholders.domains')}
                        className="w-full rounded-md border bg-background px-2 py-1.5 font-mono text-xs"
                      />
                      {problem?.policyId === policy.id && (
                        <p role="alert" className="break-words text-xs text-destructive-ink">{problem.text}</p>
                      )}
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleAddDomains(policy)}
                          disabled={busy || !drafts[policy.id]?.trim()}
                          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          {t('dnsSecurityDnsSecurityPoliciesTab.actions.add')}
                        </button>
                      </div>
                    </div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        )}
      </ReadRegion>

      <ConfirmDialog
        open={mayChange && removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => void removeDomain()}
        isLoading={busy}
        title={t('dnsSecurityDnsSecurityPoliciesTab.removeQuestion.title')}
        message={removing && (
          // A domain is one long word: it breaks where the dialog ends.
          <span className="[overflow-wrap:anywhere]">
            {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityPoliciesTab.removeQuestion.${removing.policy.type}`, {
              domain: removing.domain, policy: removing.policy.name, integration: removing.policy.integrationName,
            })}
            <QuestionOrganization orgId={removing.policy.orgId} />
          </span>
        )}
        confirmLabel={t('dnsSecurityDnsSecurityPoliciesTab.removeQuestion.title')}
        confirmTestId="dns-policy-remove-domain-confirm"
      />

      {mayChange && showAddModal && (
        <AddDnsPolicyModal
          onClose={() => setShowAddModal(false)}
          onCreated={read.reload}
        />
      )}
    </div>
  );
}
