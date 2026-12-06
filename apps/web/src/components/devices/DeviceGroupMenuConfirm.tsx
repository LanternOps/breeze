// The confirmations the Devices list Groups menu asks before it writes
// (#13184 W3b). Rendered outside the menu's popover: ConfirmDialog portals to
// the document body, and the popover closes on any click outside itself.
//
// - Make partner-wide: creates a partner group with the organization group's
//   rule. The organization group is not changed.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import type { MenuGroup } from './deviceGroupMenuData';

export type GroupMenuConfirmation = { kind: 'partnerWide'; group: MenuGroup };

export interface DeviceGroupMenuConfirmProps {
  confirmation: GroupMenuConfirmation | null;
  onClose(): void;
  /** The write succeeded; `savedId` is the id of the group it created or changed. */
  onDone(confirmation: GroupMenuConfirmation, savedId: string): void;
}

export function DeviceGroupMenuConfirm({ confirmation, onClose, onDone }: DeviceGroupMenuConfirmProps) {
  const { t } = useTranslation('devices');
  const [busy, setBusy] = useState(false);

  if (!confirmation) return null;
  const { group } = confirmation;

  const makePartnerWide = async () => {
    if (!group.filterConditions) return;
    setBusy(true);
    let saved: { data?: { id?: unknown } } | undefined;
    try {
      saved = await runAction<{ data?: { id?: unknown } }>({
        request: () =>
          fetchWithAuth('/device-groups', {
            method: 'POST',
            body: JSON.stringify({
              name: group.name,
              ...(group.description ? { description: group.description } : {}),
              type: 'dynamic',
              ownerScope: 'partner',
              filterConditions: group.filterConditions,
            }),
          }),
        errorFallback: t('deviceGroupMenu.partnerWideFailed'),
        successMessage: t('deviceGroupMenu.partnerWideCreated', { name: group.name }),
      });
    } catch (err) {
      // The dialog stays open so the user can retry or cancel.
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('deviceGroupMenu.partnerWideFailed') });
      return;
    } finally {
      setBusy(false);
    }
    onDone(confirmation, typeof saved?.data?.id === 'string' ? saved.data.id : '');
  };

  return (
    <ConfirmDialog
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      onConfirm={() => void makePartnerWide()}
      title={t('deviceGroupMenu.makePartnerWideConfirmTitle', { name: group.name })}
      message={t('deviceGroupMenu.makePartnerWideMessage', { name: group.name })}
      confirmLabel={t('deviceGroupMenu.makePartnerWideConfirm')}
      variant="warning"
      isLoading={busy}
      dialogTestId="make-partner-wide-confirm"
      confirmTestId="make-partner-wide-confirm-button"
    />
  );
}
