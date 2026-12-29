import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import { formatNumber } from '../../lib/i18n/format';
import DeployMonitorDialog from './DeployMonitorDialog';
import '../../lib/i18n';

/**
 * Library "Recommended" strip (#6371, W05c2 Task 13): shipped built-in
 * monitors that are not attached to any policy the caller can see, attached
 * together with the dialog that every monitor is attached with.
 */
type Recommendation = {
  id: string;
  name: string;
  orgId: string | null;
  partnerId: string | null;
  builtinKey?: string | null;
  attachmentCount?: number;
};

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
  // Only partner-owned built-ins with a KNOWN zero count: an absent count is
  // "unknown", never "not deployed".
  const candidates = rows.filter(
    (row) => row.builtinKey && row.partnerId && !row.orgId && row.attachmentCount === 0,
  );
  const hidden = isShown ? candidates.filter((row) => !isShown(row)).length : 0;
  // As they were when the dialog opened: the list may be read again under it.
  const [attaching, setAttaching] = useState<Row[] | null>(null);

  return (
    <>
    {ready && candidates.length > 0 && <section className="space-y-3 rounded-lg border bg-card p-4 shadow-sm" data-testid="library-recommended">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden />
            {t('monitoring:list.recommended.title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('monitoring:list.recommended.description')}</p>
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
