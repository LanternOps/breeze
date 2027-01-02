import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseDiscoveryHash } from './discoveryHash';
import { eventTypeConfig, formatDateTime, type NetworkChangeEvent } from './networkTypes';
import { CHIP_TONE } from '../shared/chipTones';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states';
import { usePermissions } from '../../lib/permissions';
import { deviceLabelWithHostname } from '../../lib/deviceDisplayLabel';
import { typeConfig, type DiscoveredAssetType } from '../networkAssets/assetTypes';
import NetworkChangeStates from './NetworkChangeStates';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';

type NetworkChangeDetailModalProps = {
  open: boolean;
  event: NetworkChangeEvent | null;
  /** Opened to link a device: the dialog starts at that part instead of at its top. */
  startAtLink?: boolean;
  timezone?: string;
  currentOrgId: string | null;
  canAcknowledge: boolean;
  canLinkDevice: boolean;
  onClose: () => void;
  onAcknowledge: (eventId: string, notes?: string) => Promise<void>;
  onLinkDevice: (eventId: string, deviceId: string) => Promise<void>;
};

export default function NetworkChangeDetailModal({
  open,
  event,
  startAtLink = false,
  timezone,
  currentOrgId,
  canAcknowledge,
  canLinkDevice,
  onClose,
  onAcknowledge,
  onLinkDevice
}: NetworkChangeDetailModalProps) {
  const { t } = useTranslation('discovery');
  const { can } = usePermissions();
  const [ackNotes, setAckNotes] = useState('');
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [deviceSearch, setDeviceSearch] = useState('');
  const [working, setWorking] = useState<'ack' | 'link' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    orgId: event?.orgId ?? currentOrgId ?? undefined,
    includeIds: selectedDeviceId ? [selectedDeviceId] : [],
    enabled: open && canLinkDevice,
  });

  // By id: the list reads the same event again after an action, and a note being typed stays.
  const eventId = event?.id;
  const linkedDeviceId = event?.linkedDeviceId ?? '';
  useEffect(() => {
    setAckNotes('');
    setWorking(null);
    setError(null);
  }, [eventId]);
  useEffect(() => setSelectedDeviceId(linkedDeviceId), [eventId, linkedDeviceId]);

  const linkPart = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open || !eventId) return;
    // Not the asset link of the title, which comes first: Enter right after opening would leave the page.
    (startAtLink ? linkPart : closeButton).current?.focus();
  }, [open, startAtLink, eventId]);

  // Read apart from the picker, which follows its search and what is chosen in it,
  // and which a person who may not link devices does not have.
  const linkedDevice = useDeviceOptions({
    orgId: event?.orgId,
    includeIds: linkedDeviceId ? [linkedDeviceId] : [],
    limit: 1,
    enabled: open && linkedDeviceId !== '',
  }).options.find(({ id }) => id === linkedDeviceId);

  const canAcknowledgeThisEvent = canAcknowledge && event !== null && !event.acknowledged;
  // `working` also lasts while the list is read again. The event says when the answer itself is there.
  const unanswered = (working === 'ack' && !event?.acknowledged) || (working === 'link' && linkedDeviceId !== selectedDeviceId);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: open && canAcknowledgeThisEvent && ackNotes.trim() !== '',
    busy: unanswered,
    onClose,
    // The list closes it for another tab or site. Another filter leaves it open.
    closesOnHash: (next, current) => {
      const [to, from] = [parseDiscoveryHash(next), parseDiscoveryHash(current)];
      return to.tab !== from.tab || to.siteId !== from.siteId;
    },
  });

  if (!event) return null;

  const typeInfo = eventTypeConfig[event.eventType];
  const assetType = event.assetType && Object.hasOwn(typeConfig, event.assetType)
    ? t(/* i18n-dynamic */ typeConfig[event.assetType as DiscoveredAssetType].labelKey)
    : event.assetType ?? t('common:states.unknown');

  const handleAcknowledge = async () => {
    setWorking('ack');
    setError(null);
    try {
      const trimmedNotes = ackNotes.trim();
      await onAcknowledge(event.id, trimmedNotes.length > 0 ? trimmedNotes : undefined);
      setAckNotes('');
    } catch (ackError) {
      setError(ackError instanceof Error ? ackError.message : t('networkChangeDetailModal.errors.acknowledge'));
    } finally {
      setWorking(null);
    }
  };

  const handleLink = async () => {
    if (!selectedDeviceId || !deviceOptions.canSubmit) {
      setError(t('networkChangeDetailModal.errors.selectDeviceBeforeLinking'));
      return;
    }

    setWorking('link');
    setError(null);
    try {
      await onLinkDevice(event.id, selectedDeviceId);
    } catch (linkError) {
      setError(linkError instanceof Error ? linkError.message : t('networkChangeDetailModal.errors.linkDevice'));
    } finally {
      setWorking(null);
    }
  };

  return (
    <>
    <Dialog open={open} onClose={requestClose} title={event.hostname || event.ipAddress} maxWidth="4xl" className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">
                {event.assetId
                  ? <EntityLink kind="networkDevice" id={event.assetId} name={event.hostname || event.ipAddress} />
                  : event.hostname || event.ipAddress}
              </h2>
              <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${typeInfo.color}`}>
                {t(/* i18n-dynamic */ `networkEvents.type.${event.eventType}`)}
              </span>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
                  event.acknowledged
                    ? CHIP_TONE.success
                    : CHIP_TONE.warning
                }`}
              >
                {event.acknowledged ? t('networkChangeDetailModal.status.acknowledged') : t('networkChangeDetailModal.status.unacknowledged')}
              </span>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('networkChangeDetailModal.summary', {
                ip: event.ipAddress,
                mac: event.macAddress ?? t('common:states.unknown'),
                detected: formatDateTime(event.detectedAt, timezone)
              })}
            </p>
          </div>
          <button
            ref={closeButton}
            type="button"
            onClick={requestClose}
            className="rounded-md border px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {t('common:actions.close')}
          </button>
        </div>

        {error && (
          <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <div className="space-y-4">
            <div className="rounded-md border bg-muted/30 p-4">
              <h3 className="text-sm font-semibold">{t('networkChangeDetailModal.eventDetailsTitle')}</h3>
              <dl className="mt-3 space-y-2 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">{t('networkChangeDetailModal.fields.subnet')}</dt>
                  <dd className="font-medium">{event.baselineSubnet ?? t('common:states.unknown')}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">{t('networkChangeDetailModal.fields.assetType')}</dt>
                  <dd className="font-medium">{assetType}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">{t('networkChangeDetailModal.fields.linkedDevice')}</dt>
                  <dd className="min-w-0 font-medium">
                    {linkedDeviceId
                      ? (
                        <EntityLink
                          kind="device"
                          id={linkedDeviceId}
                          name={deviceLabelWithHostname(linkedDevice?.displayName, linkedDevice?.hostname, t('networkChangeDetailModal.openDevice'))}
                        />
                      )
                      : t('networkChangeDetailModal.notLinked')}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">{t('networkChangeDetailModal.fields.alert')}</dt>
                  <dd className="font-medium">
                    {!event.alertId
                      ? <MissingValue reason="none" />
                      : can('alerts', 'read')
                        ? <EntityLink kind="alert" id={event.alertId} name={t('networkChangeDetailModal.openAlert')} />
                        : t('networkChangeDetailModal.alertRaised')}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">{t('networkChangeDetailModal.fields.acknowledgedAt')}</dt>
                  <dd className="font-medium">{formatDateTime(event.acknowledgedAt, timezone)}</dd>
                </div>
              </dl>
            </div>

            <div className="rounded-md border bg-muted/30 p-4">
              <h3 className="text-sm font-semibold">{t('networkChangeDetailModal.notesTitle')}</h3>
              <p className="mt-2 whitespace-pre-wrap text-sm">
                {event.notes?.trim().length ? event.notes : t('networkChangeDetailModal.noNotes')}
              </p>
            </div>
          </div>

          <div className="space-y-4">
            <div className="rounded-md border bg-muted/30 p-4">
              <h3 className="text-sm font-semibold">{t('networkChangeDetailModal.statesTitle')}</h3>
              <NetworkChangeStates previous={event.previousState} current={event.currentState} timezone={timezone} />
            </div>
          </div>
        </div>

        <div className="mt-6 grid gap-4 lg:grid-cols-2">
          <div className="rounded-md border p-4">
            <h3 className="text-sm font-semibold">{t('networkChangeDetailModal.acknowledgeTitle')}</h3>
            {!canAcknowledge && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('networkChangesPanel.permissionAcknowledge')}
              </p>
            )}
            {canAcknowledge && event.acknowledged && (
              <p className="mt-2 text-xs text-muted-foreground">{t('networkChangeDetailModal.alreadyAcknowledged')}</p>
            )}
            {canAcknowledgeThisEvent && (
              <>
                <textarea
                  value={ackNotes}
                  onChange={(update) => setAckNotes(update.target.value)}
                  placeholder={t('networkChangeDetailModal.placeholders.ackNotes')}
                  rows={3}
                  className="mt-3 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <button
                  type="button"
                  onClick={handleAcknowledge}
                  disabled={working !== null}
                  className="mt-3 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {working === 'ack' ? t('networkChangeDetailModal.actions.acknowledging') : t('networkChangeDetailModal.actions.acknowledge')}
                </button>
              </>
            )}
          </div>

          <div
            ref={linkPart}
            tabIndex={-1}
            role="group"
            aria-label={t('networkChangeDetailModal.linkManagedDeviceTitle')}
            className="rounded-md border p-4 focus:outline-hidden focus:ring-2 focus:ring-ring"
            data-testid="network-change-link"
          >
            <h3 className="text-sm font-semibold">{t('networkChangeDetailModal.linkManagedDeviceTitle')}</h3>
            {!canLinkDevice && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('networkChangesPanel.permissionLink')}
              </p>
            )}
            {canLinkDevice && (
              <>
                <DeviceOptionPicker
                  className="mt-3"
                  result={deviceOptions}
                  selectedIds={selectedDeviceId ? [selectedDeviceId] : []}
                  onSelectedIdsChange={(ids) => setSelectedDeviceId(ids[0] ?? '')}
                  search={deviceSearch}
                  onSearchChange={setDeviceSearch}
                  selectionMode="single"
                />
                <button
                  type="button"
                  onClick={handleLink}
                  disabled={working !== null || !selectedDeviceId || !deviceOptions.canSubmit}
                  className="mt-3 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {working === 'link' ? t('networkChangeDetailModal.actions.linking') : t('networkChangeDetailModal.actions.linkDevice')}
                </button>
              </>
            )}
          </div>
        </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
