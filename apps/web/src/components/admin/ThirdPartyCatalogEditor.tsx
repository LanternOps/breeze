import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Loader2 } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { runAction } from '@/lib/runAction';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { DialogError, useDialogAction } from './useDialogAction';

export type CatalogEditorInitial = {
  id?: string;
  source?: string;
  packageId?: string;
  vendor?: string;
  friendlyName?: string;
  category?: string;
  defaultSeverity?: string;
  breezeTested?: boolean;
  notes?: string | null;
  homepageUrl?: string | null;
  osvEcosystem?: string | null;
};

interface Props {
  initial?: CatalogEditorInitial;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * The package ecosystems of OSV.dev, spelled as its API wants them: the server
 * hands the value on as it is (`services/osvClient.ts`). The ones of operating
 * systems are left out, because a catalog entry is an application.
 */
const ECOSYSTEMS = [
  'Bitnami', 'ConanCenter', 'CRAN', 'crates.io', 'GHC', 'GitHub Actions', 'Go', 'Hackage', 'Hex', 'Julia',
  'Maven', 'npm', 'NuGet', 'opam', 'Packagist', 'Pub', 'PyPI', 'RubyGems', 'SwiftURL', 'VSCode',
];

const severities = ['critical', 'important', 'moderate', 'low', 'unknown'] as const;

export default function ThirdPartyCatalogEditor({ initial, onClose, onSaved }: Props) {
  const { t } = useTranslation(['admin', 'common']);
  const editing = Boolean(initial?.id);
  const [packageId, setPackageId] = useState(initial?.packageId ?? '');
  const [vendor, setVendor] = useState(initial?.vendor ?? '');
  const [friendlyName, setFriendlyName] = useState(initial?.friendlyName ?? '');
  const [defaultSeverity, setDefaultSeverity] = useState(initial?.defaultSeverity ?? 'unknown');
  const [breezeTested, setBreezeTested] = useState(initial?.breezeTested ?? false);
  const [notes, setNotes] = useState(initial?.notes ?? '');
  const [homepageUrl, setHomepageUrl] = useState(initial?.homepageUrl ?? '');
  const storedEcosystem = initial?.osvEcosystem ?? '';
  const [osvEcosystem, setOsvEcosystem] = useState(storedEcosystem);
  // A stored one that is not on the list stays a choice, so that a save keeps it.
  const ecosystems = !storedEcosystem || ECOSYSTEMS.includes(storedEcosystem) ? ECOSYSTEMS : [storedEcosystem, ...ECOSYSTEMS];
  const { busy: saving, error, run } = useDialogAction();
  const fieldId = useId();
  const dirty = packageId !== (initial?.packageId ?? '') || vendor !== (initial?.vendor ?? '')
    || friendlyName !== (initial?.friendlyName ?? '') || defaultSeverity !== (initial?.defaultSeverity ?? 'unknown')
    || breezeTested !== (initial?.breezeTested ?? false) || notes !== (initial?.notes ?? '') || homepageUrl !== (initial?.homepageUrl ?? '')
    || osvEcosystem !== storedEcosystem;
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose });

  const canSubmit = packageId.trim() && vendor.trim() && friendlyName.trim();

  const submit = async () => {
    if (!canSubmit) return;
    const body = {
      source: 'third_party',
      packageId: packageId.trim(),
      vendor: vendor.trim(),
      friendlyName: friendlyName.trim(),
      defaultSeverity,
      breezeTested,
      notes: notes.trim() ? notes.trim() : null,
      homepageUrl: homepageUrl.trim() ? homepageUrl.trim() : null,
      osvEcosystem: osvEcosystem || null,
    };
    const url = editing
      ? `/third-party-catalog/${initial!.id}`
      : '/third-party-catalog';
    const result = await run(t('admin.thirdPartyCatalogEditor.errors.save'), (options) => runAction({
      ...options,
      request: () => fetchWithAuth(url, {
        method: editing ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      errorFallback: t('admin.thirdPartyCatalogEditor.errors.save'),
      successMessage: t('admin.thirdPartyCatalogEditor.saved', { name: body.friendlyName }),
    }));
    if (result.ok) onSaved();
  };

  const title = editing ? t('admin.thirdPartyCatalogEditor.title.edit') : t('admin.thirdPartyCatalogEditor.title.add');
  return (
    <>
    <Dialog open onClose={requestClose} title={title} labelledBy={`${fieldId}-title`} className="max-h-[90vh] overflow-y-auto">
      <div data-testid="catalog-editor-modal">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 id={`${fieldId}-title`} className="text-lg font-medium">{title}</h2>
          <button
            type="button"
            data-testid="catalog-editor-close"
            onClick={requestClose}
            disabled={saving}
            aria-label={t('common:actions.close')}
            className="text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <X className="w-5 h-5" aria-hidden />
          </button>
        </div>

        <fieldset disabled={saving} className="min-w-0 px-6 py-4 space-y-4">
          <DialogError message={error} />

          <div>
            <label htmlFor={`${fieldId}-packageId`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.packageId')}</label>
            <input
              id={`${fieldId}-packageId`}
              data-testid="catalog-editor-packageId"
              type="text"
              value={packageId}
              onChange={(e) => setPackageId(e.target.value)}
              placeholder={t('admin.thirdPartyCatalogEditor.placeholders.packageId')}
              className="w-full border rounded px-3 py-2 text-sm font-mono bg-background text-foreground dark:[color-scheme:dark]"
              disabled={editing}
            />
            {editing && (
              <p className="text-xs text-muted-foreground mt-1">{t('admin.thirdPartyCatalogEditor.packageIdLocked')}</p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${fieldId}-vendor`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.vendor')}</label>
              <input
                id={`${fieldId}-vendor`}
                data-testid="catalog-editor-vendor"
                type="text"
                value={vendor}
                onChange={(e) => setVendor(e.target.value)}
                placeholder={t('admin.thirdPartyCatalogEditor.placeholders.vendor')}
                className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
              />
            </div>
            <div>
              <label htmlFor={`${fieldId}-friendlyName`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.friendlyName')}</label>
              <input
                id={`${fieldId}-friendlyName`}
                data-testid="catalog-editor-friendlyName"
                type="text"
                value={friendlyName}
                onChange={(e) => setFriendlyName(e.target.value)}
                placeholder={t('admin.thirdPartyCatalogEditor.placeholders.friendlyName')}
                className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${fieldId}-defaultSeverity`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.defaultSeverity')}</label>
              <select
                id={`${fieldId}-defaultSeverity`}
                data-testid="catalog-editor-severity"
                value={defaultSeverity}
                onChange={(e) => setDefaultSeverity(e.target.value)}
                className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
              >
                {severities.map((s) => (
                  <option key={s} value={s}>
                    {{
                      critical: t('admin.thirdPartyCatalogEditor.severity.critical'),
                      important: t('admin.thirdPartyCatalogEditor.severity.important'),
                      moderate: t('admin.thirdPartyCatalogEditor.severity.moderate'),
                      low: t('admin.thirdPartyCatalogEditor.severity.low'),
                      unknown: t('admin.thirdPartyCatalogEditor.severity.unknown'),
                    }[s]}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 text-sm">
                <input
                  data-testid="catalog-editor-tested"
                  type="checkbox"
                  checked={breezeTested}
                  onChange={(e) => setBreezeTested(e.target.checked)}
                />
                {t('admin.thirdPartyCatalogEditor.fields.breezeTested')}
              </label>
            </div>
          </div>

          <div>
            <label htmlFor={`${fieldId}-osvEcosystem`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.osvEcosystem')}</label>
            <select
              id={`${fieldId}-osvEcosystem`}
              data-testid="catalog-editor-ecosystem"
              value={osvEcosystem}
              onChange={(e) => setOsvEcosystem(e.target.value)}
              aria-describedby={`${fieldId}-osvEcosystem-hint`}
              className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
            >
              <option value="">{t('admin.thirdPartyCatalogEditor.osvEcosystemNone')}</option>
              {ecosystems.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
            <p id={`${fieldId}-osvEcosystem-hint`} className="text-xs text-muted-foreground mt-1">
              {t('admin.thirdPartyCatalogEditor.osvEcosystemHint')}
            </p>
          </div>

          <div>
            <label htmlFor={`${fieldId}-homepageUrl`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.homepageUrl')}</label>
            <input
              id={`${fieldId}-homepageUrl`}
              data-testid="catalog-editor-homepage"
              type="url"
              value={homepageUrl}
              onChange={(e) => setHomepageUrl(e.target.value)}
              placeholder={t('admin.thirdPartyCatalogEditor.placeholders.homepageUrl')}
              className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
            />
          </div>

          <div>
            <label htmlFor={`${fieldId}-notes`} className="block text-sm font-medium mb-1">{t('admin.thirdPartyCatalogEditor.fields.notes')}</label>
            <textarea
              id={`${fieldId}-notes`}
              data-testid="catalog-editor-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
            />
          </div>
        </fieldset>

        <div className="flex items-center justify-end gap-2 border-t px-6 py-3">
          <button
            data-testid="catalog-editor-cancel"
            onClick={requestClose}
            disabled={saving}
            className="px-3 py-2 text-sm text-foreground hover:bg-muted/50 rounded"
          >
            {t('admin.thirdPartyCatalogEditor.cancel')}
          </button>
          <button
            data-testid="catalog-editor-submit"
            onClick={() => void submit()}
            disabled={!canSubmit || saving}
            className="px-3 py-2 text-sm bg-primary text-primary-foreground rounded hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {editing ? t('admin.thirdPartyCatalogEditor.saveChanges') : t('admin.thirdPartyCatalogEditor.addPackage')}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
