import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { ContractLine } from '../../lib/api/contracts';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import { deviceGroupDevicesHref } from '../devices/list/devicesHref';

/** The invoice behind a period: its number, "Draft invoice" while it has none, or a neutral label. */
export function InvoiceNameLink({ id, number, status, testId }: {
  id: string; number?: string | null; status?: string | null; testId?: string;
}) {
  const { t } = useTranslation('billing');
  return (
    <a href={`/billing/invoices/${encodeURIComponent(id)}`} data-testid={testId} className="text-primary hover:underline">
      {number || (status === 'draft'
        ? t('invoicesPage.table.draftInvoice')
        : t('contracts.contractDetail.billingHistory.viewInvoice'))}
    </a>
  );
}

/** The site a line is limited to. A deleted site keeps its name, without a link. */
export function LineSite({ line, testId }: { line: ContractLine; testId: string }) {
  const { t } = useTranslation('billing');
  if (line.site) {
    return (
      <span className="block text-xs text-muted-foreground" data-testid={testId}>
        <EntityLink kind="site" id={line.site.id} name={t('contracts.shared.lineScope.site', { name: line.site.name })} tone="muted" />
      </span>
    );
  }
  if (!line.siteName) return null;
  return (
    <span className="block text-xs text-muted-foreground" data-testid={testId}>
      {t('contracts.shared.lineScope.site', { name: line.siteName })} ({t('contracts.shared.values.siteDeleted')})
    </span>
  );
}

/** The device group a line bills. A group has no page: the link opens the devices list filtered to it. */
export function LineGroup({ line, testId }: { line: ContractLine; testId: string }) {
  const { t } = useTranslation('billing');
  if (line.lineType !== 'per_device_group') return null;
  return (
    <span className="block text-xs text-muted-foreground" data-testid={testId}>
      {line.deviceGroup ? (
        <a href={deviceGroupDevicesHref(line.deviceGroup.id)} className={ENTITY_LINK_CLASS}>
          {`${line.deviceGroup.name}${line.deviceGroup.type === 'dynamic' ? ` · ${t('contracts.shared.dynamicGroup')}` : ''}`}
        </a>
      ) : t('contracts.shared.deletedGroup', { name: line.deviceGroupName ?? '' })}
    </span>
  );
}
