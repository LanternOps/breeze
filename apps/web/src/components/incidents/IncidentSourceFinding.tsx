import { useTranslation } from 'react-i18next';
import type { FilterCondition } from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '@/stores/orgStore';
import { edrHash, type EdrTab } from '../security/edr/edrFilter';
import type { Incident } from './incidentRecord';

type SourceType = NonNullable<Incident['sourceType']>;

const is = (field: string, value: string): FilterCondition => ({ field, operator: 'equals', value });
/** What the search of the findings takes. */
const SEARCH_MAX = 200;

/** The tab of the finding, and the start of the title that promoting it gave the incident. */
const SOURCES: Record<SourceType, { tab: EdrTab; titleStart?: string }> = {
  s1_threat: { tab: 'sentinelone', titleStart: 'SentinelOne: ' },
  huntress_incident: { tab: 'huntress', titleStart: 'Huntress: ' },
  edr_detection: { tab: 'other-edr' },
};

/** The EDR page with this finding open, in a list narrow enough to find it: its organization, and its name where the list can be searched. */
export function sourceFindingHref({ sourceType, sourceRef, orgId, title }: Incident): string | null {
  const source = sourceType && Object.prototype.hasOwnProperty.call(SOURCES, sourceType) ? SOURCES[sourceType] : null;
  if (!source || !sourceRef || !orgId) return null;
  const { tab, titleStart } = source;
  const name = titleStart && title.startsWith(titleStart) ? title.slice(titleStart.length) : '';
  return `/security/edr#${edrHash(tab, {
    // The other providers' list leaves closed detections out until it is asked for all.
    conditions: [is('organization', orgId), ...(tab === 'other-edr' ? [is('status', 'all')] : [])],
    // The name that a finding without one gets in the title is not in its data.
    search: name === 'Unknown threat' ? undefined : name.slice(0, SEARCH_MAX).trim() || undefined,
    open: sourceRef,
  })}`;
}

/** The finding that this incident was promoted from. */
export function IncidentSourceFinding({ incident }: { incident: Incident }) {
  const { t } = useTranslation('common');
  // What the lists of findings ask for.
  const canRead = usePermissions().can('devices', 'read');
  const chosenOrgId = useOrgStore((s) => s.currentOrgId);
  const href = sourceFindingHref(incident);
  if (href === null) return null;
  const kind = t(/* i18n-dynamic */ `longTail.incidents.IncidentDetailPage.sourceFinding.${incident.sourceType}`);
  const elsewhere = chosenOrgId !== null && chosenOrgId !== incident.orgId;
  return (
    <section className="rounded-lg border bg-card p-4" data-testid="incident-source-finding">
      <h2 className="mb-1 text-sm font-medium text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.sourceFinding.heading')}</h2>
      {canRead && !elsewhere ? (
        <a href={href} className="text-sm font-medium text-primary hover:underline" data-testid="incident-source-finding-link">{kind}</a>
      ) : (
        <p className="text-sm">{kind}</p>
      )}
      {canRead && elsewhere && (
        <p className="mt-1 text-sm text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.sourceFinding.elsewhere')}</p>
      )}
    </section>
  );
}
