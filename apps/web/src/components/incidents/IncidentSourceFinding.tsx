import { useTranslation } from 'react-i18next';
import type { FilterCondition } from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '@/stores/orgStore';
import { edrHash, type EdrTab } from '../security/edr/edrFilter';
import { certainFinding, readFindings, type NamedSource } from '../security/edr/sourceMatch';
import ReadFailed from '../shared/ReadFailed';
import { useRead } from '../shared/states';
import type { Incident } from './incidentRecord';

const is = (field: string, value: string): FilterCondition => ({ field, operator: 'equals', value });
/** What the search of the findings takes. */
const SEARCH_MAX = 200;

/** The tab of a finding that is known by its provider's id, and the start of the title that promoting it gave the incident. */
const SOURCES: Record<NamedSource, { tab: EdrTab; titleStart: string }> = {
  s1_threat: { tab: 'sentinelone', titleStart: 'SentinelOne: ' },
  huntress_incident: { tab: 'huntress', titleStart: 'Huntress: ' },
};

const pageOf = (tab: EdrTab, orgId: string, { name, open, all }: { name?: string | null; open?: string; all?: boolean }) =>
  `/security/edr#${edrHash(tab, {
    conditions: [is('organization', orgId), ...(all ? [is('status', 'all')] : [])],
    search: name?.slice(0, SEARCH_MAX).trim() || undefined,
    open,
  })}`;

const LINK = 'text-sm font-medium text-primary hover:underline';

/** A finding of SentinelOne or Huntress: it is looked for first, since the id of its provider can occur twice. */
function NamedFinding({ incident, type, orgId, kind }: { incident: Incident; type: NamedSource; orgId: string; kind: string }) {
  const { t } = useTranslation('common');
  const { sourceRef, affectedDevices, title } = incident;
  const { tab, titleStart } = SOURCES[type];
  const { data, error, loading, reload } = useRead(
    JSON.stringify([type, orgId, sourceRef, affectedDevices]),
    async (_key, signal) => {
      const { rows, complete } = await readFindings(type, orgId, signal);
      return { finding: certainFinding({ orgId, sourceRef, affectedDevices }, rows, complete) };
    },
  );
  if (data?.finding) {
    return <a href={pageOf(tab, orgId, { name: data.finding.name, open: data.finding.id })} className={LINK} data-testid="incident-source-finding-link">{kind}</a>;
  }
  const name = title.startsWith(titleStart) ? title.slice(titleStart.length) : '';
  return (
    <div className="space-y-1 text-sm" aria-busy={loading || undefined}>
      <p>{kind}</p>
      {data && (
        <>
          <p className="text-muted-foreground" data-testid="incident-source-finding-unsure">{t('longTail.incidents.IncidentDetailPage.sourceFinding.unsure')}</p>
          {/* The name that a finding without one gets in the title is not in its data. */}
          <a href={pageOf(tab, orgId, { name: name === 'Unknown threat' ? '' : name })} className={LINK} data-testid="incident-source-finding-list">
            {t('longTail.incidents.IncidentDetailPage.sourceFinding.showList')}
          </a>
        </>
      )}
      {error && (
        <ReadFailed
          variant="warning"
          message={t('longTail.incidents.IncidentDetailPage.sourceFinding.failed')}
          onRetry={reload}
          testId="incident-source-finding-error"
          retryTestId="incident-source-finding-retry"
        />
      )}
    </div>
  );
}

/** The finding that this incident was promoted from. */
export function IncidentSourceFinding({ incident }: { incident: Incident }) {
  const { t } = useTranslation('common');
  // What the lists of findings ask for.
  const canRead = usePermissions().can('devices', 'read');
  const chosenOrgId = useOrgStore((s) => s.currentOrgId);
  const { sourceType, sourceRef, orgId } = incident;
  if (!sourceRef || !orgId || (sourceType !== 'edr_detection' && sourceType !== 's1_threat' && sourceType !== 'huntress_incident')) return null;
  const kind = t(/* i18n-dynamic */ `longTail.incidents.IncidentDetailPage.sourceFinding.${sourceType}`);
  const elsewhere = chosenOrgId !== null && chosenOrgId !== orgId;
  return (
    <section className="rounded-lg border bg-card p-4" data-testid="incident-source-finding">
      <h2 className="mb-1 text-sm font-medium text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.sourceFinding.heading')}</h2>
      {!canRead || elsewhere ? (
        <p className="text-sm">{kind}</p>
      ) : sourceType === 'edr_detection' ? (
        // Its id is the one that Breeze gave it. The list leaves closed detections out until it is asked for all.
        <a href={pageOf('other-edr', orgId, { open: sourceRef, all: true })} className={LINK} data-testid="incident-source-finding-link">{kind}</a>
      ) : (
        <NamedFinding incident={incident} type={sourceType} orgId={orgId} kind={kind} />
      )}
      {canRead && elsewhere && (
        <p className="mt-1 text-sm text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.sourceFinding.elsewhere')}</p>
      )}
    </section>
  );
}
