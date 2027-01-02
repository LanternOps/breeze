import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceDisplayLabel, deviceSecondaryHostname } from '../../lib/deviceDisplayLabel';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import { EntityLink } from '../shared/EntityLink';
import { noteMissingPatchLinkFollowed } from './MissingPatchSection';
import { encodeMissingPatchHash, parsePatchesHash } from './patchesHash';
import { formatNumber } from '@/lib/i18n/format';

export type PatchDevice = {
  deviceId: string;
  hostname: string;
  displayName?: string | null;
  siteId?: string | null;
  siteName?: string | null;
  orgId?: string | null;
  orgName?: string | null;
  status: string;
  lastCheckedAt: string | null;
};

/** One page (1-based) of GET /patches/:id/devices. */
export type LoadPatchDevices = (patchId: string, page: number) => Promise<{ devices: PatchDevice[]; total: number }>;

// Labelled with the device list's own wording (devices.json deviceList.statuses.full).
const DEVICE_STATUSES = ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'];
const POPOVER_GAP_PX = 4;
/** `w-80`. */
const POPOVER_WIDTH_PX = 320;

type Props = {
  patchId: string;
  patchTitle: string;
  count: number;
  loadDevices: LoadPatchDevices;
  /** For a second number of the same row. */
  testId?: string;
};

/**
 * The approval list's device count (#8728) and, on click, the devices
 * behind it. They are fetched on demand — never in the list payload — one
 * page at a time. "Open as a list" leads to the same devices on the Compliance
 * tab's device list, where they can be selected and patched.
 *
 * Portalled into `document.body` with `position: fixed` for the same reason as
 * `ActionMenu`: the row lives inside `ResponsiveTable`'s `overflow-x-auto`
 * wrapper, which clips an `absolute` popup.
 */
