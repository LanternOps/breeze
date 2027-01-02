import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { VulnTicketPriority } from '@breeze/shared';
import '@/lib/i18n';

import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { TicketDescriptionField, TicketPriorityField, TicketSubjectField } from '../tickets/ticketDraft';
import type { GroupFinding } from '../../lib/api/vulnerabilities';

const BTN =
  'inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50';

/** The route refuses a longer note. */
const NOTE_MAX = 50_000;

export function CreateVulnTicketModal({
  findings,
  defaultTitle,
  busy,
  onCancel,
  onSubmit,
}: {
  /** One entry per finding the ticket will cover; only the org is read (to
   *  warn when the selection spans orgs and becomes one ticket per org). */
  findings: Array<Pick<GroupFinding, 'orgId'>>;
  defaultTitle: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (payload: { title: string; priority: VulnTicketPriority; note: string }) => void;
}) {
  const { t } = useTranslation(['vulnerabilities', 'tickets', 'common']);
  const [title, setTitle] = useState(defaultTitle);
  const [note, setNote] = useState('');
  const [priority, setPriority] = useState<VulnTicketPriority>('normal');
  const titleId = useId();

  const orgCount = useMemo(() => new Set(findings.map((f) => f.orgId)).size, [findings]);

  const [firstTitle] = useState(defaultTitle);
  const dirty = title !== firstTitle || note !== '' || priority !== 'normal';
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy, onClose: onCancel });
  const hintId = `${titleId}-hint`;

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('createVulnTicketModal.title')}
      labelledBy={titleId}
      maxWidth="md"
      className="p-5"
    >
      <div data-testid="vuln-ticket-modal">
        <h3 id={titleId} className="text-base font-semibold">
          {t('createVulnTicketModal.heading', { count: findings.length })}
        </h3>
        {orgCount > 1 && (
          <p data-testid="vuln-ticket-cross-org-note" className="mt-1 text-xs text-amber-600 dark:text-amber-400">
            {t('createVulnTicketModal.crossOrgNote', { count: orgCount })}
          </p>
        )}
        <div className="mt-4 space-y-3">
          <TicketSubjectField id={`${titleId}-subject`} testId="vuln-ticket-title" value={title} onChange={setTitle} />
          <TicketDescriptionField
            id={`${titleId}-note`}
            testId="vuln-ticket-note"
            value={note}
            onChange={setNote}
            maxLength={NOTE_MAX}
            rows={4}
            label={t('createVulnTicketModal.fields.note')}
            placeholder={t('createVulnTicketModal.fields.notePlaceholder')}
          />
          {/* The affected devices and CVEs are enumerated server-side, scoped to
              each organization, so a cross-org selection never leaks one org's
              device/CVE list into another org's ticket. */}
          <p data-testid="vuln-ticket-auto-detail-note" className="text-xs text-muted-foreground">
            {t('createVulnTicketModal.autoDetailNote')}
          </p>
          <TicketPriorityField id={`${titleId}-priority`} testId="vuln-ticket-priority" value={priority} onChange={setPriority} />
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          <MissingFieldsHint id={hintId} fields={title.trim() ? [] : [t('tickets:createTicketPage.subject')]} />
          <button type="button" data-testid="vuln-ticket-cancel" className={`${BTN} hover:bg-muted`} onClick={requestClose} disabled={busy}>
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            data-testid="vuln-ticket-submit"
            className={`${BTN} bg-primary text-primary-foreground hover:bg-primary/90`}
            disabled={busy || title.trim().length === 0}
            aria-describedby={title.trim() ? undefined : hintId}
            onClick={() => onSubmit({ title: title.trim(), priority, note: note.trim() })}
          >
            {t('createVulnTicketModal.actions.create')}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}

export default CreateVulnTicketModal;
