import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';

/**
 * Which organizations have an active DNS integration, with all organizations in view.
 * `integrations` is every integration there. It draws nothing until every
 * organization is known: a part of them would give a wrong total.
 */
export default function DnsCoverage({ integrations }: { integrations: ReadonlyArray<{ orgId: string; isActive?: boolean }> }) {
  const { t } = useTranslation('security');
  const organizations = useOrgStore((s) => s.organizations);
  const known = useOrgStore((s) => s.organizationsLoaded && s.organizationsFailure === null);
  const without = useMemo(() => {
    // One that is switched off, or being deleted, covers nobody.
    const covered = new Set(integrations.filter((it) => it.isActive !== false).map((it) => it.orgId));
    return organizations.filter((org) => !covered.has(org.id)).sort((a, b) => a.name.localeCompare(b.name));
  }, [integrations, organizations]);
  if (!known || organizations.length === 0) return null;
  return (
    <div data-testid="dns-coverage" className="space-y-1 rounded-md border bg-muted/30 px-4 py-3 text-sm">
      <p className="font-medium">
        {t('dnsSecurityDnsSecurityIntegrationsTab.coverage.with', {
          covered: formatNumber(organizations.length - without.length), total: formatNumber(organizations.length),
        })}
      </p>
      <p className="text-xs text-muted-foreground">{t('dnsSecurityDnsSecurityIntegrationsTab.coverage.sites')}</p>
      {without.length > 0 && (
        <details>
          <summary className="w-fit cursor-pointer rounded-sm text-xs font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
            {t('dnsSecurityDnsSecurityIntegrationsTab.coverage.without', { total: formatNumber(without.length) })}
          </summary>
          <ul className="mt-2 flex max-h-48 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
            {without.map((org) => (
              <li key={org.id} className="min-w-0 max-w-full"><EntityLink kind="org" id={org.id} name={org.name} tone="muted" /></li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
