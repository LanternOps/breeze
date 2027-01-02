import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import '@/lib/i18n';

type ReplaceNamesDialogProps = {
  action: 'copy' | 'move' | 'upload';
  /** Names of chosen items that exist in the target folder already. */
  names: string[];
  folder: string;
  onReplace: () => void;
  onSkip: () => void;
  onClose: () => void;
};

/** Asked before a copy, a move or an upload that would write over what is in the target folder. */
export default function ReplaceNamesDialog({ action, names, folder, onReplace, onSkip, onClose }: ReplaceNamesDialogProps) {
  const { t } = useTranslation('remote');
  const heading = t('replaceNamesDialog.heading', { count: names.length });
  // Only a copy merges folders; the device refuses to move one onto another.
  const explanation = {
    copy: t('replaceNamesDialog.explanationCopy'),
    move: t('replaceNamesDialog.explanationMove'),
    upload: t('replaceNamesDialog.explanationUpload'),
  }[action];

  return (
    <Dialog open={true} onClose={onClose} title={heading} maxWidth="md" className="p-6">
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-5 w-5 shrink-0 text-warning" />
        <h2 className="text-lg font-semibold">{heading}</h2>
      </div>
      <p className="mt-2 break-all text-sm text-muted-foreground">{folder}</p>
      <ul data-testid="replace-names-list" className="mt-3 max-h-48 divide-y overflow-auto rounded-md border bg-muted/30">
        {names.map((name, index) => (
          <li key={index} className="truncate px-3 py-2 text-sm" title={name}>{name}</li>
        ))}
      </ul>
      <p className="mt-3 text-sm">{explanation}</p>
      <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-md border px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          data-testid="replace-names-skip"
          onClick={onSkip}
          className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
        >
          {t('replaceNamesDialog.skip')}
        </button>
        <button
          type="button"
          data-testid="replace-names-replace"
          onClick={onReplace}
          className="rounded-md bg-destructive px-3 py-2 text-sm font-medium text-destructive-foreground hover:opacity-90"
        >
          {t('replaceNamesDialog.replace')}
        </button>
      </div>
    </Dialog>
  );
}
