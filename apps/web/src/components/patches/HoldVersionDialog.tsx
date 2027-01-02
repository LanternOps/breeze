import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { providerPackageIdSchema, providerVersionSchema } from '@breeze/shared';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';

export interface HoldVersionInput {
  packageId: string;
  version: string;
  note: string | undefined;
}

const NOTE_MAX = 200;
const inputClass =
  'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';

/**
 * "Hold a version" (#14129, spec §8.6): a winget package id, one version and an optional
 * note. The hold applies to every organization under the partner, and the dialog says so
 * before the button that confirms it. Checks use the same schemas as the server, so what
 * the form accepts the route accepts.
 */
export default function HoldVersionDialog({
  open,
  busy,
  onClose,
  onSubmit,
}: {
  open: boolean;
  /** A request is in flight: submit is disabled and the window stays. */
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: HoldVersionInput) => void;
}) {
  const { t } = useTranslation('patches');
  const [packageId, setPackageId] = useState('');
  const [version, setVersion] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<{ packageId?: true; version?: true }>({});

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: open && [packageId, version, note].some((text) => text.trim() !== ''),
    busy,
    onClose,
  });

  const submit = () => {
    const pkg = providerPackageIdSchema.safeParse(packageId.trim());
    const ver = providerVersionSchema.safeParse(version.trim());
    const next = { ...(pkg.success ? {} : { packageId: true as const }), ...(ver.success ? {} : { version: true as const }) };
    setErrors(next);
    if (!pkg.success || !ver.success) return;
    onSubmit({ packageId: pkg.data, version: ver.data, note: note.trim() || undefined });
  };

  return (
    <>
    <Dialog open={open} onClose={requestClose} title={t('heldVersions.dialog.title')} labelledBy="hold-version-title" maxWidth="md" className="p-6">
      <h2 id="hold-version-title" className="text-lg font-semibold">{t('heldVersions.dialog.title')}</h2>
      <p className="mt-1 text-sm text-muted-foreground" data-testid="hold-version-explain">
        {t('heldVersions.dialog.explain')}
      </p>
      <form
        className="mt-4 space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) submit();
        }}
      >
        <div>
          <label htmlFor="hold-version-package" className="text-sm font-medium">{t('heldVersions.dialog.packageLabel')}</label>
          <input
            id="hold-version-package"
            data-testid="hold-version-package"
            value={packageId}
            onChange={(e) => setPackageId(e.target.value)}
            placeholder={t('heldVersions.dialog.packagePlaceholder')}
            className={`${inputClass} mt-1.5`}
            autoComplete="off"
            aria-invalid={errors.packageId ? true : undefined}
          />
          {errors.packageId && (
            <p className="mt-1 text-xs text-destructive" data-testid="hold-version-package-error">{t('heldVersions.dialog.packageInvalid')}</p>
          )}
        </div>
        <div>
          <label htmlFor="hold-version-version" className="text-sm font-medium">{t('heldVersions.dialog.versionLabel')}</label>
          <input
            id="hold-version-version"
            data-testid="hold-version-version"
            value={version}
            onChange={(e) => setVersion(e.target.value)}
            placeholder={t('heldVersions.dialog.versionPlaceholder')}
            className={`${inputClass} mt-1.5`}
            autoComplete="off"
            aria-invalid={errors.version ? true : undefined}
          />
          {errors.version && (
            <p className="mt-1 text-xs text-destructive" data-testid="hold-version-version-error">{t('heldVersions.dialog.versionInvalid')}</p>
          )}
        </div>
        <div>
          <label htmlFor="hold-version-note" className="text-sm font-medium">{t('heldVersions.dialog.noteLabel')}</label>
          <input
            id="hold-version-note"
            data-testid="hold-version-note"
            value={note}
            maxLength={NOTE_MAX}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('heldVersions.dialog.notePlaceholder')}
            className={`${inputClass} mt-1.5`}
          />
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={requestClose} disabled={busy} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50">
            {t('common:actions.cancel')}
          </button>
          <button
            type="submit"
            disabled={busy}
            data-testid="hold-version-submit"
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('heldVersions.dialog.submit')}
          </button>
        </div>
      </form>
    </Dialog>
    {discardDialog}
    </>
  );
}
