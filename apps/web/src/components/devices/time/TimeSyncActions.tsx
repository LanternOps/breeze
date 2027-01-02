import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DEVICE_BULK_ACTIONS, isKnownWindowsZone } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { extractApiError } from '@/lib/apiError';
import { formatNumber } from '@/lib/i18n/format';
import {
  requestDeviceCommand,
  type CommandResult,
} from '../../../services/deviceActions';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { showToast } from '../../shared/Toast';
import '@/lib/i18n';
export interface TimeSyncTarget {
  deviceId: string;
  name: string;
  /** The organization it was ticked in. */
  orgId?: string;
}
type TimeCommand = 'time_resync' | 'time_set_timezone' | 'time_apply_policy';
/** The limit that the device list has for a command on its ticked devices. */
const MAX_TARGETS = DEVICE_BULK_ACTIONS['run-script'].maxTargets;
type Outcome = {
  deviceId: string;
  name: string;
  message: string;
  failed: boolean;
};
export default function TimeSyncActions({
  targets,
  bulk = false,
  checking = false,
  mayReceive,
}: {
  targets: TimeSyncTarget[];
  /** The commands of a list: `targets` are its ticked devices, none until one is ticked. */
  bulk?: boolean;
  /** The page still asks whether ticked devices are in the list. */
  checking?: boolean;
  /** Asked for each device just before its command: false once it is in another organization than the report. */
  mayReceive?: (target: TimeSyncTarget) => boolean;
}) {
  const { t } = useTranslation('devices');
  // The newest one, also for commands that are being sent already.
  const receives = useRef(mayReceive);
  receives.current = mayReceive;
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  // The devices that the question about their timezone was opened for.
  const [asked, setAsked] = useState<TimeSyncTarget[] | null>(null);
  // Why the commands of a list cannot be used now.
  const blocked = !bulk
    ? undefined
    : busy
      ? t('timeSync.actions.sending')
      : checking
        ? t('timeFleet.loading')
      : targets.length === 0
        ? t('timeSync.actions.tickFirst')
        : targets.length > MAX_TARGETS
          ? t('timeSync.actions.tooMany', { max: formatNumber(MAX_TARGETS), ticked: formatNumber(targets.length) })
          : undefined;
  const disabled = busy || targets.length === 0 || blocked !== undefined;
  const queue = async (type: TimeCommand, work: TimeSyncTarget[] = [...targets]) => {
    if (busy || work.length === 0) return;
    setBusy(true);
    setOutcomes([]);
    try {
      const outside = (target: TimeSyncTarget) => {
        if (receives.current?.(target) ?? true) return false;
        setOutcomes((rows) => [...rows, { ...target, message: t('timeSync.actions.otherOrganization'), failed: true }]);
        return true;
      };
      for (const target of work) {
        if (outside(target)) continue;
        try {
          let payload: Record<string, unknown> = {};
          if (type === 'time_set_timezone') {
            const res = await fetchWithAuth(
              `/devices/${target.deviceId}/time-status`,
            );
            if (res.status === 401) {
              void navigateTo('/login', { replace: true });
              return;
            }
            const body = await res.json();
            if (!res.ok)
              throw new Error(
                extractApiError(body, t('timeSync.actions.failed')),
              );
            const view = body.data ?? body;
            const windowsId = view.timezone?.expected?.windowsId;
            if (
              typeof windowsId !== 'string' ||
              !isKnownWindowsZone(windowsId)
            ) {
              setOutcomes((rows) => [
                ...rows,
                {
                  ...target,
                  message: t('timeSync.actions.noExpected'),
                  failed: false,
                },
              ]);
              continue;
            }
            payload = { windowsId };
            // It can have moved while its timezone was read.
            if (outside(target)) continue;
          }
          const command = await runAction<CommandResult>({
            request: () => requestDeviceCommand(target.deviceId, type, payload),
            errorFallback: t('timeSync.actions.failed'),
            successMessage: t('timeSync.actions.queued'),
            onUnauthorized: () => {
              void navigateTo('/login', { replace: true });
            },
            parseSuccess: (value) => {
              const body = value as {
                command?: CommandResult;
                data?: CommandResult;
              };
              return body.command ?? body.data ?? (value as CommandResult);
            },
          });
          const message =
            command.delivery === 'queued_offline'
              ? t('timeSync.actions.offline')
              : command.delivery === 'delivered'
                ? t('timeSync.actions.delivered')
                : t('timeSync.actions.awaiting');
          setOutcomes((rows) => [
            ...rows,
            { ...target, message, failed: false },
          ]);
        } catch (error) {
          if (error instanceof ActionError && error.status === 401) return;
          const message =
            error instanceof Error
              ? error.message
              : t('timeSync.actions.failed');
          if (!(error instanceof ActionError))
            showToast({ type: 'error', message });
          setOutcomes((rows) => [
            ...rows,
            { ...target, message, failed: true },
          ]);
        }
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3" data-testid="time-sync-actions">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="time-sync-resync"
          disabled={disabled}
          title={blocked}
          onClick={() => void queue('time_resync')}
          className="rounded-md border px-3 py-2 text-sm disabled:opacity-50"
        >
          {bulk ? t('timeSync.actions.bulkResync') : t('timeSync.actions.resync')}
        </button>
        <button
          type="button"
          data-testid="time-sync-set-timezone"
          disabled={disabled}
          title={blocked}
          onClick={() => {
            if (bulk) setAsked([...targets]);
            else void queue('time_set_timezone');
          }}
          className="rounded-md border px-3 py-2 text-sm disabled:opacity-50"
        >
          {bulk
            ? t('timeSync.actions.bulkSetTimezone')
            : t('timeSync.actions.setTimezone')}
        </button>
        {!bulk && (
          <button
            type="button"
            data-testid="time-sync-apply-policy"
            disabled={disabled}
            onClick={() => void queue('time_apply_policy')}
            className="rounded-md border px-3 py-2 text-sm disabled:opacity-50"
          >
            {t('timeSync.actions.applyPolicy')}
          </button>
        )}
        {blocked && <span className="text-sm text-muted-foreground">{blocked}</span>}
      </div>
      <ul
        aria-live="polite"
        aria-label={t('timeSync.actions.outcomes')}
        className="space-y-1"
      >
        {outcomes.map((outcome) => (
          <li
            key={outcome.deviceId}
            data-testid={`time-sync-outcome-${outcome.deviceId}`}
            className={outcome.failed ? 'text-sm text-destructive' : 'text-sm'}
          >
            {outcome.name}: {outcome.message}
          </li>
        ))}
      </ul>
      {asked && (
        <ConfirmDialog
          open
          variant="warning"
          title={t('timeSync.actions.confirmTimezoneTitle', { count: asked.length })}
          message={t('timeSync.actions.confirmTimezoneMessage')}
          confirmLabel={t('timeSync.actions.confirmTimezone')}
          confirmTestId="time-sync-confirm-timezone"
          onClose={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            void queue('time_set_timezone', asked);
          }}
        />
      )}
    </div>
  );
}
