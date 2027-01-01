import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  bulkRescheduleOccurrences,
  listOccurrences,
  type Deliverable,
  type Fetcher,
  type Occurrence,
} from '../../lib/api/serviceDeliverables';
import { handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';

/** One request of `POST …/occurrences/reschedule` takes this many occurrences, one for each deliverable. */
export const MAX_RESCHEDULE = 100;

// Statuses a reschedule is allowed from (mirrors the API's RESCHEDULABLE set).
const LIVE_OCCURRENCE: ReadonlySet<string> = new Set(['scheduled', 'open', 'awaiting_evidence', 'missed']);

/** The deliverable's oldest live occurrence — the slipped one a bulk reschedule targets. */
function oldestLive(occurrences: Occurrence[]): Occurrence | undefined {
  return occurrences
    .filter((o) => LIVE_OCCURRENCE.has(o.status))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))[0];
}

/** Asks for a new due date for the deliverables it names, and moves the oldest open occurrence of each (#9314). */
export function RescheduleDeliverablesDialog({ fetcher, orgId, deliverables, onClose, onDone }: {
  fetcher: Fetcher;
  orgId: string;
  /** The ones ticked when it was opened. */
  deliverables: readonly Deliverable[];
  onClose: () => void;
  /** The deliverables whose due date was moved; the others of the window were refused or had none to move. */
  onDone: (moved: readonly Deliverable[]) => void;
}) {
  const { t } = useTranslation('deliverables');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const count = deliverables.length;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !date) return;
    setBusy(true);
    try {
      // Which deliverable each occurrence belongs to: the answer names occurrences only.
      const owners = await runClientAction(async () => {
        const lists = await Promise.all(deliverables.map(({ id }) => listOccurrences(fetcher, orgId, id, 100)));
        return lists.flatMap((list, i) => {
          const occurrence = oldestLive(list);
          return occurrence ? [{ occurrenceId: occurrence.id, deliverable: deliverables[i]! }] : [];
        });
      }, { errorFallback: t('bulk.failed') });
      if (owners.length === 0) {
        showToast({ type: 'warning', message: t('bulk.none') });
        return;
      }
      const results = await runClientAction(
        () => bulkRescheduleOccurrences(fetcher, orgId, { occurrenceIds: owners.map((o) => o.occurrenceId), dueAt: date }),
        { errorFallback: t('bulk.failed') },
      );
      const done = new Set(results.filter((r) => r.ok).map((r) => r.occurrenceId));
      const moved = owners.filter((o) => done.has(o.occurrenceId)).map((o) => o.deliverable);
      const refused = count - moved.length; // refused, or nothing live to move
      showToast(refused === 0
        ? { type: 'success', message: t('bulk.done', { count: moved.length }) }
        : { type: 'warning', message: t('bulk.partial', { moved: moved.length, refused }) });
      onDone(moved);
    } catch (err) {
      handleActionError(err, t('bulk.failed'));
    } finally {
      setBusy(false);
    }
  };

  // Once sent it runs to its end: closing would look like a cancellation.
  const close = () => { if (!busy) onClose(); };

  return (
    <Dialog open onClose={close} title={t('bulk.dialogTitle')} maxWidth="md" className="p-5">
      <form onSubmit={(event) => void submit(event)}>
        <h3 className="mb-1 text-base font-semibold">{t('bulk.dialogTitle')}</h3>
        <p className="text-sm text-muted-foreground">{t('bulk.explain', { count })}</p>
        <ul className="my-3 max-h-40 list-disc space-y-0.5 overflow-y-auto pl-5 text-sm" data-testid="deliverables-bulk-names">
          {deliverables.map(({ id, name }) => <li key={id} className="break-words">{name}</li>)}
        </ul>
        <label htmlFor="deliverables-bulk-date" className="block text-xs font-medium text-muted-foreground">{t('bulk.newDate')}</label>
        <input
          id="deliverables-bulk-date"
          type="date"
          value={date}
          onChange={(event) => setDate(event.target.value)}
          className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
          data-testid="deliverables-bulk-date"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={close} disabled={busy} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50">
            {t('actions.cancel')}
          </button>
          <button
            type="submit"
            disabled={busy || !date}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            data-testid="deliverables-bulk-confirm"
          >
            {t('actions.reschedule')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
