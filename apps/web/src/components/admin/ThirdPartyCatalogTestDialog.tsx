import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '@/stores/auth';
import { runAction } from '@/lib/runAction';
import { submitOnEnter } from '@/lib/submitOnEnter';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { DialogError, useDialogAction } from './useDialogAction';

interface ThirdPartyCatalogTestDialogProps {
  entry: { id: string; friendlyName: string; packageId: string; lastTestedVersion: string | null };
  onClose: () => void;
  onQueued: () => void;
}

/** Asks which version of a catalog entry to test, and starts the test. Mount it per entry. */
export default function ThirdPartyCatalogTestDialog({ entry, onClose, onQueued }: ThirdPartyCatalogTestDialogProps) {
  const { t } = useTranslation(['admin', 'common']);
  const last = entry.lastTestedVersion ?? '';
  const [version, setVersion] = useState(last);
  const { busy, error, run } = useDialogAction();
  const id = useId();
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // `select` alone does not take the focus in every browser.
    fieldRef.current?.focus();
    fieldRef.current?.select();
  }, []);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: version !== last, busy, onClose });
  const canRun = version.trim() !== '' && !busy;

  const submit = async () => {
    const result = await run(t('admin.thirdPartyCatalog.errors.queueTest'), (options) => runAction({
      ...options,
      request: () => fetchWithAuth(`/third-party-catalog/${entry.id}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: version.trim() }),
      }),
      errorFallback: t('admin.thirdPartyCatalog.errors.queueTest'),
    }));
    if (result.ok) onQueued();
  };

  return (
    <>
      <Dialog open onClose={requestClose} title={t('admin.thirdPartyCatalog.testDialog.title', { name: entry.friendlyName })} labelledBy={`${id}-title`} maxWidth="md" className="flex max-h-full flex-col p-6">
        <div className="min-h-0 space-y-4 overflow-y-auto p-1" data-testid="catalog-test-dialog">
          <h2 id={`${id}-title`} className="text-base font-semibold [overflow-wrap:anywhere]">{t('admin.thirdPartyCatalog.testDialog.title', { name: entry.friendlyName })}</h2>
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('admin.thirdPartyCatalog.testDialog.message', { packageId: entry.packageId })}</p>
          <div>
            <label htmlFor={`${id}-version`} className="mb-1 block text-sm font-medium">{t('admin.thirdPartyCatalog.testDialog.version')}</label>
            <input
              id={`${id}-version`}
              ref={fieldRef}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              onKeyDown={submitOnEnter(canRun, () => void submit())}
              readOnly={busy}
              required
              data-testid="catalog-test-version"
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <DialogError message={error} />
        </div>
        <div className="mt-6 flex shrink-0 flex-wrap justify-end gap-3">
          <button
            type="button"
            onClick={requestClose}
            aria-disabled={busy}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={canRun ? () => void submit() : undefined}
            aria-disabled={!canRun}
            aria-busy={busy}
            data-testid="catalog-test-submit"
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {busy ? t('common:states.processing') : t('admin.thirdPartyCatalog.actions.runSmokeTest')}
          </button>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
