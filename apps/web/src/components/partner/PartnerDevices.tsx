import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import { HostedDeviceList } from '../devices/DevicesPage';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states/MissingValue';
import type { PartnerOrganization } from './partnerPortfolio';

const PARTNER_DEVICES_LIST_ID = 'partner.devices';
const DEFAULT_COLUMNS = ['hostname', 'organization', 'site', 'status', 'attention', 'securityScore', 'lastSeen'];
/** The page covers every organization, whatever the header names. */
const EVERY_ORGANIZATION: DeviceListContext = { scope: 'all' };

/** The devices of all organizations, on the shared device list with every action of the Devices list. */
export default function PartnerDevices({ organizations }: { organizations: PartnerOrganization[] }) {
  const { t } = useTranslation('common');
  const columns = useMemo<ListColumn<DeviceRow>[]>(() => {
    const scores = new Map(organizations.flatMap((org) => org.deviceScores.map((d) => [d.id, d.securityScore] as const)));
    return [{
      id: 'securityScore',
      label: t('longTail.partner.PartnerDashboard.securityScore'),
      card: 'field',
      cell: (row) => {
        const score = scores.get(row.id);
        return score === undefined ? <MissingValue reason="notReported" /> : `${formatNumber(score)}/100`;
      },
    }];
  }, [organizations, t]);

  return (
    <section className="space-y-3" aria-labelledby="partner-devices-heading">
      <h2 id="partner-devices-heading" className="text-lg font-semibold">
        {t('longTail.partner.PartnerDashboard.devicesAcrossOrganizations')}
      </h2>
      <HostedDeviceList
        context={EVERY_ORGANIZATION}
        list={{
          listId: PARTNER_DEVICES_LIST_ID,
          hashPrefix: 'devices',
          label: t('longTail.partner.PartnerDashboard.devicesAcrossOrganizations'),
          extraColumns: columns,
          defaultColumns: DEFAULT_COLUMNS,
          testId: 'partner-devices-list',
        }}
      />
    </section>
  );
}
