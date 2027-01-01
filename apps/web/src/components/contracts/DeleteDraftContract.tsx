import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import '@/lib/i18n';
import { runAction } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { usePermissions } from '../../lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { deleteContract, type ContractSummary } from '../../lib/api/contracts';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  contract: ContractSummary;
  /** Reads the contract again after a delete whose answer never came. */
  onChanged: () => void;
  /** The draft is gone: called before the page is left. */
  onDeleted?: () => void;
}

/** Delete of a draft from its own page, for whoever may delete drafts in the list. */
export default function DeleteDraftContract({ contract, onChanged, onDeleted }: Props) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  // The contract that the question names; the request goes to this one.
  const [asked, setAsked] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);

  if (!can('contracts', 'write') || contract.status !== 'draft') return null;

  const remove = async (id: string) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await runAction({
        request: () => deleteContract(id),
        errorFallback: t('contracts.contractDetail.errors.deleteDraft'),
        successMessage: t('contracts.contractDetail.toast.draftDeleted'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      onDeleted?.();
      void navigateTo('/contracts');
    } catch (err) {
      if (reportActionError(err, t('contracts.contractDetail.errors.deleteDraft'))) onChanged();
    } finally {
      running.current = false;
      setBusy(false);
      setAsked(null);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setAsked({ id: contract.id, name: contract.name })}
        disabled={busy}
        data-testid="contract-delete-open"
        className="inline-flex w-full items-center justify-center rounded-md border border-destructive/40 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
      >
        {t('contracts.contractDetail.actions.deleteDraft')}
      </button>
      <ConfirmDialog
        open={asked?.id === contract.id}
        onClose={() => setAsked(null)}
        onConfirm={() => { if (asked) void remove(asked.id); }}
        isLoading={busy}
        title={t('contracts.contractDetail.deleteConfirm.title')}
        message={t('contracts.contractDetail.deleteConfirm.message', { name: asked?.name ?? '' })}
        confirmLabel={t('contracts.contractDetail.deleteConfirm.confirm')}
        confirmTestId="contract-delete-confirm"
        dialogTestId="contract-delete-question"
      />
    </>
  );
}
