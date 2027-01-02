import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { usePermissions } from '../../lib/permissions';
import { formatTimeAgo } from '@/lib/formatTime';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import ConnectDesktopButton from '../remote/ConnectDesktopButton';
import { formatIdle } from '../devices/DeviceUserIdleStat';
import DeviceMenu from '../devices/DeviceMenu';
import ReadFailed from '../shared/ReadFailed';
import { MissingValue } from '../shared/states/MissingValue';
import { EntityLink } from '../shared/EntityLink';
import { StateRegion } from '../shared/states/StateRegion';
import TicketAlertRow, { type TicketAlertActions } from './TicketAlertRow';
import { useTicketEndpoint, type TicketEndpoint } from './useTicketEndpoint';
import { TicketDeviceEditor } from './TicketDeviceEditor';
import TicketDeviceLinkTrust from './TicketDeviceLinkTrust';
import type { TicketDetail } from './ticketConfig';

// Product names, the same in every language.
const OS_NAMES: Record<string, string> = { windows: 'Windows', macos: 'macOS', darwin: 'macOS', linux: 'Linux' };

const KNOWN_STATUSES = new Set(['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending']);
function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

interface Props {
  deviceId: string | null;
  /** The ticket's own copy of the hostname: what we can always show. */
  deviceHostname: string | null;
  orgId: string;
  hasAssignee: boolean;
  /** Merged tombstone: no link/unlink. */
  readOnly: boolean;
  onLinkDevice: (deviceId: string) => void;
  onUnlinkDevice: () => void;
  /** How the device was chosen, and the confirm action for an unconfirmed pick. */
  linkTrust?: Pick<TicketDetail, 'deviceId' | 'deviceLinkSource' | 'deviceLinkConfirmedBy' | 'deviceLinkConfirmedAt' | 'deviceLinkConfirmedByName'>;
  onConfirmDevice?: (deviceId: string) => void;
  /** The host's read of the device (useTicketEndpoint); omitted, the panel reads it. */
  endpoint?: TicketEndpoint;
  /** The alert actions of the host, which also shows the ticket's linked alerts. */
  alertActions?: TicketAlertActions;
}

/**
 * The machine beside the requester's words: is it up, who is signed in, what
 * is alerting, and a way in. Every read needs devices:read; Remote in also
 * needs remote:access (the server adds MFA). Degrades to the ticket's own
 * hostname when the caller cannot read the device.
 */
