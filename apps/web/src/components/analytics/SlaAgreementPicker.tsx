import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../../stores/orgStore';

export type SlaAgreement = {
  id: string;
  name?: string;
  orgId?: string;
  uptimeTarget?: number;
  /** The figure the listing itself carried, if any. */
  listed: { uptime: number | null; target?: number } | null;
};

type SlaAgreementPickerProps = {
  /** The agreements that were read, the ones changed last first. */
  agreements: SlaAgreement[];
  /** All agreements in scope; more than `agreements` when the list is cut. */
  total: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
};

/** Which agreement the SLA card reports on, and how many there are. */
export default function SlaAgreementPicker({ agreements, total, selectedId, onSelect }: SlaAgreementPickerProps) {
  const { t } = useTranslation('reports');
  const organizations = useOrgStore(state => state.organizations);
  const label = ({ id, name, orgId }: SlaAgreement) => {
    const org = organizations.find(entry => entry.id === orgId)?.name;
    return org ? `${name ?? id} \u00b7 ${org}` : name ?? id;
  };

  return (
    <div className="space-y-1" data-testid="analytics-sla-picker">
      <label className="block space-y-1 text-xs font-medium text-muted-foreground">
        {t('analytics.slaAgreements.label')}
        <select
          value={selectedId ?? ''}
          onChange={event => onSelect(event.target.value)}
          className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          data-testid="analytics-sla-select"
        >
          {agreements.map(agreement => (
            <option key={agreement.id} value={agreement.id}>
              {label(agreement)}
            </option>
          ))}
        </select>
      </label>
      <p className="text-xs text-muted-foreground" data-testid="analytics-sla-count">
        {total > agreements.length
          ? t('analytics.slaAgreements.shownCut', { shown: agreements.length, total })
          : t('analytics.slaAgreements.shown', { total })}
      </p>
    </div>
  );
}
