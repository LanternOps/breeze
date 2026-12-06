// The confirmations the Devices list Groups menu asks before it writes
// (#13184 W3b). Rendered outside the menu's popover: ConfirmDialog portals to
// the document body, and the popover closes on any click outside itself.
//
// - Make partner-wide: creates a partner group with the organization group's
//   rule. The organization group is not changed.
// - Update group: replaces a group's rule with the list's filter. The group may
//   be the target of policies and other features, so the change is confirmed.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import '../../lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import type { MenuGroup } from './deviceGroupMenuData';

export type GroupMenuConfirmation =
  | { kind: 'partnerWide'; group: MenuGroup }
  | { kind: 'update'; group: MenuGroup; filter: FilterConditionGroup };

export interface DeviceGroupMenuConfirmProps {
  confirmation: GroupMenuConfirmation | null;
  onClose(): void;
  /** The write succeeded. */
  onDone(confirmation: GroupMenuConfirmation): void;
}

/** The update's PATCH body, or Make partner-wide's create body. */
function writeBody(confirmation: GroupMenuConfirmation): string {
  const { group } = confirmation;
  if (confirmation.kind === 'update') return JSON.stringify({ filterConditions: confirmation.filter });
  return JSON.stringify({
    name: group.name,
    ...(group.description ? { description: group.description } : {}),
    type: 'dynamic',
    ownerScope: 'partner',
    filterConditions: group.filterConditions,
  });
}

export function DeviceGroupMenuConfirm({ confirmation, onClose, onDone }: DeviceGroupMenuConfirmProps) {
  const { t } = useTranslation('devices');
  const [busy, setBusy] = useState(false);

  if (!confirmation) return null;
  const { group } = confirmation;
  const isUpdate = confirmation.kind === 'update';
  const failure = isUpdate ? t('deviceGroupMenu.updateFailed') : t('deviceGroupMenu.partnerWideFailed');

  const write = async () => {
    setBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(isUpdate ? `/device-groups/${group.id}` : '/device-groups', {
            method: isUpdate ? 'PATCH' : 'POST',
            body: writeBody(confirmation),
          }),
        errorFallback: failure,
        successMessage: isUpdate
          ? t('deviceGroupMenu.updated', { name: group.name })
          : t('deviceGroupMenu.partnerWideCreated', { name: group.name }),
      });
    } catch (err) {
      // The dialog stays open so the user can retry or cancel.
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: failure });
      return;
    } finally {
      setBusy(false);
    }
    onDone(confirmation);
  };

  return (
    <ConfirmDialog
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      onConfirm={() => void write()}
      title={isUpdate
        ? t('deviceGroupMenu.updateConfirmTitle', { name: group.name })
        : t('deviceGroupMenu.makePartnerWideConfirmTitle', { name: group.name })}
      message={isUpdate
        ? t('deviceGroupMenu.updateConfirmMessage')
        : t('deviceGroupMenu.makePartnerWideMessage', { name: group.name })}
      confirmLabel={isUpdate ? t('deviceGroupMenu.updateConfirm') : t('deviceGroupMenu.makePartnerWideConfirm')}
      variant="warning"
      isLoading={busy}
      dialogTestId={isUpdate ? 'update-group-confirm' : 'make-partner-wide-confirm'}
      confirmTestId={isUpdate ? 'update-group-confirm-button' : 'make-partner-wide-confirm-button'}
    />
  );
}
