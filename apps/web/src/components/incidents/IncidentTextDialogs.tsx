import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { addIncidentNote, closeIncident } from '@/lib/incidents';
import { ActionError, handleActionError, mayHaveHappened } from '@/lib/runAction';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';

const FIELD = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring read-only:opacity-60';
/** As the server limits them. */
const SUMMARY_MIN = 3;
const CLOSE_TEXT_MAX = 15_000;
const NOTE_MAX = 4_000;

interface TextDialogProps {
  incidentId: string;
  open: boolean;
  onClose(): void;
  /** The server took it. */
  onDone(): void;
  /** It failed: the incident may have changed meanwhile, or the request may have arrived all the same. */
  onFailed(): void;
}

/** A dialog of texts that stay until the server took them: after a failed request, and when the dialog is left. */
function FormDialog({ open, title, submitLabel, ready, dirty, testId, onClose, send, fallback, onDone, onFailed, children }: Omit<TextDialogProps, 'incidentId'> & {
  title: string;
  submitLabel: string;
  ready: boolean;
  /** Something is written: a press beside the dialog does not drop it. */
  dirty: boolean;
  testId: string;
  send(): Promise<unknown>;
  fallback: string;
  children: (sending: boolean) => ReactNode;
}) {
  const { t } = useTranslation('common');
  const titleId = useId();
  const [sending, setSending] = useState(false);
  // No answer came to the last request, so it may have been carried out.
  const [unsure, setUnsure] = useState(false);

  const [refusal, setRefusal] = useState<string | null>(null);

  const close = () => {
    if (sending) return;
    setRefusal(null);
    onClose();
  };

  // Only the page is held. Closing asks nothing: the text is still there when the dialog opens again.
  useDiscardGuard({ dirty: open && dirty, busy: sending, onClose: close });

  const submit = async () => {
    if (sending || !ready) return;
    setSending(true);
    setUnsure(false);
    setRefusal(null);
    try {
      await send();
      onDone();
    } catch (err) {
      handleActionError(err, fallback);
      setUnsure(mayHaveHappened(err));
      // The toast goes, and the text cannot be sent as it is.
      if (err instanceof ActionError && err.status >= 400 && err.status < 500 && err.status !== 401) setRefusal(err.message);
      onFailed();
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={title}
      labelledBy={titleId}
      dismissOnBackdrop={!dirty}
      className="max-h-[90vh] overflow-y-auto p-6"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className="text-base font-semibold text-foreground">{title}</h2>
        <div className="mt-4 space-y-4">{children(sending)}</div>
        {refusal && (
          <p role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm" data-testid={`${testId}-refused`}>
            {refusal}
          </p>
        )}
        {unsure && (
          <p role="alert" className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid={`${testId}-unsure`}>
            {t('longTail.incidents.IncidentDetailPage.maybeSaved')}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={close}
            disabled={sending}
            className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="submit"
            // While it sends it keeps focus, which a disabled button would lose: `submit` ignores a second press.
            disabled={!ready}
            aria-disabled={sending || undefined}
            data-testid={`${testId}-submit`}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 aria-disabled:opacity-50"
          >
            {submitLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function TextField({ label, help, value, onChange, rows, max, readOnly, testId }: {
  label: string;
  help?: string;
  value: string;
  onChange(value: string): void;
  rows: number;
  max: number;
  readOnly: boolean;
  testId: string;
}) {
  const helpId = useId();
  return (
    <div>
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-foreground">{label}</span>
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          rows={rows}
          maxLength={max}
          readOnly={readOnly}
          aria-describedby={help ? helpId : undefined}
          data-testid={testId}
          className={FIELD}
        />
      </label>
      {help && <p id={helpId} className="mt-1 text-xs text-muted-foreground">{help}</p>}
    </div>
  );
}

export function CloseIncidentDialog({ incidentId, ...dialog }: TextDialogProps) {
  const { t } = useTranslation('common');
  const [summary, setSummary] = useState('');
  const [lessons, setLessons] = useState('');
  const failed = t('longTail.incidents.IncidentDetailPage.close.failed');

  return (
    <FormDialog
      {...dialog}
      onDone={() => {
        setSummary('');
        setLessons('');
        dialog.onDone();
      }}
      title={t('longTail.incidents.IncidentDetailPage.close.action')}
      submitLabel={t('longTail.incidents.IncidentDetailPage.close.action')}
      ready={summary.trim().length >= SUMMARY_MIN}
      dirty={summary !== '' || lessons !== ''}
      testId="incident-close"
      fallback={failed}
      send={() =>
        closeIncident(
          incidentId,
          { summary: summary.trim(), ...(lessons.trim() ? { lessonsLearned: lessons.trim() } : {}) },
          { success: t('longTail.incidents.IncidentDetailPage.close.done'), failed },
        )
      }
    >
      {(sending) => (
        <>
          <TextField
            label={t('longTail.incidents.IncidentDetailPage.summary')}
            help={t('longTail.incidents.IncidentDetailPage.close.summaryHelp')}
            value={summary}
            onChange={setSummary}
            rows={4}
            max={CLOSE_TEXT_MAX}
            readOnly={sending}
            testId="incident-close-summary"
          />
          <TextField
            label={t('longTail.incidents.IncidentDetailPage.close.lessons')}
            value={lessons}
            onChange={setLessons}
            rows={4}
            max={CLOSE_TEXT_MAX}
            readOnly={sending}
            testId="incident-close-lessons"
          />
        </>
      )}
    </FormDialog>
  );
}

export function AddIncidentNoteDialog({ incidentId, ...dialog }: TextDialogProps) {
  const { t } = useTranslation('common');
  const [text, setText] = useState('');
  const failed = t('longTail.incidents.IncidentDetailPage.note.failed');

  return (
    <FormDialog
      {...dialog}
      onDone={() => {
        setText('');
        dialog.onDone();
      }}
      title={t('longTail.incidents.IncidentDetailPage.note.action')}
      submitLabel={t('longTail.incidents.IncidentDetailPage.note.action')}
      ready={text.trim() !== ''}
      dirty={text !== ''}
      testId="incident-note"
      fallback={failed}
      send={() => addIncidentNote(incidentId, text.trim(), { success: t('longTail.incidents.IncidentDetailPage.note.done'), failed })}
    >
      {(sending) => (
        <TextField
          label={t('longTail.incidents.IncidentDetailPage.note.kind')}
          help={t('longTail.incidents.IncidentDetailPage.note.help')}
          value={text}
          onChange={setText}
          rows={5}
          max={NOTE_MAX}
          readOnly={sending}
          testId="incident-note-text"
        />
      )}
    </FormDialog>
  );
}
