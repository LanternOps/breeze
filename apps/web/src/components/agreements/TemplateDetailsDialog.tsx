import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import MissingFieldsHint from '../shared/MissingFieldsHint';

interface Props {
  open: boolean;
  name: string;
  description: string | null;
  saving: boolean;
  onClose: () => void;
  onSave: (details: { name: string; description: string }) => void;
}

const inputCls =
  'w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';

/** Changes the name and the description of an agreement template. */
export default function TemplateDetailsDialog({ open, name, description, saving, onClose, onSave }: Props) {
  const { t } = useTranslation('billing');
  const [nextName, setNextName] = useState(name);
  const [nextDescription, setNextDescription] = useState(description ?? '');
  /** The template as it was when the dialog opened. */
  const [initial, setInitial] = useState({ name, description: description ?? '' });

  // Starts from the template each time it opens; a later read of the page does
  // not touch what is typed.
  useEffect(() => {
    if (!open) return;
    setNextName(name);
    setNextDescription(description ?? '');
    setInitial({ name, description: description ?? '' });
  }, [open]);

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: open && (nextName !== initial.name || nextDescription !== initial.description),
    busy: saving,
    closesOnHash: false,
    onClose,
  });

  const missing = nextName.trim() ? [] : [t('contracts.templatesTab.createDialog.name')];

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        title={t('agreements.templateEditor.details.title')}
        labelledBy="agreement-template-details-title"
        maxWidth="md"
        className="p-6"
      >
        <div className="space-y-4" data-testid="agreement-template-details-dialog">
          <h3 id="agreement-template-details-title" className="text-base font-semibold">
            {t('agreements.templateEditor.details.title')}
          </h3>
          <label className="block space-y-1">
            <span className="block text-sm font-medium">{t('contracts.templatesTab.createDialog.name')}</span>
            <input
              value={nextName}
              maxLength={255}
              disabled={saving}
              onChange={(e) => setNextName(e.target.value)}
              data-testid="agreement-template-details-name"
              className={`h-10 ${inputCls}`}
            />
          </label>
          <label className="block space-y-1">
            <span className="block text-sm font-medium">{t('contracts.templatesTab.createDialog.description')}</span>
            <textarea
              value={nextDescription}
              maxLength={2000}
              rows={3}
              disabled={saving}
              onChange={(e) => setNextDescription(e.target.value)}
              data-testid="agreement-template-details-description"
              className={`py-2 ${inputCls}`}
            />
          </label>
          <MissingFieldsHint id="agreement-template-details-missing" fields={missing} />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={requestClose}
              disabled={saving}
              className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={() => onSave({ name: nextName.trim(), description: nextDescription.trim() })}
              disabled={saving || missing.length > 0}
              aria-describedby={missing.length > 0 ? 'agreement-template-details-missing' : undefined}
              data-testid="agreement-template-details-save"
              className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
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
