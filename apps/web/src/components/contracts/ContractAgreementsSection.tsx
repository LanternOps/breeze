import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import SignedAgreementsPage, { type StatusView } from '../agreements/SignedAgreementsPage';

/**
 * The signed agreements filed against one contract, in the read view and in the
 * editor: the "under agreement" mark in the page header leads to this anchor.
 * It is the shared list, so this section and /agreements/signed cannot drift.
 * `view` is what it opens on: a request that was just sent is not signed yet.
 */
export default function ContractAgreementsSection({ contractId, view }: { contractId: string; view?: StatusView }) {
  const { t } = useTranslation('billing');
  return (
    <section id="signed-agreements" tabIndex={-1} data-testid="contract-documents-section" className="rounded-lg border bg-card shadow-xs">
      <h3 className="border-b px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('contracts.contractDetail.documents.title')}
      </h3>
      <p className="px-3 py-1 text-xs text-muted-foreground">{t('contracts.contractDetail.documents.subtitle')}</p>
      <div className="px-3 pb-3">
        <SignedAgreementsPage lockedContractId={contractId} defaultStatus={view} />
      </div>
    </section>
  );
}
