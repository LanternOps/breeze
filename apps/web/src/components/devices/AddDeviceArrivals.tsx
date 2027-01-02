import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { DOCS_BASE_URL } from '@breeze/shared';
import { rebaseDocsUrl } from '@/stores/helpStore';
import { EntityLink } from '../shared/EntityLink';
import type { DeviceLiveEvent, DeviceLiveSource } from './list/DeviceListView';
import '../../lib/i18n';

/** How long after there is something to install the window says where to look. */
const NOTHING_YET_AFTER_MS = 5 * 60_000;

interface Arrival {
  deviceId: string;
  hostname: string;
  orgId: string;
  /** Null when the event names no site. */
  siteId: string | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** The device a `device.enrolled` event is about; null for any other event or one that does not say whose it is. */
function arrivalIn(event: DeviceLiveEvent & { orgId?: unknown; siteId?: unknown }): Arrival | null {
  if (event.type !== 'device.enrolled') return null;
  const deviceId = text(event.payload?.deviceId);
  const hostname = text(event.payload?.hostname);
  const orgId = text(event.orgId);
  return deviceId && hostname && orgId ? { deviceId, hostname, orgId, siteId: text(event.siteId) } : null;
}

export interface AddDeviceArrivalsProps {
  liveEvents?: DeviceLiveSource;
  /** What the window is for: a device of another organization or site is not named. */
  orgId: string | null;
  siteId: string;
  /** Names what there is to install now (a command, a link, a download); empty for nothing. Waiting starts anew when it changes. */
  installing: string;
}

/**
 * The devices that enrolled while the Add device window is open, newest first,
 * and, when none has come some minutes after there was something to install,
 * where to look. Why a server refused a device is not known here. Mounted only
 * while the window is open.
 */
export default function AddDeviceArrivals({ liveEvents, orgId, siteId, installing }: AddDeviceArrivalsProps) {
  const { t } = useTranslation('devices');
  const [arrivals, setArrivals] = useState<Arrival[]>([]);
  const [overdue, setOverdue] = useState(false);

  useEffect(() => liveEvents?.subscribe((event) => {
    const arrival = arrivalIn(event);
    if (!arrival) return;
    setArrivals((prev) => (prev.some((a) => a.deviceId === arrival.deviceId) ? prev : [arrival, ...prev]));
  }), [liveEvents]);

  useEffect(() => {
    setOverdue(false);
    if (!installing) return;
    const timer = setTimeout(() => setOverdue(true), NOTHING_YET_AFTER_MS);
    return () => clearTimeout(timer);
  }, [installing]);

  const here = orgId && siteId
    ? arrivals.filter((a) => a.orgId === orgId && (a.siteId === null || a.siteId === siteId))
    : [];

  return (
    // Always mounted, so that a screen reader hears each device as it is added.
    // It stays in view while the steps under it scroll.
    <div
      role="status"
      aria-atomic="false"
      data-testid="add-device-arrivals"
      className={here.length > 0 ? 'sticky top-0 z-10 mb-6 rounded-md bg-card' : undefined}
    >
      {here.length > 0 ? (
        <ul className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-success/40 bg-success/10 p-3 text-sm">
          {here.map((a) => (
            <li key={a.deviceId} className="flex items-center gap-2">
              <Check className="h-4 w-4 shrink-0 text-success-ink" aria-hidden="true" />
              <span className="min-w-0 break-words">
                <Trans
                  t={t}
                  i18nKey="addDeviceModal.deviceConnected"
                  components={{ device: <EntityLink kind="device" id={a.deviceId} name={a.hostname} className="align-bottom font-medium" /> }}
                />
              </span>
            </li>
          ))}
        </ul>
      ) : overdue ? (
        <p className="mb-6 rounded-md border p-3 text-sm text-muted-foreground" data-testid="add-device-nothing-yet">
          {t('addDeviceModal.nothingYet')}{' '}
          <a
            href={rebaseDocsUrl(`${DOCS_BASE_URL}/agents/installation/#verifying-installation`)}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-foreground underline hover:no-underline"
          >
            {t('addDeviceModal.nothingYetDocs')}
          </a>
        </p>
      ) : null}
    </div>
  );
}
