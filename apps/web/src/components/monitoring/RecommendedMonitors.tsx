import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import { formatNumber } from '../../lib/i18n/format';
import { useOrgStore } from '../../stores/orgStore';
import { useMonitorCoverage } from './useMonitorCoverage';
import DeployMonitorDialog from './DeployMonitorDialog';
import '../../lib/i18n';

/**
 * Library "Recommended" strip (#6371, W05c2 Task 13): shipped built-in
 * monitors that are not attached to any policy the caller can see, attached
 * together with the dialog that every monitor is attached with. It stays, and
 * offers the attached ones too, while an organization in view has none of them
 * in force.
 */
type Recommendation = {
  id: string;
  name: string;
  orgId: string | null;
  partnerId: string | null;
  builtinKey?: string | null;
  attachmentCount?: number;
  enabled?: boolean;
};

/** These attach themselves to each policy that sets up a backup, so the API leaves them out as well. */
const ATTACHES_ITSELF = ['backup_missed', 'backup_failing'];
/** How many organizations are named. */
const NAMED = 3;

export default function RecommendedMonitors<Row extends Recommendation>({
  rows,
  isShown,
  ready = true,
  canAttach = true,
  onAttached,
}: {
  rows: Row[];
  /** False while the rows are not known to be current: the strip goes, and an open dialog stays with what was chosen in it. */
  ready?: boolean;
  /** False for a person whom the route that attaches would refuse. */
  canAttach?: boolean;
  /** Whether the list below shows the row under its filter. The strip attaches the others too, and says so. */
  isShown?: (row: Row) => boolean;
  onAttached: () => void;
}) {
  const { t } = useTranslation(['monitoring', 'common']);
  // Only partner-owned built-ins with a KNOWN count: an absent count is
  // "unknown", never "not deployed".
  const builtIns = rows.filter((row) => row.builtinKey && row.partnerId && !row.orgId && row.attachmentCount !== undefined);
  const attachable = builtIns.filter((row) => row.enabled !== false && !ATTACHES_ITSELF.includes(row.builtinKey!));
  // Attached, detached, switched on or off: what the organizations have may be different now.
  const attachments = builtIns.map((row) => `${row.id}:${row.attachmentCount}:${row.enabled}`).sort().join();
  const [read, setRead] = useState({ attachments, times: 0 });
  if (ready && read.attachments !== attachments) setRead({ attachments, times: read.times + 1 });
  const coverage = useMonitorCoverage({ monitors: 'recommended', enabled: ready && attachable.length > 0, refreshToken: read.times });
  const organizations = useOrgStore((s) => s.organizations);
  // Without its list an organization has no name here: then the strip gives a number.
  const organizationsUnread = useOrgStore((s) => !s.organizationsLoaded);
  const organizationsFailed = useOrgStore((s) => s.organizationsFailure !== null);
  const without = coverage.rows.filter((row) => row.watched === 'no');
  const known = without
    .flatMap(({ orgId }) => {
      const name = organizations.find((org) => org.id === orgId)?.name;
      return name ? [name] : organizationsUnread || organizationsFailed ? [] : [t('monitoring:deploy.unknownOrganization')];
    })
    .sort((a, b) => a.localeCompare(b));
  const named = known.slice(0, NAMED);
  const names = named.join(', ');
  const more = without.length - named.length;
  const candidates = builtIns.filter((row) => row.attachmentCount === 0 || (without.length > 0 && attachable.includes(row)));
  const hidden = isShown ? candidates.filter((row) => !isShown(row)).length : 0;
  // As they were when the dialog opened: the list may be read again under it.
  const [attaching, setAttaching] = useState<Row[] | null>(null);

  return (
    <>
    {ready && candidates.length > 0 && <section className="space-y-3 rounded-lg border bg-card p-4 shadow-sm" data-testid="library-recommended">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden />
            {t('monitoring:list.recommended.title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('monitoring:list.recommended.description')}</p>
          {without.length > 0 && named.length === 0 && organizationsFailed && (
            <p className="break-words text-sm" data-testid="recommended-not-attached">
              {t('monitoring:list.recommended.notAttachedUnnamed', { count: without.length, formatted: formatNumber(without.length) })}
            </p>
          )}
          {named.length > 0 && (
            <p className="break-words text-sm" data-testid="recommended-not-attached">
              {more > 0
                ? t('monitoring:list.recommended.notAttachedForMore', { count: more, names, formatted: formatNumber(more) })
                : t('monitoring:list.recommended.notAttachedFor', { names })}
            </p>
          )}
          {hidden > 0 && (
            <p className="text-sm text-muted-foreground" data-testid="recommended-hidden">
              {hidden === candidates.length
                ? t('monitoring:monitorFilters.attachesHidden', { count: hidden, formatted: formatNumber(hidden) })
                : t('monitoring:monitorFilters.attachesSomeHidden', {
                    count: hidden,
                    formatted: formatNumber(hidden),
                    total: formatNumber(candidates.length),
                  })}
            </p>
          )}
          {!canAttach && <p className="text-sm text-muted-foreground" data-testid="recommended-read-only">{t('monitoring:list.readOnly')}</p>}
        </div>
        <button
          type="button"
          data-testid="recommended-open"
          onClick={() => setAttaching(candidates)}
          disabled={!canAttach}
          className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
        >
          {t('monitoring:deploy.attachToPolicy')}
        </button>
      </div>
    </section>}
      {attaching && (
        <DeployMonitorDialog
          open
          monitors={attaching}
          onClose={() => setAttaching(null)}
          onDeployed={() => {
            setAttaching(null);
            onAttached();
          }}
        />
      )}
    </>
  );
}
