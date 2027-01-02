import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';

type Coverage = ReadonlyArray<{ orgId: string | null; isActive?: boolean; lastSyncStatus?: string | null }>;

/** Tells of an organization whether an integration covers it: its own, or one for all organizations. */
export function coverageOf(integrations: Coverage): (orgId: string) => boolean {
  // One that is switched off, or being deleted, covers nobody.
  const covered = new Set(integrations.filter((it) => it.isActive !== false).map((it) => it.orgId));
  return (orgId) => covered.has(null) || covered.has(orgId);
}

/**
 * Which organizations have an active DNS integration, with all organizations in view.
 * `integrations` is every integration there. It draws nothing until every
 * organization is known: a part of them would give a wrong total.
 */
export default function DnsCoverage({ integrations }: { integrations: Coverage }) {
  const { t } = useTranslation('security');
  const organizations = useOrgStore((s) => s.organizations);
  const known = useOrgStore((s) => s.organizationsLoaded && s.organizationsFailure === null);
  const without = useMemo(() => {
    const isCovered = coverageOf(integrations);
    return organizations.filter((org) => !isCovered(org.id)).sort((a, b) => a.name.localeCompare(b.name));
  }, [integrations, organizations]);
  // How many organizations the last sync failed for: each once, however many of its integrations failed.
  const failed = useMemo(() => {
    const hasFailed = coverageOf(integrations.filter((it) => it.lastSyncStatus === 'error'));
    return organizations.filter((org) => hasFailed(org.id)).length;
  }, [integrations, organizations]);
  if (!known || organizations.length === 0) return null;
  const counts = { covered: formatNumber(organizations.length - without.length), total: formatNumber(organizations.length) };
  return (
    <div data-testid="dns-coverage" className="space-y-1 rounded-md border bg-muted/30 px-4 py-3 text-sm">
      <p className="font-medium">
        {failed > 0
          ? t('dnsSecurityDnsSecurityIntegrationsTab.coverage.withFailed', { ...counts, failed: formatNumber(failed) })
          : t('dnsSecurityDnsSecurityIntegrationsTab.coverage.with', counts)}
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