export default function TicketEndpointPanel({ deviceId, deviceHostname, orgId, hasAssignee, readOnly, onLinkDevice, onUnlinkDevice, linkTrust, onConfirmDevice, endpoint, alertActions }: Props) {
  const { t } = useTranslation('tickets');
  const { t: tDevices } = useTranslation('devices');
  const { can } = usePermissions();
  const canReadDevice = can('devices', 'read');
  const canRemote = can('remote', 'access');

  // One read of the device, shared with the narrow-width endpoint line when
  // the host supplies it.
  const own = useTicketEndpoint(endpoint ? null : deviceId, canReadDevice);
  const { state, session, alerts, refreshDevice, retryDevice, refreshSession, refreshAlerts } = endpoint ?? own;
  const record = state.kind === 'ready' ? state.record : undefined;

  // The editor searches the devices. Without that, a linked device can still be taken off: that only changes the ticket.
  const editor = readOnly ? null : canReadDevice ? (
    <TicketDeviceEditor orgId={orgId} hasDevice={!!deviceId} hasAssignee={hasAssignee} onSelect={onLinkDevice} onUnlink={onUnlinkDevice} />
  ) : deviceId ? (
    <button type="button" data-testid="ticket-workbench-device-unlink" className="text-xs hover:text-destructive" onClick={onUnlinkDevice}>
      {t('ticketWorkbench.device.unlink')}
    </button>
  ) : null;

  if (!deviceId) {
    return (
      <section className="space-y-1.5" data-testid="ticket-workbench-device" aria-label={t('common:labels.device')}>
        {deviceHostname ? (
          // A hostname with no device record (removed device, imported ticket): text, not a dead link.
          <p className="truncate text-sm">{deviceHostname}</p>
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="ticket-endpoint-none">{t('ticketFocus.endpoint.noDevice')}</p>
        )}
        {editor}
      </section>
    );
  }

  const device = state.kind === 'ready' ? state.device : null;
  const name = deviceLabelWithHostname(device?.displayName, device?.hostname ?? deviceHostname, deviceId);
  const live = canReadDevice && state.kind !== 'denied';
  const status = device?.status && KNOWN_STATUSES.has(device.status) ? device.status : device ? 'unknown' : null;
  const online = status === 'online';
  const statusWord = status ? tDevices(/* i18n-dynamic */ `deviceList.statuses.full.${status}`) : null;
  const lastSeen = device?.lastSeenAt && !Number.isNaN(new Date(device.lastSeenAt).getTime()) ? device.lastSeenAt : null;
  const osName = device?.osType ? OS_NAMES[device.osType.toLowerCase()] ?? device.osType : null;
  // "Windows 11.0.22631"; a version that already names its OS is printed as is.
  const os = !device ? ''
    : device.osVersion && osName && device.osVersion.toLowerCase().startsWith(osName.toLowerCase()) ? device.osVersion
    : [osName, device.osVersion].filter(Boolean).join(' ');

  return (
    <section data-testid="ticket-workbench-device" aria-label={t('common:labels.device')}>
      <StateRegion label={t('common:labels.device')} className="space-y-2">
      {/* The name on its own line, wrapping to two before any ellipsis; the
          status line carries Remote in. */}
      <span className="block" title={name}>
        <EntityLink
          kind="device"
          id={live ? deviceId : ''}
          name={name}
          className="break-words text-sm font-medium [&>span]:line-clamp-2 [&>span]:whitespace-normal [&>span]:break-words [&>span]:[word-break:normal]"
          testId="ticket-workbench-device-link"
        />
      </span>
      {linkTrust && onConfirmDevice && (
        <TicketDeviceLinkTrust ticket={linkTrust} readOnly={readOnly} onConfirm={onConfirmDevice} />
      )}
      {device && (statusWord || record) && (
        <div className="flex items-center justify-between gap-2" data-testid="ticket-endpoint-status-row">
          {statusWord && (
            <p className="flex min-w-0 items-center gap-1.5 text-xs" data-testid="ticket-endpoint-status" data-status={status ?? undefined}>
              <span
                aria-hidden="true"
                className={cn('inline-block h-2 w-2 shrink-0 rounded-full', online ? 'bg-success' : status === 'offline' ? 'bg-muted-foreground' : 'bg-warning')}
              />
              <span className={cn('font-medium', online ? 'text-success-ink' : 'text-foreground')}>{statusWord}</span>
              {!online && lastSeen && (
                <span className="min-w-0 truncate text-muted-foreground" title={formatDateTime(lastSeen)}>
                  {'· '}{t('ticketFocus.endpoint.lastSeen', { ago: formatTimeAgo(lastSeen) })}
                </span>
              )}
            </p>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
          {online && canRemote && (
            <ConnectDesktopButton
              deviceId={device.id}
              compact
              desktopAccess={device.desktopAccess}
              remoteAccessPolicy={device.remoteAccessPolicy}
              isHeadless={device.isHeadless}
              helperLifecycleMode={device.helperLifecycleMode}
              remoteAccessDefaultProviderId={device.remoteAccessDefaultProviderId}
              noDefaultTool={device.noDefaultRemoteTool}
              standalone
            />
          )}
          {record && refreshDevice && (
            <DeviceMenu key={record.id} device={record} reload={() => refreshDevice()} look={() => refreshDevice('look')} name={name} testId="ticket-device-menu" />
          )}
          </div>
        </div>
      )}

      {live && state.kind === 'loading' && (
        <div className="space-y-1.5 animate-pulse" data-testid="ticket-endpoint-loading" aria-busy="true" aria-label={t('ticketFocus.endpoint.loading')}>
          <div className="h-3 w-2/3 rounded bg-muted" />
          <div className="h-3 w-1/2 rounded bg-muted/70" />
        </div>
      )}
      {live && state.kind === 'failed' && (
        <ReadFailed
          message={t('ticketFocus.endpoint.loadFailed')}
          onRetry={() => retryDevice?.()}
          testId="ticket-endpoint-failed"
          retryTestId="ticket-endpoint-retry"
        />
      )}

      {device && (
        <dl className="space-y-1 text-xs">
          {os && (
            <div className="flex gap-2">
              <dt className="sr-only">{t('ticketFocus.endpoint.os')}</dt>
              <dd className="min-w-0 truncate text-muted-foreground" data-testid="ticket-endpoint-os">{os}</dd>
            </div>
          )}
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-muted-foreground">{t('ticketFocus.endpoint.signedIn')}</dt>
            <dd className="min-w-0" data-testid="ticket-endpoint-user">
              <StateRegion label={t('ticketFocus.endpoint.signedIn')}>
                <p className="truncate">
                  {session === null
                    ? <span className="text-muted-foreground">…</span>
                    : session.value
                      ? `${session.value.username} · ${formatIdle(session.value, tDevices)}`
                      : !session.failed
                        ? <span className="text-muted-foreground">{t('ticketFocus.endpoint.nobodySignedIn')}</span>
                        : device.lastUser
                          ? t('ticketFocus.endpoint.lastUser', { user: device.lastUser })
                          : <MissingValue reason="unknown" />}
                </p>
                {session?.denied && <p className="text-muted-foreground">{t('common:shared.accessDenied.message')}</p>}
                {session?.failed && !session.denied && (
                  <ReadFailed
                    message={t('ticketFocus.endpoint.sessionFailed')}
                    onRetry={() => refreshSession?.()}
                    testId="ticket-endpoint-session-failed"
                    retryTestId="ticket-endpoint-session-retry"
                  />
                )}
              </StateRegion>
            </dd>
          </div>
          {device.uptimeSeconds !== null && online && (
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-muted-foreground">{tDevices('deviceDetails.uptime')}</dt>
              <dd className="tabular-nums">{formatUptime(device.uptimeSeconds)}</dd>
            </div>
          )}
          {device.pendingReboot && (
            <p className="font-medium text-warning-ink" data-testid="ticket-endpoint-reboot">{tDevices('deviceList.rebootPending')}</p>
          )}
        </dl>
      )}

      {device && (
        <StateRegion label={t('ticketFocus.endpoint.activeAlerts')}>
          <h4 className="text-xs text-muted-foreground">{t('ticketFocus.endpoint.activeAlerts')}</h4>
          {alerts === null ? (
            <div className="mt-1 h-3 w-1/2 animate-pulse rounded bg-muted" />
          ) : alerts === 'failed' ? (
            <ReadFailed
              message={t('ticketFocus.endpoint.alertsFailed')}
              onRetry={() => refreshAlerts?.()}
              testId="ticket-endpoint-alerts-failed"
              retryTestId="ticket-endpoint-alerts-retry"
            />
          ) : alerts === 'denied' ? (
            <p className="mt-0.5 text-xs text-muted-foreground" data-testid="ticket-endpoint-alerts-denied">{t('common:shared.accessDenied.message')}</p>
          ) : alerts.length === 0 ? (
            <p className="mt-0.5 text-xs text-muted-foreground" data-testid="ticket-endpoint-no-alerts">{t('ticketFocus.endpoint.noAlerts')}</p>
          ) : (
            <ul className="mt-1 space-y-1.5" data-testid="ticket-endpoint-alerts">
              {/* The read asks for the active ones only. */}
              {alerts.map((a) => (
                <TicketAlertRow
                  key={a.id}
                  alert={{ ...a, status: a.status ?? 'active' }}
                  fallbackTitle={t('ticketFocus.endpoint.untitledAlert')}
                  testId="ticket-endpoint-alert"
                  actions={alertActions}
                />
              ))}
            </ul>
          )}
        </StateRegion>
      )}

      {editor}
      </StateRegion>
    </section>
  );
}
