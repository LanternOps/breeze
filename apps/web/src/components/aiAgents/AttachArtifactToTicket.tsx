import { useId, useRef, useState } from 'react';
import { Paperclip } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import TicketChoice, { type ChosenTicket } from '../tickets/TicketChoice';

/**
 * Add a run artifact to a ticket as an internal note
 * (execution-plane spec §6.3). Reference only — no bytes move, which is why a
 * 128 MiB analysis output can be attached at all.
 *
 * Every outcome is surfaced: `runAction` toasts both the success and the
 * non-401 failure, so an attach that silently did nothing is not a state this
 * control can reach (the `no-silent-mutations` guard covers this file).
 *
 * The file belongs to the run's organization, so only that organization's
 * tickets can be chosen. A run that names none leaves the choice to all of
 * them, with the organization beside each ticket, and the server refuses a
 * wrong one in words.
 *
 * On failure the form stays OPEN with the chosen ticket in it.
 */
export default function AttachArtifactToTicket({
  artifactId,
  artifactName,
  orgId,
}: {
  artifactId: string;
  artifactName: string;
  orgId: string | null;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const [open, setOpen] = useState(false);
  const [ticket, setTicket] = useState<ChosenTicket | null>(null);
  const [asked, setAsked] = useState(false);
  const fieldId = useId();
  const [busy, setBusy] = useState(false);
  // A failed comment can retry against the existing pending reference row
  // (from `/attachments/from-artifact`, below) without creating a duplicate —
  // nothing is uploaded here, it's a reference, not a copy.
  const pending = useRef(new Map<string, string>());

  const close = () => {
    setOpen(false);
    setAsked(false);
  };

  const submit = async () => {
    if (busy) return;
    setAsked(true);
    if (!ticket) return;
    const { id } = ticket;
    setBusy(true);
    try {
      let attachmentId = pending.current.get(id);
      if (!attachmentId) {
        attachmentId = await runAction<string>({
          request: () => fetchWithAuth(`/tickets/${id}/attachments/from-artifact`, {
            method: 'POST',
            body: JSON.stringify({ handle: artifactId }),
          }),
          parseSuccess: (data) => {
            const attachment = (data as { data?: { id?: unknown } } | null)?.data?.id;
            if (typeof attachment !== 'string' || !attachment) throw new Error('Missing attachment id');
            return attachment;
          },
          errorFallback: t('aiAgentsPage.runs.detail.artifacts.attachFailed'),
          onUnauthorized: handleSessionExpired,
        });
        pending.current.set(id, attachmentId);
      }
      await runAction({
        request: () =>
          fetchWithAuth(`/tickets/${id}/comments`, {
            method: 'POST',
            body: JSON.stringify({ content: '', isPublic: false, attachmentIds: [attachmentId] }),
          }),
        successMessage: t('aiAgentsPage.runs.detail.artifacts.attachedToTicket'),
        // The attachment reference already exists by this point (the call
        // above succeeded) — only the internal-note comment failed.
        // "attachFailed" would be a false claim here; it is reserved for the
        // reference-creation call.
        errorFallback: t('aiAgentsPage.runs.detail.artifacts.attachedButCommentFailed'),
        onUnauthorized: handleSessionExpired,
      });
      pending.current.delete(id);
      close();
      setTicket(null);
    } catch (err) {
      // 401 is handled by the redirect above; any other ActionError has already
      // been toasted by runAction. Anything else is a programming fault and
      // should keep propagating.
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        data-testid={`attach-artifact-open-${artifactId}`}
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1 text-xs underline"
      >
        <Paperclip className="h-3 w-3" />
        {t('aiAgentsPage.runs.detail.artifacts.attachToTicket')}
      </button>
    );
  }

  return (
    <div className="basis-full space-y-2 rounded-md bg-muted/40 p-2">
      <span id={`${fieldId}-label`} className="block text-xs font-medium">
        {t('aiAgentsPage.runs.detail.artifacts.chooseTicket')}
      </span>
      {/* The ticket the file is on its way to cannot be changed meanwhile. */}
      <fieldset disabled={busy} className="min-w-0">
        <TicketChoice
          value={ticket}
          onChange={setTicket}
          testId={`attach-artifact-ticket-${artifactId}`}
          labelId={`${fieldId}-label`}
          describedBy={asked && !ticket ? `${fieldId}-missing` : undefined}
          orgId={orgId}
        />
      </fieldset>
      {asked && !ticket && (
        <p id={`${fieldId}-missing`} role="alert" className="text-xs text-destructive-ink">
          {t('aiAgentsPage.runs.detail.artifacts.ticketMissing')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid={`attach-artifact-submit-${artifactId}`}
          onClick={() => void submit()}
          disabled={busy}
          className="rounded-md border bg-background px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
        >
          {t('aiAgentsPage.runs.detail.artifacts.attach', { name: artifactName })}
        </button>
        <button
          type="button"
          data-testid={`attach-artifact-cancel-${artifactId}`}
          onClick={close}
          disabled={busy}
          className="rounded-md px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
        >
          {t('common:actions.cancel')}
        </button>
      </div>
    </div>
  );
}