export function PatchDevicesPopover({ patchId, patchTitle, count, loadDevices, testId }: Props) {
  const { t } = useTranslation(['patches', 'devices']);
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<PatchDevice[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, left: 0 });

  // Only the newest load may write state: a response for a request started
  // before a close/reopen (or superseded by a retry) is dropped.
  const requestRef = useRef(0);

  const loadPage = useCallback(async (next: number) => {
    const request = ++requestRef.current;
    setLoading(true);
    setFailed(false);
    try {
      const result = await loadDevices(patchId, next);
      if (request !== requestRef.current) return;
      setDevices((prev) => (next === 1 ? result.devices : [...prev, ...result.devices]));
      setTotal(result.total);
      setPage(next);
    } catch {
      if (request !== requestRef.current) return;
      setFailed(true);
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [loadDevices, patchId]);

  const close = useCallback(() => {
    requestRef.current++;
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const toggle = () => {
    if (open) {
      requestRef.current++;
      setOpen(false);
      return;
    }
    setOpen(true);
    // Reload from page 1 on every open: the list may have been refreshed since.
    setDevices([]);
    setTotal(null);
    setPage(0);
    setFailed(false);
    void loadPage(1);
  };

  // The popover is the last element of the page: with the focus left on the number, the keyboard would
  // have to pass every row below it to reach the names and the link.
  useEffect(() => {
    if (open) popoverRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      requestRef.current++;
      setOpen(false);
    };
    // On the document, not the popover: Escape should close it also after the
    // focus went elsewhere, such as from a "load more" that is gone.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const height = popoverRef.current?.offsetHeight ?? 0;
      const below = rect.bottom + POPOVER_GAP_PX;
      const flip = below + height > window.innerHeight && rect.top > window.innerHeight - rect.bottom;
      setStyle({
        position: 'fixed',
        top: flip ? Math.max(POPOVER_GAP_PX, rect.top - POPOVER_GAP_PX - height) : below,
        left: Math.max(POPOVER_GAP_PX, Math.min(rect.left, window.innerWidth - POPOVER_WIDTH_PX - POPOVER_GAP_PX)),
      });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open, devices.length, loading]);

  const statusLabel = (status: string) =>
    DEVICE_STATUSES.includes(status)
      ? t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${status}`)
      : t('devices:deviceList.statuses.full.unknown');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('patchList.outstandingDevices.open', { title: patchTitle })}
        data-print="keep"
        data-testid={testId ?? `patch-row-${patchId}-devices`}
        className="inline-flex w-fit items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs font-medium hover:bg-muted"
      >
        {t('patchList.outstandingDevices.badge', { count, formatted: formatNumber(count) })}
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          tabIndex={-1}
          aria-label={t('patchList.outstandingDevices.heading', { title: patchTitle })}
          data-testid="patch-devices-popover"
          style={style}
          className="z-50 w-80 max-w-[calc(100vw-0.5rem)] rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-md focus:outline-hidden"
        >
          <p className="mb-2 text-xs font-semibold text-muted-foreground">
            {t('patchList.outstandingDevices.heading', { title: patchTitle })}
          </p>
          {failed && devices.length === 0 ? (
            <div className="flex items-center justify-between gap-2 text-destructive">
              <span>{t('patchList.outstandingDevices.error')}</span>
              <button
                type="button"
                onClick={() => void loadPage(devices.length === 0 ? 1 : page + 1)}
                data-testid="patch-devices-retry"
                className="rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium hover:bg-destructive/10"
              >
                {t('patchList.actions.tryAgain')}
              </button>
            </div>
          ) : (
            <>
              <ul className="max-h-64 space-y-2 overflow-y-auto">
                {devices.map((device) => {
                  const name = deviceDisplayLabel(device.displayName, device.hostname, device.deviceId);
                  const hostname = deviceSecondaryHostname(name, device.hostname);
                  return (
                    <li key={device.deviceId} className="flex items-baseline justify-between gap-2">
                      <div className="min-w-0">
                        <div
                          className="flex min-w-0"
                          title={device.lastCheckedAt
                            ? t('patchList.outstandingDevices.lastChecked', { when: formatDateTime(device.lastCheckedAt) })
                            : undefined}
                        >
                          <EntityLink kind="device" id={device.deviceId} name={name} hash="patches" className="font-medium" />
                        </div>
                        {hostname && <div className="truncate text-xs text-muted-foreground">{hostname}</div>}
                        {(device.siteName || device.orgName) && (
                          <div className="flex min-w-0 gap-x-2 text-xs">
                            <EntityLink kind="site" id={device.siteId ?? ''} name={device.siteName ?? ''} tone="muted" />
                            <EntityLink kind="org" id={device.orgId ?? ''} name={device.orgName ?? ''} tone="muted" />
                          </div>
                        )}
                      </div>
                      <span className={cn('shrink-0 text-xs', device.status === 'online' ? 'text-success' : 'text-muted-foreground')}>
                        {statusLabel(device.status)}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {loading && (
                <div className="flex items-center gap-2 py-1 text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t('patchList.outstandingDevices.loading')}
                </div>
              )}
              {failed && devices.length > 0 && (
                <p className="pt-1 text-xs text-destructive">{t('patchList.outstandingDevices.error')}</p>
              )}
              {total !== null && (
                <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
                  <span>{t('patchList.outstandingDevices.showing', { shown: devices.length, total })}</span>
                  {!loading && devices.length < total && (
                    <button
                      type="button"
                      onClick={() => void loadPage(page + 1)}
                      data-testid="patch-devices-load-more"
                      className="font-medium text-primary hover:underline"
                    >
                      {t('patchList.outstandingDevices.loadMore')}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
          <a
            href={`/patches${encodeMissingPatchHash({ patchId, ringId: parsePatchesHash(window.location.hash).ringId })}`}
            onClick={(event) => {
              // A new tab leaves the page as it was: only a click taken here moves the focus to the list.
              if (claimSamePageHashClick(event)) noteMissingPatchLinkFollowed();
              requestRef.current++;
              setOpen(false);
            }}
            data-testid="patch-devices-open-list"
            className="mt-2 inline-flex min-h-6 items-center text-sm font-medium text-primary hover:underline"
          >
            {t('patchList.outstandingDevices.openAsList')}
          </a>
        </div>,
        document.body
      )}
    </>
  );
}
