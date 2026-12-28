import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { readListBody, rowsIn } from '../security/readListBody';
import { Dialog } from '../shared/Dialog';
import HashLink from '../shared/HashLink';
import { ReadRegion, useRead } from '../shared/states';
import { surfaceSyncWarning } from './syncWarning';

export interface DomainRuleRequest {
  verdict: 'allow' | 'block';
  domain: string;
  integrationId: string;
}

interface PolicyRow {
  id: string;
  name: string;
  type: 'blocklist' | 'allowlist';
  integrationId: string;
  isActive: boolean;
  domains: Array<{ domain: string }>;
}

/** One change to one policy that lets the domain through, or stops it. */
interface Choice {
  policy: PolicyRow;
  change: 'add' | 'remove';
}

/** To allow: off a blocklist that names the domain, or onto an allowlist. To block: the reverse. */
function choicesFor({ verdict, domain, integrationId }: DomainRuleRequest, policies: PolicyRow[]): Choice[] {
  const own = policies.filter((policy) => policy.isActive && policy.integrationId === integrationId);
  const names = (policy: PolicyRow) => policy.domains.some((entry) => entry.domain.toLowerCase() === domain.toLowerCase());
  const [against, inFavour] = verdict === 'allow' ? ['blocklist', 'allowlist'] : ['allowlist', 'blocklist'];
  return [
    ...own.filter((policy) => policy.type === against && names(policy)).map((policy): Choice => ({ policy, change: 'remove' })),
    ...own.filter((policy) => policy.type === inFavour && !names(policy)).map((policy): Choice => ({ policy, change: 'add' })),
  ];
}

/** Allows or blocks the domain of an event, in a policy of the integration that reported it. */
export default function DomainRuleDialog({ request, onClose }: { request: DomainRuleRequest; onClose: () => void }) {
  const { t } = useTranslation('security');
  const headingId = useId();
  const group = useId();
  const { verdict, domain } = request;
  const [chosen, setChosen] = useState(0);
  const [saving, setSaving] = useState(false);
  const read = useRead('/dns-security/policies', async (url, signal) =>
    choicesFor(request, rowsIn((await readListBody<{ data?: PolicyRow[] }>(await fetchWithAuth(url, { signal }))).data)));
  const choice = read.data?.[chosen];

  const save = async () => {
    if (!choice || saving) return;
    setSaving(true);
    try {
      const body = choice.change === 'add' ? { add: [{ domain: domain.toLowerCase() }] } : { remove: [domain.toLowerCase()] };
      surfaceSyncWarning(await runAction({
        request: () => fetchWithAuth(`/dns-security/policies/${choice.policy.id}/domains`, { method: 'PATCH', body: JSON.stringify(body) }),
        errorFallback: t('dnsSecurityDnsSecurityPoliciesTab.messages.updateDomainsFailed'),
        successMessage: t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.done.${choice.change}`, { domain, policy: choice.policy.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      }));
      onClose();
    } catch (err) {
      // runAction said what went wrong; the choice stays for another try.
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={() => { if (!saving) onClose(); }} title="" labelledBy={headingId} maxWidth="md" className="p-6">
      <h2 id={headingId} className="break-words text-lg font-semibold">
        {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.${verdict}`, { domain })}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('dnsSecurityDnsSecurityEventsTab.rule.explain')}</p>
      <div className="mt-4">
        <ReadRegion
          read={read}
          label={t('dnsSecurityDnsSecurityPoliciesTab.title')}
          errorTitle={t('dnsSecurityDnsSecurityPoliciesTab.messages.loadFailed')}
          layout="rows"
          size="sm"
          testId="dns-rule-policies"
        >
          {(choices) => choices.length === 0 ? (
            <p className="text-sm">
              {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.none.${verdict}`)}{' '}
              <HashLink hash="#policies" className="text-primary hover:underline">{t('dnsSecurityDnsSecurityEventsTab.rule.openPolicies')}</HashLink>
            </p>
          ) : (
            <fieldset className="space-y-2" disabled={saving}>
              <legend className="sr-only">{t('dnsSecurityDnsSecurityPoliciesTab.title')}</legend>
              {choices.map(({ policy, change }, index) => (
                <label key={`${change}-${policy.id}`} className="flex items-start gap-2 text-sm">
                  <input type="radio" name={group} className="mt-0.5" checked={index === chosen} onChange={() => setChosen(index)} />
                  <span>{t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.${change}.${policy.type}`, { policy: policy.name })}</span>
                </label>
              ))}
            </fieldset>
          )}
        </ReadRegion>
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <button type="button" onClick={onClose} disabled={saving} className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50">
          {t('common:actions.cancel')}
        </button>
        {choice && (
          <button type="button" onClick={() => void save()} disabled={saving} data-testid="dns-rule-confirm" className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
            {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.confirm.${verdict}`)}
          </button>
        )}
      </div>
    </Dialog>
  );
}
