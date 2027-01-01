import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { HeldRefusalItem } from '@/lib/api/heldVersions';
import { ConfirmDialog } from '../shared/ConfirmDialog';

function heldBecause(item: HeldRefusalItem, t: TFunction<'devices'>): string {
  // A Breeze advisory is a report from elsewhere: it says nothing about this partner's own devices.
  if (item.origin === 'advisory') {
    return item.reasonCode === 'removes_app'
      ? t('devicePatchStatusTab.heldInstall.why.advisoryRemovesApp')
      : t('devicePatchStatusTab.heldInstall.why.advisoryFailsToInstall');
  }
  if (item.reasonCode === 'removes_app') return t('devicePatchStatusTab.heldInstall.why.removesApp');
  if (item.reasonCode === 'fails_to_install') return t('devicePatchStatusTab.heldInstall.why.failsToInstall');
  return t('devicePatchStatusTab.heldInstall.why.manual');
}

interface HeldVersionDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  confirmLabel: string;
  question: string;
  /** The held versions that confirming lets through. */
  held: Array<HeldRefusalItem & { name: string }>;
  /** Names of what stays out even then: the device's agent is too old to check their holds. */
  leftOut?: string[];
}

/** Asks before an install or update that the server refused because a version is held (#14134, #14627). */
export default function HeldVersionDialog({ open, onClose, onConfirm, title, confirmLabel, question, held, leftOut = [] }: HeldVersionDialogProps) {
  const { t } = useTranslation('devices');
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      onConfirm={onConfirm}
      title={title}
      variant="warning"
      confirmLabel={confirmLabel}
      confirmTestId="held-install-confirm"
      dialogTestId="held-install-dialog"
      message={
        <>
          <ul className="space-y-1">
            {held.map((h) => (
              <li key={`${h.name}-${h.packageId}-${h.version}`}>
                {t('devicePatchStatusTab.heldInstall.item', { name: h.name, version: h.version ?? '', why: heldBecause(h, t) })}
              </li>
            ))}
          </ul>
          <p className="mt-2">{question}</p>
          {leftOut.length > 0 && (
            <div className="mt-2" data-testid="held-install-left-out">
              <p>{t('devicePatchStatusTab.heldInstall.leftOut')}</p>
              <ul className="mt-1 list-disc pl-5">
                {leftOut.map((name) => <li key={name}>{name}</li>)}
              </ul>
            </div>
          )}
        </>
      }
    />
  );
}
