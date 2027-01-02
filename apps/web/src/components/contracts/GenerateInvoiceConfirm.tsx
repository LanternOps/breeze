import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { formatDate } from '../billing/invoiceTypes';
import type { ContractLine, ContractSummary } from '../../lib/api/contracts';
import { billingRunOutlook } from './nextBillingRun';

interface Props {
  open: boolean;
  contract: ContractSummary;
  lines: ContractLine[];
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/** The question before "Generate invoice now": which contract, which period, and what is made. */
export default function GenerateInvoiceConfirm({ open, contract, lines, busy, onClose, onConfirm }: Props) {
  const { t } = useTranslation('billing');
  if (!open) return null;
  const run = billingRunOutlook(contract, lines);
  const message = t(/* i18n-dynamic */ `contracts.contractDetail.generateConfirm.${run.kind}`, {
    name: contract.name,
    ...('periodStart' in run ? { start: formatDate(run.periodStart), end: formatDate(run.periodEnd) } : {}),
    ...('date' in run ? { date: formatDate(run.date) } : {}),
  });
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      isLoading={busy}
      variant="warning"
      title={t('contracts.contractDetail.generateConfirm.title')}
      message={message}
      confirmLabel={t('contracts.contractDetail.generateConfirm.confirm')}
      confirmTestId="contract-generate-confirm"
      dialogTestId="contract-generate-question"
    />
  );
}
