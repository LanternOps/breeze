import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Patch } from './PatchList';
import { PatchDevicesPopover, type LoadPatchDevices } from './PatchDevicesPopover';

type Props = {
  /** The approved patches Deploy was pressed on. Never empty. */
  patches: Patch[];
  /** Loads the devices that still need a patch. Absent while a ring is selected: its list has no counts. */
  loadDevices?: LoadPatchDevices;
  onDismiss: () => void;
};

/**
 * Keeps the patches chosen with Deploy in view above the Compliance tab's
 * device list. The bulk install (POST /patches/install) takes devices only and
 * installs every approved patch each one is missing, and the list has no filter
 * for one patch, so both limits are said here in words.
 */
export function PatchInstallChoice({ patches, loadDevices, onDismiss }: Props) {
  const { t } = useTranslation('patches');
  const single = patches.length === 1;
  // A single patch is named in the heading, so its line is there for the count alone.
  const rows = single ? patches.filter((patch) => loadDevices && (patch.outstandingDeviceCount ?? 0) > 0) : patches;
  return (
    <section
      data-testid="patch-install-choice"
      aria-labelledby="patch-install-choice-heading"
      className="flex items-start gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm"
    >
      <div className="min-w-0 flex-1 space-y-2">
        <h2 id="patch-install-choice-heading" className="break-words text-base font-semibold">
          {single
            ? t('patchesPage.installChoice.headingOne', { patch: patches[0]!.title })
            : t('patchesPage.installChoice.headingMany', { count: patches.length })}
        </h2>
        {rows.length > 0 && (
          <ul className="max-h-40 space-y-1 overflow-y-auto">
            {rows.map((patch) => {
              const count = loadDevices ? patch.outstandingDeviceCount : undefined;
              return (
                <li key={patch.id} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-words">
                    {single ? t('patchesPage.installChoice.neededBy') : patch.title}
                  </span>
                  {loadDevices && count !== undefined && (count > 0 ? (
                    <PatchDevicesPopover patchId={patch.id} patchTitle={patch.title} count={count} loadDevices={loadDevices} />
                  ) : (
                    <span className="text-muted-foreground">{t('patchList.outstandingDevices.none')}</span>
                  ))}
                </li>
              );
            })}
          </ul>
        )}
        <p>{t('patchesPage.installChoice.howTo', { action: t('patchComplianceView.confirm.installAction') })}</p>
        <p className="text-muted-foreground">{t('patchesPage.installChoice.installsAllApproved')}</p>
        <p className="text-muted-foreground">{t('patchesPage.installChoice.listNotNarrowed')}</p>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('patchesPage.installChoice.dismiss')}
        data-testid="patch-install-choice-dismiss"
        className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </section>
  );
}
