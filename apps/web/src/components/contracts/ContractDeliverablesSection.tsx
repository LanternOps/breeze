import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import type { Deliverable, Fetcher } from '../../lib/api/serviceDeliverables';
import DeliverableForm from '../deliverables/DeliverableForm';
import DeliverableTable from '../deliverables/DeliverableTable';
import OccurrenceDrawer from '../deliverables/OccurrenceDrawer';
import ApplyTemplateModal from '../deliverables/ApplyTemplateModal';
import { MoveHereDialog } from '../deliverables/MoveDeliverablesDialogs';
import { Dialog } from '../shared/Dialog';

interface Props {
  contractId: string;
  orgId: string;
  /** The contract's start date; the default effectiveFrom for new deliverables (#9308). */
  contractStartDate?: string | null;
  /** The contract is still a draft: the sweep opens no tickets for it (#9309). */
  contractIsDraft?: boolean;
}

/**
 * Service deliverables owed under one contract (feature #5573 W01): the
 * recurring reports and reviews the customer is entitled to, with their
 * occurrence history in a drawer. The org record's Service tab shows the same
 * table across every contract of the org; this section pins it to one.
 */
export default function ContractDeliverablesSection({ contractId, orgId, contractStartDate, contractIsDraft = false }: Props) {
  const { t } = useTranslation('deliverables');
  const [adding, setAdding] = useState(false);
  const [applyingTemplate, setApplyingTemplate] = useState(false);
  const [movingHere, setMovingHere] = useState(false);
  const [selected, setSelected] = useState<Deliverable | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // What the routes of all three ask for.
  const canWrite = usePermissions().can('contracts', 'write');
  const refresh = () => setRefreshKey((n) => n + 1);

  // The form in the window says nothing of its request, so the window hears of it here:
  // Escape and a press beside it wait for the answer, as the form's own Cancel does.
  const sending = useRef(false);
  const [formFetch] = useState<Fetcher>(() => async (path: string, init?: RequestInit) => {
    if (!init?.method) return fetchWithAuth(path, init);
    sending.current = true;
    try {
      return await fetchWithAuth(path, init);
    } finally {
      sending.current = false;
    }
  });
  const closeForm = () => { if (!sending.current) setAdding(false); };

  return (
    <div className="rounded-lg border bg-card shadow-xs" data-testid="contract-deliverables">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('section.title')}</h3>
        {canWrite && <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setMovingHere(true)}
            className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
            data-testid="contract-deliverables-move-here"
          >
            {t('move.hereAction')}
          </button>
          <button
            type="button"
            onClick={() => setApplyingTemplate(true)}
            className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
            data-testid="contract-deliverables-apply-template"
          >
            {t('templates.actions.apply')}
          </button>
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
            data-testid="contract-deliverables-add"
          >
            {t('actions.add')}
          </button>
        </div>}
      </div>

      {contractIsDraft && (
        <p className="border-b px-3 py-1.5 text-xs text-muted-foreground" data-testid="contract-deliverables-paused">
          {t('section.pausedDraft')}
        </p>
      )}

      <div className="p-3">
        <DeliverableTable
          fetcher={fetchWithAuth}
          orgId={orgId}
          contractId={contractId}
          onSelect={setSelected}
          refreshKey={refreshKey}
        />
      </div>

      <Dialog open={adding} onClose={closeForm} title={t('actions.add')} maxWidth="xl" className="p-5">
        <h3 className="mb-3 text-base font-semibold">{t('actions.add')}</h3>
        {adding && (
          <DeliverableForm
            fetcher={formFetch}
            orgId={orgId}
            contractId={contractId}
            contractStartDate={contractStartDate}
            onSaved={() => {
              setAdding(false);
              refresh();
            }}
            onUnknown={refresh}
            onCancel={() => setAdding(false)}
          />
        )}
      </Dialog>

      {selected && (
        <OccurrenceDrawer
          fetcher={fetchWithAuth}
          orgId={orgId}
          deliverable={selected}
          onClose={() => setSelected(null)}
          onChanged={refresh}
        />
      )}

      {movingHere && (
        <MoveHereDialog
          fetcher={fetchWithAuth}
          orgId={orgId}
          targetContractId={contractId}
          onClose={() => setMovingHere(false)}
          onMoved={() => {
            setMovingHere(false);
            refresh();
          }}
        />
      )}

      {applyingTemplate && (
        <ApplyTemplateModal
          fetcher={fetchWithAuth}
          orgId={orgId}
          contractId={contractId}
          onApplied={() => {
            setApplyingTemplate(false);
            refresh();
          }}
          onClose={() => setApplyingTemplate(false)}
        />
      )}
    </div>
  );
}
