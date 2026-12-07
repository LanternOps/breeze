// The confirmations the Devices list Groups menu asks before it writes
// (#13184 W3b). Rendered outside the menu's popover: ConfirmDialog portals to
// the document body, and the popover closes on any click outside itself.
//
// - Make partner-wide: creates a partner group with the organization group's
//   rule. The organization group is not changed.
// - Update group: replaces a group's rule with the list's filter. The group may
//   be the target of policies and other features, so the change is confirmed.
//   The PATCH carries no precondition, so on opening the confirmation re-reads
//   the group: a stored rule that differs from the one Edit rule loaded means
//   someone changed it meanwhile, and the confirmation says updating replaces
//   that change. A failed re-read leaves the normal confirmation; a deleted
//   group (404) closes it with the not-found message.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import '../../lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { extractApiError } from '@/lib/apiError';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { parseMenuGroup, sameFilter, type MenuGroup } from './deviceGroupMenuData';

export type GroupMenuConfirmation =
  | { kind: 'partnerWide'; group: MenuGroup }
  /** `loadedRule`: the group's rule when the user chose Edit rule. */
  | { kind: 'update'; group: MenuGroup; filter: FilterConditionGroup; loadedRule: FilterConditionGroup };

export interface DeviceGroupMenuConfirmProps {
  confirmation: GroupMenuConfirmation | null;
  onClose(): void;
  /** The group no longer exists (the update's re-read answered 404). */
  onGone(): void;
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

type StoredRuleCheck = 'checking' | 'unchanged' | 'changed' | 'unknown';

/** Re-reads the group an update would replace, and compares its stored rule. */
function useStoredRuleCheck(confirmation: GroupMenuConfirmation | null, onGone: (message: string) => void): StoredRuleCheck {
  const [check, setCheck] = useState<StoredRuleCheck>('unknown');
  const update = confirmation?.kind === 'update' ? confirmation : null;
  const onGoneLatest = useLatest(onGone);

  useEffect(() => {
    if (!update) {
      setCheck('unknown');
      return;
    }
    let cancelled = false;
    setCheck('checking');
    // runaction-exempt: a read; a failure leaves the normal confirmation.
    void (async () => {
      try {
        const response = await fetchWithAuth(`/device-groups/${update.group.id}`);
        const body: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        if (response.status === 404) {
          onGoneLatest.current(extractApiError(body, ''));
          return;
        }
        const stored = response.ok && body && typeof body === 'object'
          ? parseMenuGroup((body as { data?: unknown }).data)
          : null;
        if (!stored) {
          setCheck('unknown');
          return;
        }
        setCheck(sameFilter(stored.filterConditions, update.loadedRule) ? 'unchanged' : 'changed');
      } catch {
        if (!cancelled) setCheck('unknown');
      }
    })();
    return () => {
      cancelled = true;
    };
    // The confirmation object identifies one opening; onGoneLatest is a ref.
  }, [update, onGoneLatest]);

  return check;
}

function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export function DeviceGroupMenuConfirm({ confirmation, onClose, onGone, onDone }: DeviceGroupMenuConfirmProps) {
  const { t } = useTranslation('devices');
  const [busy, setBusy] = useState(false);
  const storedRule = useStoredRuleCheck(confirmation, (message) => {
    showToast({ type: 'error', message: message || t('deviceGroupMenu.updateFailed') });
    onGone();
  });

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
      // Wait for the re-read, so a warning is not skipped by a quick click.
      confirmDisabled={isUpdate && storedRule === 'checking'}
      dialogTestId={isUpdate ? 'update-group-confirm' : 'make-partner-wide-confirm'}
      confirmTestId={isUpdate ? 'update-group-confirm-button' : 'make-partner-wide-confirm-button'}
    >
      {isUpdate && storedRule === 'changed' && (
        <p data-testid="update-group-confirm-stale" role="alert" className="mt-3 text-sm font-medium text-warning">
          {t('deviceGroupMenu.updateConfirmStale')}
        </p>
      )}
    </ConfirmDialog>
  );
}
