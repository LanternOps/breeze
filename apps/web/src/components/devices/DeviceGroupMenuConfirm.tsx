// The confirmations the Devices list Groups menu asks before it writes
// (#13184 W3b). Rendered outside the menu's popover: ConfirmDialog portals to
// the document body, and the popover closes on any click outside itself.
//
// - Make partner-wide: creates a partner group with the organization group's
//   rule. The organization group is not changed.
// - Update group: replaces a group's rule with the list's filter. The group may
//   be the target of policies and other features, so the change is confirmed.
//   On opening, the confirmation re-reads the group: a stored rule that
//   differs from the one Edit rule loaded means someone changed it meanwhile,
//   and the confirmation says updating replaces that change. A deleted group
//   (404) closes it with the not-found message.
//   The PATCH carries the group's `updatedAt` as `expectedUpdatedAt` (#13450):
//   the re-read's, or Edit rule's when the re-read failed. A save that lands
//   in between makes the server answer 409 GROUP_CHANGED with nothing saved;
//   the confirmation then says so and offers Reload, which re-reads the group
//   (and its rule warning) for the next confirm. The list's filter is kept.
import { useCallback, useEffect, useRef, useState } from 'react';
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
  /** `loadedRule` and `loadedUpdatedAt`: the group's rule and updatedAt when the user chose Edit rule. */
  | { kind: 'update'; group: MenuGroup; filter: FilterConditionGroup; loadedRule: FilterConditionGroup; loadedUpdatedAt: string | null };

export interface DeviceGroupMenuConfirmProps {
  confirmation: GroupMenuConfirmation | null;
  /** What narrows the list and is not part of the rule an update stores. */
  notSaved?: readonly string[];
  onClose(): void;
  /** The group no longer exists (the update's re-read answered 404). */
  onGone(): void;
  /** The write succeeded. */
  onDone(confirmation: GroupMenuConfirmation): void;
}

const GROUP_CHANGED = 'GROUP_CHANGED';

/** The update's PATCH body, or Make partner-wide's create body. */
function writeBody(confirmation: GroupMenuConfirmation, expectedUpdatedAt: string | null): string {
  const { group } = confirmation;
  if (confirmation.kind === 'update') {
    return JSON.stringify({
      filterConditions: confirmation.filter,
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    });
  }
  return JSON.stringify({
    name: group.name,
    ...(group.description ? { description: group.description } : {}),
    type: 'dynamic',
    ownerScope: 'partner',
    filterConditions: group.filterConditions,
  });
}

type StoredRuleCheck = 'checking' | 'unchanged' | 'changed' | 'unknown';

interface StoredGroupRead {
  check: StoredRuleCheck;
  /** The re-read group's updatedAt; null until it is read, or when the read failed. */
  updatedAt: string | null;
  /** A Reload's read is in flight. */
  rereading: boolean;
  /** Reads the group again (Reload after a 409). */
  reread(): void;
}

