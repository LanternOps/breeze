import { useTranslation } from 'react-i18next';
import type { TimeSyncHealth } from '@breeze/shared';
import { formatNumber } from '../../../lib/i18n/format';
import { useOpensRecords } from '../../../hooks/useOpensRecords';
import { EntityLink } from '../../shared/EntityLink';
import { MissingValue } from '../../shared/states/MissingValue';
import { deviceLabelWithHostname } from '../../../lib/deviceDisplayLabel';
import type { FleetTimeDomainSummary } from './fleetTypes';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
const HEALTH_COLUMNS = ['critical', 'warning', 'unknown', 'healthy'] as const;
/** The domains of the report, each with its numbers over all of its devices. */
export default function DomainGroupView({
  domains,
  busy = false,
  devicesHref,
}: {
  domains: FleetTimeDomainSummary[];
  /** The next rows are being read. */
  busy?: boolean;
  /** The list of exactly the devices that a number counts. */
  devicesHref: (domain: FleetTimeDomainSummary, health?: TimeSyncHealth) => string;
}) {
  const { t } = useTranslation('devices');
  const opens = useOpensRecords();
  const th = 'p-3 text-xs font-medium text-muted-foreground';
  const number = (domain: FleetTimeDomainSummary, count: number, name: string, health?: TimeSyncHealth) =>
    count === 0 ? (
      <span className="text-muted-foreground">0</span>
    ) : (
      <a
        className="text-primary underline"
        href={devicesHref(domain, health)}
        onClick={(event) => claimSamePageHashClick(event)}
        data-testid={`time-domain-${health ?? 'devices'}`}
        aria-label={t('timeFleet.openDevices', {
          domain: domain.domainDns ?? t('timeFleet.noDomain'),
          name,
          shown: formatNumber(count),
        })}
      >
        {formatNumber(count)}
      </a>
    );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" aria-busy={busy ? true : undefined}>
        <thead className="bg-muted/40">
          <tr>
            {(['domain', 'organization', 'source'] as const).map((key) => (
              <th key={key} scope="col" className={`${th} text-left`}>
                {t(/* i18n-dynamic */ `timeFleet.${key}`)}
              </th>
            ))}
            <th scope="col" className={`${th} text-right`}>{t('timeFleet.list')}</th>
            {HEALTH_COLUMNS.map((health) => (
              <th key={health} scope="col" className={`${th} text-right`}>
                {t(/* i18n-dynamic */ `timeFleet.healthLabels.${health}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={busy ? 'opacity-60' : undefined}>
          {domains.map((domain) => (
            <tr
              key={`${domain.orgId}:${domain.domainDns ?? ''}`}
              data-testid="time-domain-row"
              className="border-t border-border"
            >
              <td className="p-3 font-medium">{domain.domainDns ?? t('timeFleet.noDomain')}</td>
              <td className="p-3"><EntityLink kind="org" id={opens.org ? domain.orgId : ''} name={domain.orgName} tone="muted" /></td>
              <td className="p-3" data-testid="time-domain-source">
                {domain.pdc ? (
                  <>
                    {domain.pdc.view.status?.source ?? <MissingValue reason="notReported" />}
                    <div className="text-xs text-muted-foreground">
                      {t('timeFleet.readFromPdc')}{' '}
                      <a className="text-primary underline" href={`/devices/${domain.pdc.deviceId}`}>
                        {deviceLabelWithHostname(domain.pdc.displayName, domain.pdc.hostname)}
                      </a>
                    </div>
                  </>
                ) : domain.pdcExpected ? (
                  <span className="text-warning" data-testid="time-pdc-warning">
                    {t('timeFleet.pdcMissing')}
                  </span>
                ) : (
                  <MissingValue reason={domain.domainDns === null ? 'notApplicable' : 'notReported'} />
                )}
              </td>
              <td className="p-3 text-right tabular-nums">
                {number(domain, domain.devices, t('timeFleet.list'))}
              </td>
              {HEALTH_COLUMNS.map((health) => (
                <td key={health} className="p-3 text-right tabular-nums">
                  {number(domain, domain.health[health], t(/* i18n-dynamic */ `timeFleet.healthLabels.${health}`), health)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
