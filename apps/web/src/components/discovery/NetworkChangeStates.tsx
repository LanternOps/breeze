import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { MissingValue } from '../shared/states';
import { approvalStatusConfig, typeConfig, type DiscoveredAssetApprovalStatus, type DiscoveredAssetType } from './DiscoveredAssetList';

type State = Record<string, unknown> | null;

const FIELD_LABEL_KEYS: Record<string, string> = {
  hostname: 'networkChangeDetailModal.stateFields.hostname',
  macAddress: 'networkChangeDetailModal.stateFields.macAddress',
  ipAddress: 'networkChangeDetailModal.stateFields.ipAddress',
  manufacturer: 'networkChangeDetailModal.stateFields.manufacturer',
  assetType: 'networkChangeDetailModal.fields.assetType',
  approvalStatus: 'networkChangeDetailModal.stateFields.approvalStatus',
  isOnline: 'networkChangeDetailModal.stateFields.isOnline',
};

/** What a network change was before and is now, one line for each field either side holds. */
export default function NetworkChangeStates({ previous, current }: { previous: State; current: State }): JSX.Element {
  const { t } = useTranslation('discovery');
  const fields = [...new Set([...Object.keys(previous ?? {}), ...Object.keys(current ?? {})])];

  const show = (field: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return <MissingValue reason="notReported" />;
    if (field === 'isOnline' && typeof value === 'boolean') return value ? t('common:states.online') : t('common:states.offline');
    if (typeof value === 'boolean') return value ? t('common:labels.yes') : t('common:labels.no');
    if (field === 'assetType' && typeof value === 'string' && value in typeConfig) {
      return t(/* i18n-dynamic */ typeConfig[value as DiscoveredAssetType].labelKey);
    }
    if (field === 'approvalStatus' && typeof value === 'string' && value in approvalStatusConfig) {
      return t(/* i18n-dynamic */ approvalStatusConfig[value as DiscoveredAssetApprovalStatus].labelKey);
    }
    // A list (open ports) reads as its entries; a shape nobody named here is shown as it came, never left out.
    if (Array.isArray(value) && value.every((entry) => typeof entry !== 'object')) return value.join(', ');
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  };

  if (fields.length === 0) {
    return <p className="mt-2 text-sm text-muted-foreground">{t('networkChangeDetailModal.noStates')}</p>;
  }
  return (
    <table className="mt-3 w-full text-left text-sm" data-testid="network-change-states">
      <thead>
        <tr className="text-xs text-muted-foreground">
          <th scope="col" className="py-1 pr-3 font-medium">{t('networkChangeDetailModal.stateColumns.field')}</th>
          <th scope="col" className="py-1 pr-3 font-medium">{t('networkChangeDetailModal.previousState')}</th>
          <th scope="col" className="py-1 font-medium">{t('networkChangeDetailModal.currentState')}</th>
        </tr>
      </thead>
      <tbody>
        {fields.map((field) => (
          <tr key={field} className="align-top">
            <th scope="row" className="py-1 pr-3 font-normal text-muted-foreground">
              {FIELD_LABEL_KEYS[field] ? t(/* i18n-dynamic */ FIELD_LABEL_KEYS[field]) : field}
            </th>
            <td className="break-all py-1 pr-3">{show(field, previous?.[field])}</td>
            <td className="break-all py-1">{show(field, current?.[field])}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