/** Re-reads the group an update would replace, and compares its stored rule. */
function useStoredRuleCheck(confirmation: GroupMenuConfirmation | null, onGone: (message: string) => void): StoredGroupRead {
  const [check, setCheck] = useState<StoredRuleCheck>('unknown');
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [rereading, setRereading] = useState(false);
  const update = confirmation?.kind === 'update' ? confirmation : null;
  const onGoneLatest = useLatest(onGone);

  useEffect(() => {
    setUpdatedAt(null);
    if (!update) {
      setCheck('unknown');
      setRereading(false);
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
        setUpdatedAt(stored.updatedAt);
        setCheck(sameFilter(stored.filterConditions, update.loadedRule) ? 'unchanged' : 'changed');
      } catch {
        if (!cancelled) setCheck('unknown');
      } finally {
        if (!cancelled) setRereading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // The confirmation object identifies one opening, `attempt` one Reload;
    // onGoneLatest is a ref.
  }, [update, attempt, onGoneLatest]);

  const reread = useCallback(() => {
    setRereading(true);
    setAttempt((n) => n + 1);
  }, []);
  return { check, updatedAt, rereading, reread };
}

function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export function DeviceGroupMenuConfirm({ confirmation, notSaved = [], onClose, onGone, onDone }: DeviceGroupMenuConfirmProps) {
  const { t } = useTranslation('devices');
  const [busy, setBusy] = useState(false);
  // The update was refused because the group changed (409 GROUP_CHANGED).
  const [conflict, setConflict] = useState(false);
  const stored = useStoredRuleCheck(confirmation, (message) => {
    showToast({ type: 'error', message: message || t('deviceGroupMenu.updateFailed') });
    onGone();
  });
  const storedRule = stored.check;
  // A new opening starts without the previous one's refusal.
  useEffect(() => setConflict(false), [confirmation]);
  // A Reload ends the refusal only when its read succeeds; a failed read keeps
  // the refusal and Reload, rather than fall back to the time that was refused.
  const reloadPending = useRef(false);
  useEffect(() => {
    if (!reloadPending.current || stored.rereading) return;
    reloadPending.current = false;
    if (stored.check !== 'unknown') setConflict(false);
  }, [stored.rereading, stored.check]);

  if (!confirmation) return null;
  const { group } = confirmation;
  const isUpdate = confirmation.kind === 'update';
  const failure = isUpdate ? t('deviceGroupMenu.updateFailed') : t('deviceGroupMenu.partnerWideFailed');
  const expectedUpdatedAt = confirmation.kind === 'update' ? stored.updatedAt ?? confirmation.loadedUpdatedAt : null;
  // Reload re-reads the group; the dialog waits on that read as it does on opening.
  const reloading = stored.rereading;

  const reload = () => {
    reloadPending.current = true;
    stored.reread();
  };

  const write = async () => {
    setBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(isUpdate ? `/device-groups/${group.id}` : '/device-groups', {
            method: isUpdate ? 'PATCH' : 'POST',
            body: writeBody(confirmation, expectedUpdatedAt),
          }),
        errorFallback: failure,
        // The dialog answers a changed group itself, with Reload.
        suppressErrorToast: (status, code) => isUpdate && status === 409 && code === GROUP_CHANGED,
        successMessage: isUpdate
          ? t('deviceGroupMenu.updated', { name: group.name })
          : t('deviceGroupMenu.partnerWideCreated', { name: group.name }),
      });
    } catch (err) {
      // The dialog stays open so the user can retry or cancel.
      if (err instanceof ActionError && err.status === 401) return;
      if (isUpdate && err instanceof ActionError && err.status === 409 && err.code === GROUP_CHANGED) {
        setConflict(true);
        return;
      }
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
      onConfirm={conflict ? reload : () => void write()}
      title={isUpdate
        ? t('deviceGroupMenu.updateConfirmTitle', { name: group.name })
        : t('deviceGroupMenu.makePartnerWideConfirmTitle', { name: group.name })}
      message={isUpdate
        ? t('deviceGroupMenu.updateConfirmMessage')
        : t('deviceGroupMenu.makePartnerWideMessage', { name: group.name })}
      confirmLabel={conflict
        ? t('deviceGroupMenu.reload')
        : isUpdate ? t('deviceGroupMenu.updateConfirm') : t('deviceGroupMenu.makePartnerWideConfirm')}
      variant="warning"
      // Reload drives isLoading too, so the confirm button's latch releases when its read ends.
      isLoading={busy || reloading}
      // A read holds nobody back; only the write does.
      closeWhileLoading={!busy}
      // Wait for the re-read, so a warning is not skipped by a quick click.
      confirmDisabled={isUpdate && storedRule === 'checking'}
      dialogTestId={isUpdate ? 'update-group-confirm' : 'make-partner-wide-confirm'}
      confirmTestId={isUpdate ? 'update-group-confirm-button' : 'make-partner-wide-confirm-button'}
    >
      {isUpdate && notSaved.length > 0 && (
        <div data-testid="update-group-confirm-not-saved" className="mt-3 rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">{t('deviceGroupForm.notSavedTitle')}</p>
          <ul className="mt-1 list-disc pl-4">
            {notSaved.map((label) => <li key={label}>{label}</li>)}
          </ul>
        </div>
      )}
      {conflict ? (
        <p data-testid="update-group-confirm-conflict" role="alert" className="mt-3 text-sm font-medium text-warning">
          {t('deviceGroupMenu.updateConflict')}
        </p>
      ) : isUpdate && storedRule === 'changed' && (
        <p data-testid="update-group-confirm-stale" role="alert" className="mt-3 text-sm font-medium text-warning">
          {t('deviceGroupMenu.updateConfirmStale')}
        </p>
      )}
    </ConfirmDialog>
  );
}
