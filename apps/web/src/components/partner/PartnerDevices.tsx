import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { formatNumber } from '@/lib/i18n/format';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import { DeviceListView } from '../devices/list/DeviceListView';
import { useListDeviceActions } from '../devices/useListDeviceActions';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states/MissingValue';
import type { PartnerOrganization } from './partnerPortfolio';

const PARTNER_DEVICES_LIST_ID = 'partner.devices';
const DEFAULT_COLUMNS = ['hostname', 'organization', 'site', 'status', 'attention', 'securityScore', 'lastSeen'];
/** The page covers every organization, whatever the header names. */
const EVERY_ORGANIZATION: DeviceListContext = { scope: 'all' };

/** The devices of all organizations, on the shared device list. */
export default function PartnerDevices({ organizations }: { organizations: PartnerOrganization[] }) {
  const { t } = useTranslation('common');
  const actions = useListDeviceActions({ context: EVERY_ORGANIZATION, scopeKey: PARTNER_DEVICES_LIST_ID });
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
  const toolbarOptions = useMemo(
    () => ({ orgs: organizations.map(({ id, name }) => ({ id, name })) }),
    [organizations],
  );

  return (
    <section className="space-y-3" aria-labelledby="partner-devices-heading">
      <h2 id="partner-devices-heading" className="text-lg font-semibold">
        {t('longTail.partner.PartnerDashboard.devicesAcrossOrganizations')}
      </h2>
      <DeviceListView
        listId={PARTNER_DEVICES_LIST_ID}
        hashPrefix="devices"
        label={t('longTail.partner.PartnerDashboard.devicesAcrossOrganizations')}
        context={EVERY_ORGANIZATION}
        extraColumns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        toolbarOptions={toolbarOptions}
        handlers={actions.handlers}
        onMatchingTargets={actions.onMatchingTargets}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        testId="partner-devices-list"
      />
      {actions.dialogs}
    </section>
  );
}
