import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/utils';
import { useDeviceConnect } from '../remote/useDeviceConnect';
import { IncidentDeviceRow } from './IncidentDeviceRow';
import { useDeviceFacts } from './useDeviceNames';

const FIRST_SHOWN = 10;
const MORE_STEP = 50;

/** Every device the incident record names, whether or not it was isolated. */
export function IncidentAffectedDevices({
  deviceIds,
  orgId,
  read,
}: {
  deviceIds: string[];
  /** The organization of the incident. */
  orgId: string | null;
  /** Changes with each read of the record; a failed name lookup is then tried again. */
  read: unknown;
}) {
  const { t } = useTranslation('common');
  const [limit, setLimit] = useState(FIRST_SHOWN);
  const ids = [...new Set(deviceIds)];
  const shown = ids.slice(0, limit);
  const factsOf = useDeviceFacts(shown, orgId, read, true);
  const connect = useDeviceConnect();

  return (
    <section
      aria-labelledby="incident-affected-devices-heading"
      className="rounded-lg border bg-card p-4"
      data-testid="incident-affected-devices"
    >
      <h2 id="incident-affected-devices-heading" className="text-sm font-medium">
        {t('longTail.incidents.IncidentDetailPage.affectedDevices.heading', { total: formatNumber(ids.length) })}
      </h2>
      {ids.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">
          {t('longTail.incidents.IncidentDetailPage.affectedDevices.none')}
        </p>
      ) : (
        <ul className="mt-2 divide-y text-sm">
          {shown.map((id) => (
            <IncidentDeviceRow key={id} deviceId={id} facts={factsOf(id)} onConnect={connect.open} />
          ))}
        </ul>
      )}
      {shown.length < ids.length && (
        <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span>
            {t('longTail.incidents.IncidentDetailPage.affectedDevices.shownOfTotal', {
              shown: formatNumber(shown.length),
              total: formatNumber(ids.length),
            })}
          </span>
          <button
            type="button"
            onClick={() => setLimit((current) => current + MORE_STEP)}
            className="text-primary hover:underline"
          >
            {t('longTail.incidents.IncidentDetailPage.affectedDevices.showMore')}
          </button>
        </div>
      )}
      {connect.dialog}
    </section>
  );
}
