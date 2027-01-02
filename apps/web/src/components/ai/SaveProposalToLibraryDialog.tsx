import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchScriptProposal, overrideSaveScriptProposal, promoteScriptProposal, ScriptProposalLoadError } from '@/lib/api/scriptProposals';
import { ReadRefusedError } from '@/lib/outcomeCheck';
import { ActionError } from '@/lib/runAction';
import { isLostAnswer, useLostAnswer } from '@/lib/useLostAnswer';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import { HELD_BUTTON, heldBy, LostAnswerFields, LostAnswerNotice } from '../shared/LostAnswerNotice';
import { showToast } from '../shared/Toast';

const LOST_ID = 'promote-lost';

/** The script that the proposal became, null while it is not saved. */
async function savedAs(proposalId: string): Promise<string | null> {
  const { proposal } = await fetchScriptProposal(proposalId);
  return proposal.promotedScriptId;
}

export interface SaveProposalToLibraryDialogProps {
  proposalId: string;
  goal: string;
  onClose: () => void;
  onPromoted?: (scriptId: string) => void;
  /** #10954: saving a `review_failed` proposal, signed by the viewer, with the STRICT hits they acknowledged. */
  override?: { acknowledgedPatterns: string[] };
}

/**
 * Promotes a verified proposal into the script library. `ownerScope` is a
 * CREATE-ONLY selector (CLAUDE.md partner-wide playbook, step 2): chosen once
 * here and never editable on the resulting script afterwards.
 */
