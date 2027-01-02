import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import '../../lib/i18n';

export type ProtectionAction = 'apply-hold' | 'release-hold' | 'apply-immutability' | 'release-immutability';
/** A hold is added without a question: it can be taken back. */
export type AskedProtection = Exclude<ProtectionAction, 'apply-hold'>;
export type Enforcement = 'application' | 'provider';

type ProtectedSnapshot = {
  isImmutable: boolean;
  immutableUntil?: string | null;
  immutabilityEnforcement?: Enforcement | null;
};

/** The API never turns a provider lock into a weaker one, so an extension of it is one too. */
export function effectiveEnforcement(snapshot: ProtectedSnapshot | null, chosen: Enforcement): Enforcement {
  return snapshot?.isImmutable && snapshot.immutabilityEnforcement === 'provider' ? 'provider' : chosen;
}

/** An immutable snapshot is extended from its present end, any other from now. */
export function immutableUntilAfter(snapshot: ProtectedSnapshot, days: number): string {
  const from = snapshot.isImmutable && snapshot.immutableUntil ? new Date(snapshot.immutableUntil).getTime() : Date.now();
  return new Date(from + days * 24 * 60 * 60 * 1000).toISOString();
}

export function protectionDoneText(t: TFunction, action: ProtectionAction, enforcement: Enforcement, extended: boolean): string {
  switch (action) {
    case 'apply-hold': return t('deviceBackupTab.protectionWords.holdApplied');
    case 'release-hold': return t('deviceBackupTab.protectionWords.holdReleased');
    case 'release-immutability': return t('deviceBackupTab.protectionWords.immutabilityReleased');
    case 'apply-immutability': {
      const kind = enforcement === 'provider' ? t('deviceBackupTab.protectionWords.provider') : t('deviceBackupTab.protectionWords.application');
      return extended
        ? t('deviceBackupTab.protectionWords.immutabilityExtended', { kind })
        : t('deviceBackupTab.protectionWords.immutabilityApplied', { kind });
    }
  }
}

/** Asked before a protection of a snapshot is taken away, or one is set that holds the snapshot for days. */
export function SnapshotProtectionQuestion({ action, snapshot, name, chosen, days, formatTime, onConfirm, onClose }: {
  action: AskedProtection | null;
  snapshot: ProtectedSnapshot;
  name: string;
  chosen: Enforcement;
  days: number;
  formatTime: (iso: string) => string;
  onConfirm: (action: AskedProtection) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('backup');
  const lastsForGood = action === 'apply-immutability' && effectiveEnforcement(snapshot, chosen) === 'provider';
  return (
    <ConfirmDialog
      open={action !== null}
      onClose={onClose}
      onConfirm={() => { if (action) onConfirm(action); }}
      variant={action === 'apply-immutability' && !lastsForGood ? 'warning' : 'destructive'}
      title={action === 'release-hold'
        ? t('snapshotBrowser.releaseHoldTitle')
        : action === 'release-immutability'
          ? t('snapshotBrowser.releaseImmutabilityTitle')
          : t('snapshotBrowser.applyImmutabilityTitle')}
      message={action === 'apply-immutability'
        ? t(/* i18n-dynamic */ lastsForGood
            ? 'snapshotBrowser.applyImmutabilityMessage'
            : 'snapshotBrowser.applyImmutabilityReleasableMessage', {
            snapshot: name,
            date: formatTime(immutableUntilAfter(snapshot, days)),
          })
        : t('snapshotBrowser.releaseProtectionMessage', { snapshot: name })}
      confirmLabel={action === 'release-hold'
        ? t('snapshotBrowser.releaseLegalHold')
        : action === 'release-immutability'
          ? t('snapshotBrowser.releaseAppImmutability')
          : t('snapshotBrowser.applyImmutabilityConfirm')}
      confirmTestId="snapshot-protection-confirm"
      dialogTestId="snapshot-protection-dialog"
    >
      {lastsForGood && (
        <p className="text-sm font-medium text-foreground">
          {t('snapshotBrowser.providerEnforcedImmutabilityCannotBeReleasedFromBreeze')}
        </p>
      )}
    </ConfirmDialog>
  );
}
