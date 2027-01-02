import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import type { SaveAnswer, SaveQuestion } from './featureSaveContext';

type SaveQuestionDialogProps = { question: SaveQuestion | null; onAnswer: (answer: SaveAnswer) => void };

/** Before a later save: somebody else changed the settings, or that could not be read. */
export default function SaveQuestionDialog({ question, onAnswer }: SaveQuestionDialogProps) {
  const { t } = useTranslation('policies');
  if (!question) return null;
  const unread = question.kind === 'unread';
  const names = question.kind === 'changed' ? question.names : [];
  return (
    <ConfirmDialog
      open
      variant="warning"
      startOnCancel
      scrollBody
      onClose={() => onAnswer('cancel')}
      onConfirm={() => onAnswer('mine')}
      title={unread ? t('configurationPolicies.lostAnswer.unreadTitle') : t('configurationPolicies.lostAnswer.changedTitle')}
      message={
        <>
          {unread
            ? t('configurationPolicies.lostAnswer.unreadMessage')
            : question.kind === 'removed'
              ? t('configurationPolicies.lostAnswer.removedMessage')
              : t('configurationPolicies.lostAnswer.changedMessage')}
          {names.length > 0 && (
            <div className="mt-3">
              {t('configurationPolicies.lostAnswer.changedList')}
              <ul className="mt-1 list-disc pl-5" data-testid="config-policy-save-question-names">
                {names.map((name) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      }
      confirmLabel={t('configurationPolicies.lostAnswer.saveMine')}
      confirmTestId="config-policy-save-mine"
      dialogTestId="config-policy-save-question"
    >
      <button
        type="button"
        data-testid={unread ? 'config-policy-read-again' : 'config-policy-load-saved'}
        onClick={() => onAnswer(unread ? 'retry' : 'load')}
        className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
      >
        {unread ? t('common:actions.retry') : t('configurationPolicies.lostAnswer.loadSaved')}
      </button>
    </ConfirmDialog>
  );
}