export default function SaveProposalToLibraryDialog({
  proposalId,
  goal,
  onClose,
  onPromoted,
  override,
}: SaveProposalToLibraryDialogProps) {
  const { t } = useTranslation(['ai', 'common']);
  const [name, setName] = useState(goal);
  const [description, setDescription] = useState('');
  const [ownerScope, setOwnerScope] = useState<'organization' | 'partner'>('organization');
  const [nameError, setNameError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const titleId = useId();
  // The proposal can be read again behind it: what this window proposed stays the measure.
  const [proposed] = useState(goal);
  const lostSave = useLostAnswer();
  /** Saved as it was sent before, with the form changed since. */
  const kept = useRef<string | null>(null);
  /** Saved by somebody else: what was typed here is in no script. */
  const byOther = useRef<string | null>(null);
  /** What was sent when the answer was lost. */
  const lostInput = useRef<string | null>(null);
  const close = () => {
    const scriptId = kept.current ?? byOther.current;
    // The card behind it reads the proposal again.
    if (scriptId) onPromoted?.(scriptId);
    onClose();
  };
  const sayAlready = (scriptId: string) => {
    showToast({ type: 'success', message: t('ai:scriptProposal.lostSaveAlready') });
    onPromoted?.(scriptId);
    onClose();
  };
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: name.trim() !== proposed.trim() || description.trim() !== '' || ownerScope !== 'organization',
    busy: submitting,
    onClose: close,
  });

  const submit = () => {
    if (kept.current) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError(t('ai:scriptProposal.nameRequired'));
      return;
    }
    void lostSave.press(() => send(trimmed));
  };

  const send = async (trimmed: string) => {
    setSubmitting(true);
    const input = {
      name: trimmed,
      ...(description.trim() ? { description: description.trim() } : {}),
      ownerScope,
    };
    try {
      const result = override
        ? await overrideSaveScriptProposal(proposalId, { ...input, acknowledgedPatterns: override.acknowledgedPatterns })
        : await promoteScriptProposal(proposalId, input);
      onPromoted?.(result.scriptId);
      onClose();
    } catch (err) {
      // 401 lets the auth redirect handle it; a non-401 ActionError was
      // already toasted by runAction, and the dialog STAYS OPEN so the user
      // can correct the name or the scope rather than losing their input.
      if (err instanceof ActionError && err.status === 401) return;
      if (isLostAnswer(err)) {
        lostInput.current = JSON.stringify(input);
        lostSave.begin(async () => {
          const scriptId = await savedAs(proposalId).catch((failed: unknown) => {
            throw failed instanceof ScriptProposalLoadError && (failed.status === 403 || failed.status === 404)
              ? new ReadRefusedError(failed.message) : failed;
          });
          return scriptId ? {
            name: trimmed,
            done: () => sayAlready(scriptId),
            keep: () => { kept.current = scriptId; },
          } : null;
        }, () => showToast({ type: 'warning', message: t('ai:scriptProposal.lostSaveClosed') }));
        return;
      }
      // A saved proposal cannot be saved twice: the server refuses it for its state.
      if (err instanceof ActionError && (err.status === 409 || err.status === 403)) {
        const scriptId = await savedAs(proposalId).catch(() => null);
        // Only the save whose answer was lost holds what was typed here.
        if (scriptId && lostInput.current === JSON.stringify(input)) return sayAlready(scriptId);
        if (scriptId) {
          byOther.current = scriptId;
          showToast({ type: 'warning', message: t('ai:scriptProposal.lostSaveAlready') });
        }
      }
      if (!(err instanceof ActionError)) setNameError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
    <Dialog open onClose={requestClose} title={t('ai:scriptProposal.saveToLibrary')} labelledBy={titleId} maxWidth="md" className="p-6">
      <div className="space-y-2">
        <h2 id={titleId} className="text-base font-semibold">{t('ai:scriptProposal.saveToLibrary')}</h2>
        {override && (
          <p data-testid="promote-override-notice" className="text-xs text-amber-700 dark:text-amber-300">
            {t('ai:scriptProposal.overrideSaveNotice')}
          </p>
        )}
        <LostAnswerFields lost={lostSave} content={() => [name, description, ownerScope]} noticeId={LOST_ID} className="space-y-2">
        <label className="block text-sm font-medium" htmlFor="promote-name">
          {t('common:labels.name')}
        </label>
        <input
          id="promote-name"
          data-testid="promote-name-input"
          className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setNameError(null);
          }}
        />
        {nameError && (
          <p data-testid="promote-name-error" className="text-xs text-destructive">
            {nameError}
          </p>
        )}

        <label className="block text-sm font-medium" htmlFor="promote-description">
          {t('ai:scriptProposal.promoteDescription')}
        </label>
        <textarea
          id="promote-description"
          data-testid="promote-description-input"
          className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />

        <fieldset className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="promote-owner-scope"
              value="organization"
              checked={ownerScope === 'organization'}
              onChange={() => setOwnerScope('organization')}
              data-testid="promote-owner-scope-organization"
            />
            {t('ai:scriptProposal.ownerScopeOrganization')}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="promote-owner-scope"
              value="partner"
              checked={ownerScope === 'partner'}
              onChange={() => setOwnerScope('partner')}
              data-testid="promote-owner-scope-partner"
            />
            {t('ai:scriptProposal.ownerScopePartner')}
          </label>
        </fieldset>
        </LostAnswerFields>

        <LostAnswerNotice
          lost={lostSave}
          id={LOST_ID}
          testId={LOST_ID}
          messages={{
            notKnown: t('ai:scriptProposal.lostSaveNotKnown'),
            savedBefore: t('ai:scriptProposal.lostSaveSavedBefore'),
            open: t('common:lostAnswer.refusedOther'),
            checking: t('common:lostAnswer.checking'),
            unread: t('common:lostAnswer.checkFailed'),
            absent: t('ai:scriptProposal.lostSaveAbsent'),
          }}
        />
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={requestClose}
            aria-disabled={submitting}
            className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            data-testid="promote-submit"
            aria-disabled={submitting}
            // A saved proposal cannot be saved a second time.
            {...heldBy({ waiting: lostSave.waiting || lostSave.state === 'saved' }, LOST_ID)}
            onClick={submitting ? undefined : submit}
            className={`rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-500 ${HELD_BUTTON}`}
          >
            {t('common:actions.save')}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
