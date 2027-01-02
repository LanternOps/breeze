import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';

/** Asks for the name of a search to save. `onSave` answers whether it was saved; if not, the name stays. */
export function SaveLogSearchDialog({ onClose, onSave }: {
  onClose: () => void;
  onSave: (name: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('common');
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: name.trim() !== '', busy: saving, onClose });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    const saved = await onSave(name.trim());
    if (saved) onClose();
    else setSaving(false);
  };

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('longTail.logs.LogSearch.saveDialog.title')}
      labelledBy="log-search-save-title"
      maxWidth="md"
      className="p-6"
    >
      <form onSubmit={(event) => void submit(event)} data-testid="log-search-save-dialog">
        <h2 id="log-search-save-title" className="text-lg font-semibold">{t('longTail.logs.LogSearch.saveDialog.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('longTail.logs.LogSearch.saveDialog.description')}</p>
        <label htmlFor="log-search-save-name" className="mb-1 mt-4 block text-sm font-medium">{t('labels.name')}</label>
        <input
          id="log-search-save-name"
          autoFocus
          value={name}
          maxLength={200}
          onChange={(event) => setName(event.target.value)}
          className="w-full rounded-md border bg-background px-3 py-2 text-sm"
        />
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={requestClose} disabled={saving} className="rounded-md border px-4 py-2 text-sm hover:bg-muted disabled:opacity-50">
            {t('actions.cancel')}
          </button>
          <button
            type="submit"
            disabled={!name.trim() || saving}
            data-testid="log-search-save-confirm"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {t('actions.save')}
          </button>
        </div>
      </form>
    </Dialog>
    {discardDialog}
    </>
  );
}
